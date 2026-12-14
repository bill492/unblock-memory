import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { Type } from "typebox";
import type { UnblockMemoryConfig } from "./config.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { type DecisionCredentialSource } from "./decision-client.js";
import type { RecallLedgerWriter } from "./recall-ledger.js";
import type { MemoryReadResult } from "./contracts.js";
import type { FallbackSearchTracker } from "./fallback-search.js";
export declare function managerUnavailable(error?: string): {
    content: {
        type: "text";
        text: string;
    }[];
    details: {
        status: string;
        error: string;
    };
};
export declare const ISO_TIMESTAMP_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$";
export type RecallLedgerSink = {
    writer: RecallLedgerWriter;
    dbPathForAgent: (agentId: string) => string;
    /** Retrieval recipe label stamped on every exposure this sink records. */
    recipeHash?: string;
};
export type MemoryManager = NonNullable<Awaited<ReturnType<QmdMemoryRuntime["getMemorySearchManager"]>>["manager"]>;
export declare function createSearchTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext, decisionModel: UnblockMemoryConfig["decisionModel"], retrieval: UnblockMemoryConfig["retrieval"], diagnostics: WhispererDiagnostics, recallLedger?: RecallLedgerSink, fallback?: FallbackSearchTracker, host?: "openclaw" | "ooda", credential?: DecisionCredentialSource): AnyAgentTool | null;
export declare function createGetTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext, recallLedger?: RecallLedgerSink, fallback?: FallbackSearchTracker, host?: "openclaw" | "ooda"): {
    name: string;
    label: string;
    description: string;
    parameters: Type.TObject<{
        path: Type.TString;
        from: Type.TOptional<Type.TInteger>;
        cursor: Type.TOptional<Type.TObject<{
            line: Type.TInteger;
            offset: Type.TInteger;
            revision: Type.TString;
        }>>;
        lines: Type.TOptional<Type.TInteger>;
    }>;
    execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        details: {
            status: string;
            error: string;
        };
    } | {
        content: {
            type: "text";
            text: string;
        }[];
        details: MemoryReadResult;
    }>;
} | null;
export declare function createSyncSessionsTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext): {
    name: string;
    label: string;
    description: string;
    parameters: Type.TObject<{
        force: Type.TOptional<Type.TBoolean>;
    }>;
    execute(_toolCallId: string, params: unknown): Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        details: import("./qmd-runtime.js").SessionSyncStartResult;
    }>;
} | null;
export declare function createSyncStatusTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext): {
    name: string;
    label: string;
    description: string;
    parameters: Type.TObject<{}>;
    execute(_toolCallId: string, params: unknown): Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        details: import("./qmd-runtime.js").SessionSyncStatus;
    }>;
} | null;
