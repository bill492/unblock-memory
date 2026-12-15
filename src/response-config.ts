import { DEFAULTS } from "./defaults.js";
import type { ChatType, CorpusConfig } from "./config.js";

const { maxSessionEvents, maxSessionBytes, maxEpisodeChars, maxFollowupChars, maxFollowupMessages, maxFeedbackMessages,
  memoryCandidateMaxDocChars, memoryCandidateLimit } = DEFAULTS.responseAudit;
const episodeLimits = { maxSessionEvents, maxSessionBytes, maxEpisodeChars, maxFollowupChars, maxFollowupMessages, maxFeedbackMessages };
const memoryLimits = { memoryCandidateMaxDocChars, memoryCandidateLimit };

// Hash compatibility, not runtime defaults. Keep the old session limits here so explicitly configured
// legacy caps still match existing cohorts/checkpoints; unlimited sessions use a separate cohort.
const legacyLimits = {
  maxSessionEvents: 2_000, maxSessionBytes: 2_000_000, maxEpisodeChars: 24_000,
  maxFollowupChars: 12_000, maxFollowupMessages: 6, maxFeedbackMessages: 6,
  memoryCandidateMaxDocChars: 2_000, memoryCandidateLimit: 3,
};

export function responseLimitOverrides(limits: Partial<typeof legacyLimits>): Record<string, number> {
  return Object.fromEntries(Object.entries(limits).filter(([key, value]) =>
    value !== legacyLimits[key as keyof typeof legacyLimits]));
}

export type ResponseAuditConfig = {
  enabled: boolean;
  sentimentEnabled: boolean;
  senderIds: string[];
  chatTypes: ChatType[];
  historyMessages: number;
  lookbackDays: number;
  maxEpisodes: number;
  maxSessionsPerPass: number;
  intervalMinutes: number;
  deadlineMs?: number;
  /** Episodes judged concurrently within one session; 1 = serial, 0 = unlimited. Never part of a cohort or revision. */
  episodeConcurrency?: number;
  memoryCorpora: string[];
} & Partial<typeof episodeLimits & typeof memoryLimits>;

export function responseEpisodeLimits(config: Partial<typeof episodeLimits>) {
  return {
    maxSessionEvents: config.maxSessionEvents ?? maxSessionEvents,
    maxSessionBytes: config.maxSessionBytes ?? maxSessionBytes,
    maxEpisodeChars: config.maxEpisodeChars ?? maxEpisodeChars,
    maxFollowupChars: config.maxFollowupChars ?? maxFollowupChars,
    maxFollowupMessages: config.maxFollowupMessages ?? maxFollowupMessages,
    maxFeedbackMessages: config.maxFeedbackMessages ?? maxFeedbackMessages,
  };
}

export function resolveResponseAudit(value: unknown, corpora: readonly CorpusConfig[]): ResponseAuditConfig {
  const defaults: Required<ResponseAuditConfig> = { enabled: false, sentimentEnabled: true, senderIds: [], chatTypes: ["direct"],
    historyMessages: DEFAULTS.responseAudit.defaultHistoryMessages, lookbackDays: DEFAULTS.responseAudit.defaultLookbackDays,
    maxEpisodes: DEFAULTS.responseAudit.defaultMaxEpisodes, maxSessionsPerPass: DEFAULTS.responseAudit.maxSessionsPerPass,
    intervalMinutes: DEFAULTS.responseAudit.defaultIntervalMinutes, deadlineMs: DEFAULTS.responseAudit.deadlineMs,
    episodeConcurrency: DEFAULTS.responseAudit.episodeConcurrency, memoryCorpora: [], ...episodeLimits, ...memoryLimits };
  if (value === undefined) return defaults;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("responseAudit must be an object");
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!Object.hasOwn(defaults, key)) throw new Error(`unknown responseAudit property: ${key}`);
  // Only an omitted key takes its default: an explicit `null` fails validation instead of silently defaulting.
  const given = <K extends keyof typeof defaults>(key: K): unknown => v[key] === undefined ? defaults[key] : v[key];
  const enabled = given("enabled");
  if (typeof enabled !== "boolean") throw new Error("responseAudit.enabled must be boolean");
  const sentimentEnabled = given("sentimentEnabled");
  if (typeof sentimentEnabled !== "boolean") throw new Error("responseAudit.sentimentEnabled must be boolean");
  const strings = (key: "senderIds" | "chatTypes" | "memoryCorpora") => {
    const raw = given(key);
    if (!Array.isArray(raw) || !raw.every((x): x is string => typeof x === "string" && !!x.trim())) {
      throw new Error(`responseAudit.${key} must be a non-blank string array`);
    }
    return [...new Set(raw.map(x => x.trim()))];
  };
  const rawSenderIds = strings("senderIds"), chatTypes = strings("chatTypes"), memoryCorpora = strings("memoryCorpora");
  const senderIds = rawSenderIds.includes("*") ? ["*"] : rawSenderIds;
  if (!chatTypes.length || !chatTypes.every((x): x is ChatType => ["direct", "group", "channel"].includes(x))) {
    throw new Error("responseAudit.chatTypes must specify direct, group or channel");
  }
  if (enabled && !senderIds.length) throw new Error("responseAudit requires explicit approved human senderIds");
  if (memoryCorpora.some(name => !corpora.some(c => c.name === name && c.kind === "files"))) {
    throw new Error("responseAudit.memoryCorpora must name configured file corpora");
  }
  const integer = (key: "historyMessages" | "lookbackDays" | "maxEpisodes" | "maxSessionsPerPass" | "intervalMinutes" | "deadlineMs" |
    "episodeConcurrency" |
    keyof typeof episodeLimits | keyof typeof memoryLimits) => {
    const n = given(key);
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error(`invalid responseAudit.${key}`);
    return n;
  };
  return { enabled, sentimentEnabled, senderIds, chatTypes, memoryCorpora, historyMessages: integer("historyMessages"),
    lookbackDays: integer("lookbackDays"), maxEpisodes: integer("maxEpisodes"), maxSessionsPerPass: integer("maxSessionsPerPass"),
    intervalMinutes: integer("intervalMinutes"), deadlineMs: integer("deadlineMs"),
    episodeConcurrency: integer("episodeConcurrency"), maxSessionEvents: integer("maxSessionEvents"), maxSessionBytes: integer("maxSessionBytes"),
    maxEpisodeChars: integer("maxEpisodeChars"), maxFollowupChars: integer("maxFollowupChars"),
    maxFollowupMessages: integer("maxFollowupMessages"), maxFeedbackMessages: integer("maxFeedbackMessages"),
    memoryCandidateMaxDocChars: integer("memoryCandidateMaxDocChars"), memoryCandidateLimit: integer("memoryCandidateLimit") };
}

export function responseLookbackStart(lookbackDays: number, now: number): number {
  return lookbackDays === 0 ? Number.MIN_SAFE_INTEGER : now - lookbackDays * 86_400_000;
}
