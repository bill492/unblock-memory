import { DEFAULTS } from "./defaults.js";
export const LEGACY_EXTRACTION_PROPOSAL_LIMITS = {
    maxProposals: 20, maxFactChars: 600, maxQuoteChars: 512, maxEvidencePerProposal: 4,
};
export function extractionProposalLimits(config) {
    return {
        maxProposals: config.maxProposals ?? DEFAULTS.extraction.maxProposals,
        maxFactChars: config.maxFactChars ?? DEFAULTS.extraction.maxFactChars,
        maxQuoteChars: config.maxQuoteChars ?? DEFAULTS.extraction.maxQuoteChars,
        maxEvidencePerProposal: config.maxEvidencePerProposal ?? DEFAULTS.extraction.maxEvidencePerProposal,
    };
}
export function resolveExtraction(value, corpora) {
    const defaults = { enabled: false, publish: false, intervalMinutes: DEFAULTS.extraction.intervalMinutes,
        chatTypes: [], historyMessages: DEFAULTS.extraction.historyMessages, maxBatches: DEFAULTS.extraction.maxBatches,
        maxEntryBytes: 0, ...extractionProposalLimits({}), minSupport: DEFAULTS.extraction.minSupport,
        minRetention: DEFAULTS.extraction.minRetention, minReplacement: DEFAULTS.extraction.minReplacement,
        validatorConcurrency: DEFAULTS.extraction.validatorConcurrency };
    if (value === undefined)
        return defaults;
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("extraction must be an object");
    const v = value;
    for (const key of Object.keys(v))
        if (!Object.hasOwn(defaults, key))
            throw new Error(`Unknown extraction property: ${key}`);
    // Only an omitted key takes its default: an explicit `null` fails validation instead of silently defaulting.
    const given = (key) => v[key] === undefined ? defaults[key] : v[key];
    const enabled = given("enabled"), publish = given("publish");
    if (typeof enabled !== "boolean" || typeof publish !== "boolean")
        throw new Error("extraction enabled/publish must be booleans");
    const chatTypes = given("chatTypes");
    const sessions = corpora.find(c => c.kind === "sessions");
    if (!Array.isArray(chatTypes) || !chatTypes.every((t) => typeof t === "string" && ["direct", "channel", "group"].includes(t) && sessions?.chatTypes.includes(t) === true)) {
        throw new Error("extraction.chatTypes must be a subset of configured session chat types");
    }
    if (enabled && !chatTypes.length)
        throw new Error("extraction requires explicit approved chatTypes");
    if (enabled && corpora.some(c => c.name === "extracted"))
        throw new Error("extraction reserves the derived corpus name extracted");
    const integer = (key) => {
        const n = given(key);
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
            throw new Error(`Invalid extraction.${key}`);
        return n;
    };
    const probability = (key) => {
        const n = given(key);
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1)
            throw new Error(`Invalid extraction.${key}`);
        return n;
    };
    return { enabled, publish, chatTypes: [...new Set(chatTypes)], intervalMinutes: integer("intervalMinutes"),
        historyMessages: integer("historyMessages"), maxBatches: integer("maxBatches"),
        maxEntryBytes: integer("maxEntryBytes"), maxProposals: integer("maxProposals"), maxFactChars: integer("maxFactChars"),
        maxQuoteChars: integer("maxQuoteChars"), maxEvidencePerProposal: integer("maxEvidencePerProposal"),
        minSupport: probability("minSupport"), minRetention: probability("minRetention"), minReplacement: probability("minReplacement"),
        validatorConcurrency: integer("validatorConcurrency") };
}
