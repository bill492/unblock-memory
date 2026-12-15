import type { ChatType, CorpusConfig } from "./config.js";
declare const episodeLimits: {
    maxSessionEvents: number;
    maxSessionBytes: number;
    maxEpisodeChars: number;
    maxFollowupChars: number;
    maxFollowupMessages: number;
    maxFeedbackMessages: number;
};
declare const memoryLimits: {
    memoryCandidateMaxDocChars: number;
    memoryCandidateLimit: number;
};
declare const legacyLimits: {
    maxSessionEvents: number;
    maxSessionBytes: number;
    maxEpisodeChars: number;
    maxFollowupChars: number;
    maxFollowupMessages: number;
    maxFeedbackMessages: number;
    memoryCandidateMaxDocChars: number;
    memoryCandidateLimit: number;
};
export declare function responseLimitOverrides(limits: Partial<typeof legacyLimits>): Record<string, number>;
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
export declare function responseEpisodeLimits(config: Partial<typeof episodeLimits>): {
    maxSessionEvents: number;
    maxSessionBytes: number;
    maxEpisodeChars: number;
    maxFollowupChars: number;
    maxFollowupMessages: number;
    maxFeedbackMessages: number;
};
export declare function resolveResponseAudit(value: unknown, corpora: readonly CorpusConfig[]): ResponseAuditConfig;
export declare function responseLookbackStart(lookbackDays: number, now: number): number;
export {};
