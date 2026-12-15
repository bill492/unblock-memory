import { DEFAULTS } from "./defaults.js";
const { maxSessionEvents, maxSessionBytes, maxEpisodeChars, maxFollowupChars, maxFollowupMessages, maxFeedbackMessages, memoryCandidateMaxDocChars, memoryCandidateLimit } = DEFAULTS.responseAudit;
const episodeLimits = { maxSessionEvents, maxSessionBytes, maxEpisodeChars, maxFollowupChars, maxFollowupMessages, maxFeedbackMessages };
const memoryLimits = { memoryCandidateMaxDocChars, memoryCandidateLimit };
// Hash compatibility, not runtime defaults. Keep the old session limits here so explicitly configured
// legacy caps still match existing cohorts/checkpoints; unlimited sessions use a separate cohort.
const legacyLimits = {
    maxSessionEvents: 2_000, maxSessionBytes: 2_000_000, maxEpisodeChars: 24_000,
    maxFollowupChars: 12_000, maxFollowupMessages: 6, maxFeedbackMessages: 6,
    memoryCandidateMaxDocChars: 2_000, memoryCandidateLimit: 3,
};
export function responseLimitOverrides(limits) {
    return Object.fromEntries(Object.entries(limits).filter(([key, value]) => value !== legacyLimits[key]));
}
export function responseEpisodeLimits(config) {
    return {
        maxSessionEvents: config.maxSessionEvents ?? maxSessionEvents,
        maxSessionBytes: config.maxSessionBytes ?? maxSessionBytes,
        maxEpisodeChars: config.maxEpisodeChars ?? maxEpisodeChars,
        maxFollowupChars: config.maxFollowupChars ?? maxFollowupChars,
        maxFollowupMessages: config.maxFollowupMessages ?? maxFollowupMessages,
        maxFeedbackMessages: config.maxFeedbackMessages ?? maxFeedbackMessages,
    };
}
export function resolveResponseAudit(value, corpora) {
    const defaults = { enabled: false, sentimentEnabled: true, senderIds: [], chatTypes: ["direct"],
        historyMessages: DEFAULTS.responseAudit.defaultHistoryMessages, lookbackDays: DEFAULTS.responseAudit.defaultLookbackDays,
        maxEpisodes: DEFAULTS.responseAudit.defaultMaxEpisodes, maxSessionsPerPass: DEFAULTS.responseAudit.maxSessionsPerPass,
        intervalMinutes: DEFAULTS.responseAudit.defaultIntervalMinutes, deadlineMs: DEFAULTS.responseAudit.deadlineMs,
        episodeConcurrency: DEFAULTS.responseAudit.episodeConcurrency, memoryCorpora: [], ...episodeLimits, ...memoryLimits };
    if (value === undefined)
        return defaults;
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("responseAudit must be an object");
    const v = value;
    for (const key of Object.keys(v))
        if (!Object.hasOwn(defaults, key))
            throw new Error(`unknown responseAudit property: ${key}`);
    // Only an omitted key takes its default: an explicit `null` fails validation instead of silently defaulting.
    const given = (key) => v[key] === undefined ? defaults[key] : v[key];
    const enabled = given("enabled");
    if (typeof enabled !== "boolean")
        throw new Error("responseAudit.enabled must be boolean");
    const sentimentEnabled = given("sentimentEnabled");
    if (typeof sentimentEnabled !== "boolean")
        throw new Error("responseAudit.sentimentEnabled must be boolean");
    const strings = (key) => {
        const raw = given(key);
        if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string" && !!x.trim())) {
            throw new Error(`responseAudit.${key} must be a non-blank string array`);
        }
        return [...new Set(raw.map(x => x.trim()))];
    };
    const rawSenderIds = strings("senderIds"), chatTypes = strings("chatTypes"), memoryCorpora = strings("memoryCorpora");
    const senderIds = rawSenderIds.includes("*") ? ["*"] : rawSenderIds;
    if (!chatTypes.length || !chatTypes.every((x) => ["direct", "group", "channel"].includes(x))) {
        throw new Error("responseAudit.chatTypes must specify direct, group or channel");
    }
    if (enabled && !senderIds.length)
        throw new Error("responseAudit requires explicit approved human senderIds");
    if (memoryCorpora.some(name => !corpora.some(c => c.name === name && c.kind === "files"))) {
        throw new Error("responseAudit.memoryCorpora must name configured file corpora");
    }
    const integer = (key) => {
        const n = given(key);
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
            throw new Error(`invalid responseAudit.${key}`);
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
export function responseLookbackStart(lookbackDays, now) {
    return lookbackDays === 0 ? Number.MIN_SAFE_INTEGER : now - lookbackDays * 86_400_000;
}
