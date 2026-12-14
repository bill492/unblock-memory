import type { TranscriptReadLimits } from "./agent-transcript.js";
import { DatabaseSync } from "node:sqlite";
import type { UnblockMemoryConfig } from "./config.js";
import { type HostDecisionCredential } from "./decision-client.js";
import { type InsideOutSource, type InsideOutSourcePaths, type InsideOutTranscriptUnavailable, type UserTurnClassifier } from "./inside-out-sources.js";
import { emotionBaselineHistory, type SentimentDriftOptions } from "./emotion-baselines.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
export { linkInsideOutPeople, purgeInsideOutPerson, refreshInsideOutBaselines, refreshInsideOutBaselinesAsync } from "./inside-out-store.js";
/** One fenced `mode='run'` singleton per agent store replaces the old process-local lock. */
export declare const INSIDE_OUT_WORK_KIND = "inside_out_grade";
export declare const INSIDE_OUT_WORK_SCOPE = "agent";
type Message = {
    id: string;
    role: "user" | "assistant";
    text: string;
    human?: string;
};
export declare function humanIdentity(source: InsideOutSource, message: NonNullable<InsideOutSource["events"][number]["message"]>): {
    channel: string;
    sender: string;
    human: string;
};
export declare function userTurnClassifier(syntheticInput?: SyntheticInputFilterConfig, strip?: (text: string) => string): UserTurnClassifier;
export declare function interactions(source: InsideOutSource, budget: number, cached: (id: string) => boolean, after: number, syntheticInput?: SyntheticInputFilterConfig, purged?: (sessionId: string, messageId: string) => boolean, strip?: (text: string) => string): Generator<{
    id: string;
    messageId: string;
    assistantId: string;
    human: string;
    sender: string;
    channel: string;
    targetAt: number | null;
    trimmed: boolean;
    oversized: boolean;
    state: {
        history: Message[];
        target: Message;
    };
}, void, unknown>;
/** Synchronous graceful release for `gateway_stop`: call before aborting so the pass adds no strikes. */
export declare function interruptInsideOut(owner: string, now?: number): number;
/** Explicit legacy repair: only read sources owning unlinked reviews; never rejudge their text. */
export declare function repairInsideOutIdentities(options: InsideOutSourcePaths & {
    storePath: string;
    signal?: AbortSignal;
}): Promise<{
    repaired: number;
    errors: string[];
}>;
type InsideOutInteraction = ReturnType<typeof interactions> extends Generator<infer T> ? T : never;
export declare const interactionInputHash: (interaction: InsideOutInteraction) => string;
type InsideOutRunResult = {
    reviewed: number;
    cached: number;
    failed: number;
    sources: number;
    skippedSources: number;
    errors: string[];
    sourceUnavailable: Record<InsideOutTranscriptUnavailable["reason"], number>;
    baselineError?: string;
};
type InsideOutRunOptions = InsideOutSourcePaths & {
    storePath: string;
    config: UnblockMemoryConfig;
    signal?: AbortSignal;
    retry?: boolean;
    sessionId?: string;
    /** Explicit operator/CLI pass: claim now when unleased instead of waiting for the schedule. */
    manual?: boolean;
    /** Lease owner; the gateway passes a stable one so `interruptInsideOut` can release it on stop. */
    owner?: string;
    leaseMs?: number;
    heartbeatMs?: number;
    /** Live-transcript read limits (`0`/omitted = unlimited). */
    limits?: Omit<TranscriptReadLimits, "maxSeq">;
    /** OODA host provider key, consulted only after explicit `decisionModel` config and the ambient Codex key. */
    hostCredential?: HostDecisionCredential;
};
/**
 * Scheduled passes run only when the agent's `inside_out_grade` row is due, so repeated `gateway_start`
 * calls and hot-replaced instances cannot re-run inside `intervalMinutes`. Manual passes start at once but
 * never overlap a live lease held by another process.
 */
export declare function runInsideOut(options: InsideOutRunOptions): Promise<InsideOutRunResult | {
    status: string;
    reason?: undefined;
} | {
    status: "skipped";
    reason: "already_running" | "not_due";
}>;
export declare function reportInsideOutBaselines(path: string, options?: Parameters<typeof emotionBaselineHistory>[1]): {
    id: string;
    person_id: string;
    rubric: string;
    model: string;
    version: string;
    week_start: number;
    week_end: number;
    computed_at: number;
    weekly: {
        joy: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        sadness: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        fear: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        anger: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        disgust: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        surprise: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
    };
    cumulative: {
        joy: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        sadness: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        fear: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        anger: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        disgust: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
        surprise: {
            count: number;
            mean: number | null;
            min: number | null;
            p10: number | null;
            median: number | null;
            p90: number | null;
            max: number | null;
            distribution: [number, number][];
        };
    };
}[];
/** Read-only long-horizon drift per person: absolute valence, anger, and agent-directed audit sentiment. */
export declare function reportInsideOutDrift(path: string, options?: SentimentDriftOptions): import("./emotion-baselines.js").SentimentDriftReport[];
/**
 * Weekly 6-emotion baselines plus the parts that relative scores cannot show: each person's absolute
 * intensity distribution and the anchored drift summary. Read-only.
 */
export declare function reportInsideOutBaselineOverview(path: string, options?: Parameters<typeof emotionBaselineHistory>[1] & {
    drift?: SentimentDriftOptions;
}): {
    baselines: {
        id: string;
        person_id: string;
        rubric: string;
        model: string;
        version: string;
        week_start: number;
        week_end: number;
        computed_at: number;
        weekly: {
            joy: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            sadness: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            fear: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            anger: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            disgust: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            surprise: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
        };
        cumulative: {
            joy: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            sadness: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            fear: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            anger: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            disgust: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
            surprise: {
                count: number;
                mean: number | null;
                min: number | null;
                p10: number | null;
                median: number | null;
                p90: number | null;
                max: number | null;
                distribution: [number, number][];
            };
        };
    }[];
    intensity: import("./emotion-baselines.js").IntensityProfile[];
    drift: {
        people: number;
        evaluated: number;
        flagged: import("./emotion-baselines.js").SentimentDriftReport[];
    };
};
export declare function reportInsideOut(path: string | DatabaseSync, options?: {
    summary?: boolean;
    sender?: string;
    sessionId?: string;
    since?: number;
    emotion?: string;
    min?: number;
    bucket?: string;
    personId?: string;
    personal?: boolean;
    deviationHistory?: boolean;
    /** Prior intensity grades needed before an export row gets a relative intensity percentile. */
    minInteractions?: number;
}): Record<string, unknown>[];
