import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { DecisionCredentialSource } from "./decision-client.js";
import { getContext, type MemoryToolContext } from "./tool-context.js";
import { reviewRequestContext } from "./review-tools.js";
import { managerUnavailable, ISO_TIMESTAMP_PATTERN, type MemoryManager } from "./memory-tools.js";
import { jsonResult } from "./tool-result.js";

/** A tool that parses its parameters, then runs against this agent's memory manager (unavailable if none opens). */
type ManagerToolDescriptor<Parameters extends TSchema> = {
  name: string;
  label: string;
  description: string;
  parameters: Parameters;
  run: (manager: MemoryManager, params: Static<Parameters>, signal?: AbortSignal) => Promise<ReturnType<typeof jsonResult>>;
};

function managerTool<Parameters extends TSchema>(descriptor: ManagerToolDescriptor<Parameters>) {
  return descriptor;
}

function registerManagerTool<Parameters extends TSchema>(
  api: Pick<OpenClawPluginApi, "registerTool">,
  runtime: QmdMemoryRuntime,
  descriptor: ManagerToolDescriptor<Parameters>,
) {
  const { name, label, description, parameters, run } = descriptor;
  api.registerTool((ctx) => {
    const active = getContext(ctx);
    if (!active) return null;
    return {
      name,
      label,
      description,
      parameters,
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
        const options = Value.Parse(parameters, params);
        const { manager, error } = await runtime.getMemorySearchManager(active);
        if (!manager) return managerUnavailable(error);
        return run(manager, options, signal);
      },
    };
  }, { names: [name] });
}

const reclusterParameters = Type.Object(
  {
    space: Type.Optional(
      Type.Object(
        {
          method: Type.Optional(Type.Union([Type.Literal("umap"), Type.Literal("none")])),
          nComponents: Type.Optional(Type.Integer({ minimum: 2, maximum: 100 })),
          nNeighbors: Type.Optional(Type.Integer({ minimum: 2, maximum: 200 })),
          minDist: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
        },
        { additionalProperties: false },
      ),
    ),
    hdbscan: Type.Optional(
      Type.Object(
        {
          minClusterSize: Type.Optional(Type.Integer({ minimum: 2, maximum: 100_000 })),
          minSamples: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
          clusterSelectionMethod: Type.Optional(
            Type.Union([Type.Literal("eom"), Type.Literal("leaf")]),
          ),
          clusterSelectionEpsilon: Type.Optional(Type.Number({ minimum: 0 })),
          allowSingleCluster: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    seed: Type.Optional(Type.Integer({ minimum: 0, maximum: 4_294_967_295 })),
  },
  { additionalProperties: false },
);

const reclusterTool = managerTool({
  name: "memory_recluster",
  label: "Recluster Memory",
  description:
    "Rebuild memory clusters from existing QMD vectors. Call only when memory_list_clusters reports missing or stale analysis.",
  parameters: reclusterParameters,
  async run(manager, options, signal) {
    try {
      return jsonResult(await manager.recluster(options, signal));
    } catch (analysisError) {
      return jsonResult({
        status: "unavailable",
        error: analysisError instanceof Error ? analysisError.message : String(analysisError),
      });
    }
  },
});

const listClustersParameters = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Cluster page size; 0 = all." })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
  { additionalProperties: false },
);

const listClustersTool = managerTool({
  name: "memory_list_clusters",
  label: "List Memory Clusters",
  description:
    "List current memory clusters and freshness. Call this before memory_recluster or memory_fetch_cluster. " +
    "Pass offset = page.nextOffset to read the next page.",
  parameters: listClustersParameters,
  async run(manager, { limit, offset }) {
    return jsonResult(await manager.listClusters(limit, offset));
  },
});

const fetchClusterParameters = Type.Object(
  {
    clusterId: Type.String({ pattern: "^[0-9a-f]{10}$" }),
    topK: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Member page size; 0 = all." })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    sort: Type.Optional(
      Type.Union([
        Type.Literal("representative"),
        Type.Literal("score_desc"),
        Type.Literal("score_asc"),
        Type.Literal("date_desc"),
        Type.Literal("date_asc"),
      ]),
    ),
  },
  { additionalProperties: false },
);

const fetchClusterTool = managerTool({
  name: "memory_fetch_cluster",
  label: "Fetch Memory Cluster",
  description:
    "Fetch a sorted page of QMD chunks for a clusterId returned by memory_list_clusters.",
  parameters: fetchClusterParameters,
  async run(manager, { clusterId, topK, offset, sort }) {
    return jsonResult(await manager.fetchCluster({ clusterId, topK, offset, sort }));
  },
});

const maintenanceStatus = Type.Union([
  Type.Literal("pending"),
  Type.Literal("resolved"),
  Type.Literal("deferred"),
  Type.Literal("irrelevant"),
]);

const auditQualityParameters = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Chunk page size; 0 = all." })),
  after: Type.Optional(Type.Object({
    documentId: Type.Integer({ minimum: 1 }), seq: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

function createAuditQualityTool(runtime: QmdMemoryRuntime, ctx: MemoryToolContext, config: UnblockMemoryConfig,
  credential?: DecisionCredentialSource) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_audit_quality", label: "Audit Memory Quality",
    description: "Audit a bounded page of approved indexed chunks using decision model. Records review indicators in the maintenance inbox; never edits, deletes or suppresses source data. Continue with the returned next cursor; restart without after for a cached rescan.",
    parameters: auditQualityParameters,
    async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
      const options = Value.Parse(auditQualityParameters, params);
      if (!config.qualityAudit.enabled || !config.decisionModel.enabled) return jsonResult({ status: "disabled" });
      try {
        const context = await reviewRequestContext(runtime, active, config.decisionModel, signal, credential);
        if (context.status !== "ready") return jsonResult(context);
        return jsonResult(await context.manager.auditQuality({
          ...options, corpora: config.qualityAudit.corpora, minNoise: config.qualityAudit.minNoise,
          apiKey: context.apiKey, endpoint: context.endpoint, model: context.model, timeoutMs: context.timeoutMs, signal: context.signal,
        }));
      } catch {
        return jsonResult({ status: "unavailable", reason: "Quality audit failed or was cancelled; retry the same page" });
      }
    },
  };
}

/** Matches the curation inbox's own default page. */
const DEFAULT_MAINTENANCE_PAGE = 5;
const listMaintenanceParameters = Type.Object(
  {
    status: Type.Optional(maintenanceStatus),
    /** `0` = every matching task. */
    limit: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
  { additionalProperties: false },
);

const listMaintenanceTool = managerTool({
  name: "memory_list_maintenance_tasks",
  label: "List Memory Maintenance Tasks",
  description:
    "List a bounded curation inbox of chronology, duplicate and quality-review indicators. Skip `offset` tasks to page; `limit: 0` lists all.",
  parameters: listMaintenanceParameters,
  async run(manager, { status, limit = DEFAULT_MAINTENANCE_PAGE, offset = 0 }) {
    // The curation inbox pages natively in SQL (`LIMIT`/`OFFSET`); `limit: 0` is unlimited.
    const tasks = await manager.listMaintenanceTasks({ ...(status ? { status } : {}), limit, offset });
    return jsonResult({ status: "ok", tasks });
  },
});

const isoTimestamp = Type.String({ pattern: ISO_TIMESTAMP_PATTERN });

const updateMaintenanceParameters = Type.Object(
  {
    taskId: Type.String({ pattern: "\\S" }),
    action: Type.Union([
      Type.Literal("resolve"),
      Type.Literal("defer"),
      Type.Literal("irrelevant"),
    ]),
    note: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    annotation: Type.Optional(
      Type.Object(
        {
          scope: Type.Optional(Type.Union([Type.Literal("chunk"), Type.Literal("document")])),
          eventTime: isoTimestamp,
          basis: Type.Union([
            Type.Literal("path"),
            Type.Literal("frontmatter"),
            Type.Literal("session"),
            Type.Literal("agent_verified"),
          ]),
          evidence: Type.String({ minLength: 1, maxLength: 500 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const updateMaintenanceTool = managerTool({
  name: "memory_update_maintenance_task",
  label: "Update Memory Maintenance Task",
  description:
    "Resolve completed work, defer outstanding work, or dismiss an irrelevant memory-maintenance proposal. This tool never edits source Markdown.",
  parameters: updateMaintenanceParameters,
  async run(manager, { taskId, action, note, annotation }) {
    const updated = manager.updateMaintenanceTask({
      id: taskId,
      status: action === "resolve" ? "resolved" : action === "defer" ? "deferred" : "irrelevant",
      note,
      ...(annotation
        ? { annotation: { ...annotation, scope: annotation.scope ?? "chunk" } }
        : {}),
    });
    return jsonResult(updated ? { status: "ok", task: updated } : { status: "not_found" });
  },
});

export function registerCurationTools(api: Pick<OpenClawPluginApi, "registerTool">, runtime: QmdMemoryRuntime, config: UnblockMemoryConfig,
  credential?: DecisionCredentialSource) {
  registerManagerTool(api, runtime, reclusterTool);
  registerManagerTool(api, runtime, listClustersTool);
  registerManagerTool(api, runtime, fetchClusterTool);
  api.registerTool((ctx) => createAuditQualityTool(runtime, ctx, config, credential), { names: ["memory_audit_quality"] });
  registerManagerTool(api, runtime, listMaintenanceTool);
  registerManagerTool(api, runtime, updateMaintenanceTool);
}
