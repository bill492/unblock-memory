import {
  abortedByTimeout,
  createDecisionClient,
  DEFAULT_DECISIONS_ENDPOINT,
  DecisionError,
  decisionModelScope as sdkDecisionModelScope,
  matchesDecisionModel,
  resolveDecisionApiKey,
  resolveDecisionConfig,
  validateDecisionEndpoint,
  type DecisionResult,
  type ExtractionResult,
  type FieldMap,
  type QuestionMap,
} from "@unblocklabs/decisions";
import { Type } from "typebox";
import type { UnblockMemoryConfig } from "./config.js";
import { DEFAULTS } from "./defaults.js";
import { record } from "./guards.js";

export {
  matchesDecisionModel,
  DecisionError as DecisionRequestError,
};

export const NOUL_SCHEMA = Type.Object({
  type: Type.Literal("noul"), noul: Type.Number({ minimum: 0, maximum: 1 }),
});
export const NOUL_ANSWERS_SCHEMA = Type.Object({ answers: Type.Record(Type.String(), NOUL_SCHEMA) });

type DecisionRequestOptions = {
  apiKey: string;
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export const DEFAULT_DECISION_MODEL = DEFAULTS.decisionModel.model;
export function decisionModelScope(model = DEFAULT_DECISION_MODEL, endpoint = DEFAULTS.decisionModel.endpoint): string {
  return sdkDecisionModelScope(model, endpoint);
}

/** The only origin that may use the ambient `CODEX_LB_API_KEY`. */
export const CODEX_ORIGIN = new URL(DEFAULT_DECISIONS_ENDPOINT).origin;

/** A conservative estimate of serialized size, not a model-specific tokenizer. Non-ASCII is budgeted separately. */
export function estimateDecisionTokens(value: unknown): number {
  let n = 0;
  for (const c of JSON.stringify(value)) n += c.codePointAt(0)! < 128 ? 1 / 3 : 2;
  return Math.ceil(n);
}

/** A decision-model deadline: the request's own timeout, or the caller's timed-out signal. */
export function isDecisionTimeout(error: unknown, signal: AbortSignal): boolean {
  return (error instanceof DecisionError && error.code === "timeout") || abortedByTimeout(signal);
}

/** Validates a raw `{ type: "noul", noul: 0..1 }` answer from `decideRaw()`. */
export function readNoulScore(answer: unknown): number | undefined {
  const value = record(answer);
  if (value?.type !== "noul" || typeof value.noul !== "number" || !Number.isFinite(value.noul)) return undefined;
  return value.noul >= 0 && value.noul <= 1 ? value.noul : undefined;
}

/** Distinguishes SDK answer-schema validation errors from invalid JSON transport replies. */
export function isInvalidDecisionSchemaError(error: unknown): boolean {
  return error instanceof DecisionError && error.code === "invalid_response" && error.message !== "Decision model returned invalid JSON";
}

/** Safe, low-cardinality error fields (never raw bodies or credentials) for whisperer telemetry. */
export function decisionErrorFields(error: unknown): { code?: string; status?: number } {
  if (error instanceof DecisionError) {
    return { ...(error.code ? { code: error.code } : {}), ...(error.status !== undefined ? { status: error.status } : {}) };
  }
  const fields = record(error);
  const code = typeof fields?.code === "string" && /^[a-z0-9_.-]{1,64}$/iu.test(fields.code) ? fields.code : undefined;
  const status = typeof fields?.status === "number" && Number.isInteger(fields.status) ? fields.status : undefined;
  return { ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}) };
}

/**
 * A host-owned provider key lookup for the validated decision endpoint (e.g. OODA `resolveProviderCredential`).
 * Returns `undefined` when the host has no unambiguous match. The key is never logged.
 */
export type HostDecisionCredential = (endpoint: string) => string | undefined;

/**
 * Resolution order: explicit inline `apiKey`, explicit `apiKeyFile` (a missing file never selects another key), the
 * ambient `CODEX_LB_API_KEY` for the Codex origin only, then the host's provider key for the endpoint origin.
 */
export async function resolveDecisionCredential(
  config: Pick<UnblockMemoryConfig["decisionModel"], "enabled" | "apiKey" | "apiKeyFile"> & { endpoint?: string },
  hostCredential?: HostDecisionCredential,
): Promise<string | undefined> {
  if (!config.enabled) return undefined;
  if (config.apiKey !== undefined) {
    const trimmed = config.apiKey.trim();
    if (!trimmed) return undefined;
    if (/\s/u.test(trimmed)) {
      throw new DecisionError("Decision model apiKey must not contain whitespace", "invalid_credential");
    }
    return trimmed;
  }
  const endpoint = validateDecisionEndpoint(config.endpoint ?? DEFAULTS.decisionModel.endpoint);
  const codex = new URL(endpoint).origin === CODEX_ORIGIN;
  const resolved = resolveDecisionConfig({
    endpoint,
    model: DEFAULT_DECISION_MODEL,
    apiKeyFile: config.apiKeyFile,
    ambientEnvKeys: codex ? ["CODEX_LB_API_KEY"] : [],
    fileEnvKeys: codex ? ["CODEX_LB_API_KEY"] : ["CODEX_LB_API_KEY", "DECISION_MODEL_API_KEY"],
  });
  const key = await resolveDecisionApiKey(resolved);
  // An explicit key file stays fail-closed; an existing ambient key keeps precedence over the host fallback.
  if (key || config.apiKeyFile !== undefined || !hostCredential) return key;
  const hosted = hostCredential(endpoint)?.trim();
  if (!hosted) return undefined;
  if (/\s/u.test(hosted)) {
    throw new DecisionError("Host provider credential must not contain whitespace", "invalid_credential");
  }
  return hosted;
}

/** A shared, already-bound credential lookup (e.g. explicit config, then ambient env, then the host's provider key). */
export type DecisionCredentialSource = () => Promise<string | undefined>;

/** One build's consumers share credential I/O, but their abort signals and later builds stay independent. */
export function promptDecisionCredential(config: Parameters<typeof resolveDecisionCredential>[0],
  hostCredential?: HostDecisionCredential) {
  let pending: ReturnType<typeof resolveDecisionCredential> | undefined;
  return () => pending ??= resolveDecisionCredential(config, hostCredential);
}

/** Stop inference before the delivery deadline so completed answers can be ranked and rendered. */
export function decisionStageDeadline(signal: AbortSignal, budgetMs: number,
  renderReserveMs = DEFAULTS.memoryWhisperer.renderReserveMs, started = performance.now()) {
  const hardAt = budgetMs === 0 ? undefined : started + budgetMs;
  const softAt = hardAt === undefined ? undefined : hardAt - Math.min(renderReserveMs, Math.ceil(budgetMs * 0.05));
  const remainingSoftMs = () => softAt === undefined ? Infinity : Math.max(0, softAt - performance.now());
  const budget = { hardAt, softAt, remainingSoftMs,
    admits: (floorMs: number) => softAt === undefined || floorMs <= 0 || remainingSoftMs() >= floorMs };
  if (softAt === undefined) return { ...budget, signal, clear: () => {} };
  const stage = new AbortController();
  const timer = setTimeout(() => stage.abort(new DOMException("Decision stage deadline", "TimeoutError")),
    Math.ceil(remainingSoftMs()));
  timer.unref();
  return { ...budget, signal: AbortSignal.any([signal, stage.signal]), clear: () => clearTimeout(timer) };
}
export type TurnBudget = ReturnType<typeof decisionStageDeadline>;

function requestClient(params: DecisionRequestOptions, timeoutMs: number) {
  return createDecisionClient({
    endpoint: params.endpoint ?? DEFAULTS.decisionModel.endpoint,
    model: params.model ?? DEFAULT_DECISION_MODEL,
    apiKey: params.apiKey,
    ambientEnvKeys: [],
    fileEnvKeys: [],
    timeoutMs,
  });
}

/** Typed extraction call backed directly by @unblocklabs/decisions. */
export async function extractWithModel<const F extends FieldMap>(
  params: DecisionRequestOptions,
  state: string,
  fields: F,
  options?: { validateModel?: boolean },
): Promise<ExtractionResult<F>> {
  const timeoutMs = params.timeoutMs ?? DEFAULTS.decisionModel.unboundedTimeoutMs;
  return requestClient(params, timeoutMs).extract(state, fields, {
    timeoutMs,
    signal: params.signal,
    validateModel: options?.validateModel ?? true,
  });
}

/** Typed decision call backed directly by @unblocklabs/decisions. */
export async function decideWithModel<const Q extends QuestionMap>(
  params: DecisionRequestOptions,
  state: unknown,
  questions: Q,
  options?: { validateModel?: boolean; allowExtraAnswerKeys?: boolean },
): Promise<DecisionResult<Q>> {
  const timeoutMs = params.timeoutMs ?? DEFAULTS.decisionModel.unboundedTimeoutMs;
  return requestClient(params, timeoutMs).decide(state, questions, {
    timeoutMs,
    signal: params.signal,
    validateModel: options?.validateModel ?? true,
    allowExtraAnswerKeys: options?.allowExtraAnswerKeys ?? false,
  });
}

/**
 * Low-level raw JSON decision request backed by @unblocklabs/decisions `decideRaw()`,
 * for callers that intentionally tolerate partial multi-question responses (e.g. Safety Whisperer).
 */
export async function requestDecision(
  params: DecisionRequestOptions,
  state: unknown,
  questions: unknown,
): Promise<unknown> {
  const timeoutMs = params.timeoutMs ?? DEFAULTS.decisionModel.unboundedTimeoutMs;
  return requestClient(params, timeoutMs).decideRaw(state, questions, {
    timeoutMs,
    signal: params.signal,
  });
}
