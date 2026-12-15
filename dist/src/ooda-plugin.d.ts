import type { OodaHostContext, OodaPluginApi, Principal } from "@unblocklabs/ooda-sdk";
import { resolveOodaConfig } from "./ooda-config.js";
import { QmdMemoryRuntime } from "./qmd-runtime.js";
import { PeopleStorePool } from "./people-store-pool.js";
type Settings = ReturnType<typeof resolveOodaConfig>;
/** Coalesces transcript commits into debounced People identity writes and backed-off session sync passes. */
export declare function createCommitCoalescer(deps: {
    agentId: string;
    stores: PeopleStorePool;
    runtime: QmdMemoryRuntime;
    runtimeInit: {
        cfg: Record<string, unknown>;
        agentId: string;
    };
    sessionSyncEnabled: boolean;
    /** Backoff for failed sync passes (`syncRetryMs` doubling up to `syncRetryMaxMs`); commits never bypass it. */
    retry: Settings["syncRetry"];
    /** Longest an owed sync waits on overlapping retrieval wakes before running anyway (`0` = until every wake settles). */
    maxWakeDeferralMs: number;
    signal: AbortSignal;
    logger: OodaHostContext["logger"];
    warn: (error: unknown) => void;
}): {
    queue: (requestSync: boolean) => void;
    cancelTimer(): void;
    runningSync(): Promise<void>[];
    /** Defers commit-triggered sync until the returned release runs (idempotent: call it on settle and at the deadline). */
    beginWake(): () => void;
    observePeopleWake(principal: Principal): void;
    enqueuePeopleSighting(principal?: Principal): void;
    drainPeople(): Promise<void>;
};
declare function register(api: OodaPluginApi): void;
declare const _default: {
    manifest: {
        id: string;
        name: string;
        version: string;
        sdkApiVersion: number;
        minSdkMinor: number;
        skills: string[];
        entry: string;
    };
    register: typeof register;
};
export default _default;
