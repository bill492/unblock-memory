import { DEFAULTS } from "./defaults.js";
import type { ChatType, CorpusConfig } from "./config.js";

export type ExtractionProposalLimits = Partial<Pick<typeof DEFAULTS.extraction,
  "maxProposals" | "maxFactChars" | "maxQuoteChars" | "maxEvidencePerProposal">>;
export const LEGACY_EXTRACTION_PROPOSAL_LIMITS = {
  maxProposals: 20, maxFactChars: 600, maxQuoteChars: 512, maxEvidencePerProposal: 4,
} satisfies Required<ExtractionProposalLimits>;

export function extractionProposalLimits(config: ExtractionProposalLimits) {
  return {
    maxProposals: config.maxProposals ?? DEFAULTS.extraction.maxProposals,
    maxFactChars: config.maxFactChars ?? DEFAULTS.extraction.maxFactChars,
    maxQuoteChars: config.maxQuoteChars ?? DEFAULTS.extraction.maxQuoteChars,
    maxEvidencePerProposal: config.maxEvidencePerProposal ?? DEFAULTS.extraction.maxEvidencePerProposal,
  };
}

export type ExtractionConfig = { enabled: boolean; publish: boolean; intervalMinutes: number;
  chatTypes: ChatType[]; historyMessages: number; maxBatches: number; maxEntryBytes?: number;
  minSupport: number; minRetention: number;
  /** Validation packs judged in parallel per chunk; `0` = unlimited. Omitted = `DEFAULTS.extraction.validatorConcurrency`. */
  validatorConcurrency?: number;
  /** @deprecated Accepted for existing configs. Observations never replace prior facts. */
  minReplacement: number } & ExtractionProposalLimits;
export function resolveExtraction(value: unknown, corpora: readonly CorpusConfig[]): ExtractionConfig {
  const defaults = { enabled: false, publish: false, intervalMinutes: DEFAULTS.extraction.intervalMinutes,
    chatTypes: [], historyMessages: DEFAULTS.extraction.historyMessages, maxBatches: DEFAULTS.extraction.maxBatches,
    maxEntryBytes: 0, ...extractionProposalLimits({}), minSupport: DEFAULTS.extraction.minSupport,
    minRetention: DEFAULTS.extraction.minRetention, minReplacement: DEFAULTS.extraction.minReplacement,
    validatorConcurrency: DEFAULTS.extraction.validatorConcurrency };
  if (value === undefined) return defaults;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("extraction must be an object");
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!Object.hasOwn(defaults, key)) throw new Error(`Unknown extraction property: ${key}`);
  // Only an omitted key takes its default: an explicit `null` fails validation instead of silently defaulting.
  const given = <K extends keyof typeof defaults>(key: K): unknown => v[key] === undefined ? defaults[key] : v[key];
  const enabled = given("enabled"), publish = given("publish");
  if (typeof enabled !== "boolean" || typeof publish !== "boolean") throw new Error("extraction enabled/publish must be booleans");
  const chatTypes = given("chatTypes");
  const sessions = corpora.find(c => c.kind === "sessions");
  if (!Array.isArray(chatTypes) || !chatTypes.every((t): t is ChatType =>
    typeof t === "string" && ["direct", "channel", "group"].includes(t) && sessions?.chatTypes.includes(t as ChatType) === true)) {
    throw new Error("extraction.chatTypes must be a subset of configured session chat types");
  }
  if (enabled && !chatTypes.length) throw new Error("extraction requires explicit approved chatTypes");
  if (enabled && corpora.some(c => c.name === "extracted")) throw new Error("extraction reserves the derived corpus name extracted");
  const integer = (key: "intervalMinutes" | "historyMessages" | "maxBatches" | "maxEntryBytes" | "validatorConcurrency" | keyof ExtractionProposalLimits) => {
    const n = given(key);
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error(`Invalid extraction.${key}`);
    return n;
  };
  const probability = (key: "minSupport" | "minRetention" | "minReplacement") => {
    const n = given(key);
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) throw new Error(`Invalid extraction.${key}`);
    return n;
  };
  return { enabled, publish, chatTypes: [...new Set(chatTypes)], intervalMinutes: integer("intervalMinutes"),
    historyMessages: integer("historyMessages"), maxBatches: integer("maxBatches"),
    maxEntryBytes: integer("maxEntryBytes"), maxProposals: integer("maxProposals"), maxFactChars: integer("maxFactChars"),
    maxQuoteChars: integer("maxQuoteChars"), maxEvidencePerProposal: integer("maxEvidencePerProposal"),
    minSupport: probability("minSupport"), minRetention: probability("minRetention"), minReplacement: probability("minReplacement"),
    validatorConcurrency: integer("validatorConcurrency") };
}
