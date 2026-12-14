import { DEFAULTS } from "./defaults.js";
import { jsonResult } from "./tool-result.js";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { IsLiteralString, Type, type Static, type TObject, type TSchema, type TUnion } from "typebox";
import { Value } from "typebox/value";
import { record } from "./guards.js";
import type { UnblockMemoryConfig } from "./config.js";
import { renderPeopleWhisper } from "./people-hooks.js";
import { renderPeopleDossier } from "./people-background.js";
import {
  DossierConflictError,
  PERSON_DOSSIER_WRITE_SCHEMA,
  type PeopleStore,
} from "./people-database.js";
import type { PeopleStorePool as PeopleStores } from "./people-store-pool.js";
import { getContext, type AgentDisplayName } from "./tool-context.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import { reviewPersonDossier } from "./people-dossier-review.js";
import type { DecisionCredentialSource } from "./decision-client.js";
import {
  syncSlackDirectory,
  type SlackDirectoryReader,
} from "./people-directory.js";

const nonEmpty = Type.String({ pattern: "\\S", maxLength: 1000 });
const inspectVariants = Type.Union([
  Type.Object(
    {
      view: Type.Literal("person"),
      personId: Type.String({
        pattern: "\\S",
        maxLength: 1000,
        description: "PeopleSQL person ID. Use identity when only Slack IDs are known.",
      }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      view: Type.Literal("person"),
      identity: Type.Object(
        {
          provider: Type.Literal("slack"),
          accountScope: Type.String({
            pattern: "\\S",
            maxLength: 1000,
            description: "Configured Slack account ID, for example default.",
          }),
          externalId: Type.String({
            pattern: "\\S",
            maxLength: 1000,
            description: "Exact Slack user ID.",
          }),
        },
        {
          additionalProperties: false,
          description: "Exact Slack identity for the person to inspect.",
        },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      view: Type.Literal("people"),
      includeInactive: Type.Optional(Type.Boolean({ description: "Include unavailable/archived people for a complete dossier audit; never reactivate them." })),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description: "Maximum active people to return.",
        }),
      ),
      offset: Type.Optional(
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "People to skip." }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      view: Type.Literal("dossier_changes"),
      personId: nonEmpty,
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description: "Maximum dossier change summaries to return, newest first.",
        }),
      ),
      offset: Type.Optional(
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Changes to skip." }),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      view: Type.Literal("dossier_change"),
      personId: nonEmpty,
      changeId: nonEmpty,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      view: Type.Literal("todos"),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description: "Maximum actionable todos to return.",
        }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Todos to skip." })),
    },
    { additionalProperties: false },
  ),
]);

const updateVariants = Type.Union([
  Type.Object(
    {
      action: Type.Literal("set_injection"),
      personId: nonEmpty,
      enabled: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("replace_dossier"),
      personId: nonEmpty,
      dossier: PERSON_DOSSIER_WRITE_SCHEMA,
      reason: Type.String({ pattern: "\\S", maxLength: 500 }),
      expectedRevision: Type.Optional(Type.Union([nonEmpty, Type.Null()], {
        description: "Revision returned by memory_people_inspect; null means no prior dossier change.",
      })),
      agentName: Type.Optional(Type.String({ pattern: "\\S", maxLength: 100 })),
      manualVerification: Type.Optional(Type.String({ pattern: "\\S", maxLength: 400,
        description: "Source-specific attestation that you checked every saved claim, its scope and any newer corrections. Distinguish explicit preferences from provisional agent lessons. Skips automated review; recorded as manual. Never use as a blind retry switch." })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("delete_dossier"),
      personId: nonEmpty,
      reason: nonEmpty,
      expectedRevision: Type.Optional(Type.Union([nonEmpty, Type.Null()])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("set_company"),
      personId: nonEmpty,
      companyName: Type.String({ pattern: "\\S", maxLength: 500 }),
      primaryDomain: Type.Optional(Type.String({ pattern: "\\S", maxLength: 500 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("resolve_todo"),
      deduplicationKey: nonEmpty,
      note: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("soft_delete_person"),
      personId: nonEmpty,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("restore_person"),
      personId: nonEmpty,
    },
    { additionalProperties: false },
  ),
]);

/** Tool transports require object roots; the original closed variants still validate execution. */
function objectParameters({ anyOf }: TUnion<TObject[]>) {
  const byKey = new Map<string, Set<TSchema>>();
  for (const variant of anyOf) {
    for (const [key, schema] of Object.entries(variant.properties)) {
      let schemas = byKey.get(key);
      if (!schemas) byKey.set(key, schemas = new Set());
      schemas.add(schema);
    }
  }
  return Type.Object(Object.fromEntries([...byKey].map(([key, set]) => {
    const schemas = [...set];
    const schema = schemas.length === 1 ? schemas[0]! : schemas.every(IsLiteralString)
      ? Type.Enum([...new Set(schemas.map(value => value.const))], { type: "string" })
      : Type.Union(schemas);
    return [key, anyOf.every(variant => variant.required?.includes(key)) ? schema : Type.Optional(schema)];
  })), { additionalProperties: false });
}

function pickOodaVariant(raw: unknown, variants: TUnion<TObject[]>) {
  const input = record(raw);
  if (!input) return raw;
  for (const variant of variants.anyOf) {
    const picked = Object.fromEntries(Object.entries(input).filter(([key]) => Object.hasOwn(variant.properties, key)));
    if (Value.Check(variant, picked)) return picked;
  }
  return raw;
}

const inspectParameters = objectParameters(inspectVariants);
const updateParameters = objectParameters(updateVariants);

const syncParameters = Type.Object(
  {
    accountId: Type.String({ pattern: "\\S", maxLength: 200 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: DEFAULTS.people.slackCursorMaxChars,
      description: "Pass nextCursor from the preceding sync of the same Slack account." })),
  },
  { additionalProperties: false },
);

function personView(
  stores: PeopleStores,
  agentId: string,
  selector:
    | { view: "person"; personId: string }
    | {
        view: "person";
        identity: { provider: "slack"; accountScope: string; externalId: string };
      },
  maxChars: number,
) {
  const store = stores.get(agentId);
  const person =
    "personId" in selector
      ? store.getPerson(selector.personId)
      : store.findPersonByIdentity(
          selector.identity.provider,
          selector.identity.accountScope,
          selector.identity.externalId,
        );
  if (!person) return { status: "not_found" as const };
  // Read the revision first: a concurrent write can make it stale, never pair an older dossier with a newer revision.
  const revision = store.getDossierRevision(person.id);
  const dossier = store.getDossier(person.id);
  const contribution =
    person.status === "active" && person.injectionEnabled && dossier
      ? renderPeopleWhisper(renderPeopleDossier(dossier.dossier, Date.now(), store.agentLessonMaxTtlMs), maxChars)
      : undefined;
  const identities = store.listIdentities(person.id);
  const corePersonId = person.corePersonId;
  const linkedSiblingIds = corePersonId && [...new Set(identities.flatMap(identity => {
    if (identity.isBot === true || identity.isDeactivated || ("identity" in selector &&
        (identity.provider !== selector.identity.provider || identity.accountScope !== selector.identity.accountScope))) return [];
    return store.findPeopleByCorePersonId(corePersonId, identity).flatMap(sibling => sibling.id === person.id ? [] : [sibling.id]);
  }))].sort();
  return {
    status: "ok" as const,
    person,
    ...(linkedSiblingIds ? { linkedSiblingIds } : {}),
    company: person.companyId ? store.getCompany(person.companyId) : undefined,
    identities,
    dossier,
    revision,
    injectionEligible: contribution !== undefined,
    contribution,
  };
}

type UpdateInput = Static<typeof updateVariants>;
type ReplaceDossierInput = Extract<UpdateInput, { action: "replace_dossier" }>;

function nextPageOffset(offset: number, count: number, limit: number): number | null {
  return count === limit ? offset + count : null;
}

/** One page of `items` under `key`; `nextOffset` is null once a short page ends the listing. */
function paginatedResult<K extends string>(key: K, items: readonly unknown[], offset: number, limit: number) {
  return jsonResult({ status: "ok", [key]: items, nextOffset: nextPageOffset(offset, items.length, limit) });
}

function conflictResult(reason: string) {
  return jsonResult({ status: "conflict", saved: false, reason });
}

async function handleReplaceDossier(params: {
  store: PeopleStore;
  config: UnblockMemoryConfig;
  runtime: QmdMemoryRuntime;
  active: NonNullable<ReturnType<typeof getContext>>;
  input: ReplaceDossierInput;
  signal?: AbortSignal;
  agentDisplayName?: AgentDisplayName;
  credential?: DecisionCredentialSource;
}) {
  const { store, config, runtime, active, input, signal } = params;
  const person = store.getPerson(input.personId);
  if (!person || person.status !== "active") return jsonResult({ status: "not_found" });
  const revision = store.getDossierRevision(input.personId);
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
    return conflictResult(new DossierConflictError().message);
  }
  const proposed = store.validateDossier(input.dossier);
  if (signal?.aborted) {
    return jsonResult({
      status: "review_unavailable",
      needsReview: true,
      reason: "Cancelled; no dossier written",
    });
  }
  const review = input.manualVerification
    ? { status: "manual" as const, needsReview: false, note: input.manualVerification }
    : await reviewPersonDossier({
        config,
        runtime,
        active,
        person,
        dossier: proposed,
        agentName: params.agentDisplayName?.(active.cfg, active.agentId) || input.agentName,
        signal,
        ...(params.credential ? { credential: params.credential } : {}),
      });
  if (review.needsReview || signal?.aborted) {
    return jsonResult({
      status: review.status === "ok" && !signal?.aborted ? "needs_review" : "review_unavailable",
      needsReview: true,
      saved: false,
      review,
    });
  }
  const audit =
    review.status === "manual"
      ? `Manual verification: ${review.note}`
      : "Decision model review passed for every dossier assertion (person-interaction-v1)";
  try {
    const saved = store.replaceVerifiedDossier(
      input.personId,
      `${input.reason}\n${audit}`,
      proposed,
      audit,
      revision,
    );
    if (!saved) return jsonResult({ status: "not_found" });
    return jsonResult({
      status: "ok",
      saved: true,
      changeId: saved.changeId,
      verification: review.status === "manual" ? "manual" : "decision",
      dossier: saved.dossier,
      review,
    });
  } catch (error) {
    if (error instanceof DossierConflictError) return conflictResult(error.message);
    throw error;
  }
}

function createInspectTool(
  stores: PeopleStores,
  config: UnblockMemoryConfig["people"],
  ctx: OpenClawPluginToolContext,
  host: "openclaw" | "ooda",
) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_people_inspect",
    label: "Inspect People Memory",
    description:
      "List active people, inspect one person, read dossier change history, or list actionable people todos. injectionEligible is a record-level preview, not proof that global hooks or an already-served thread will inject.",
    parameters: inspectParameters,
    async execute(_toolCallId: string, raw: unknown) {
      const input = host === "ooda" ? pickOodaVariant(raw, inspectVariants) : raw;
      if (!Value.Check(inspectVariants, input)) throw new Error("Invalid memory_people_inspect arguments for the selected view");
      if (input.view === "person") {
        return jsonResult(personView(stores, active.agentId, input, config.whisperer.maxChars));
      }
      const store = stores.get(active.agentId);
      switch (input.view) {
        case "people": {
          const limit = input.limit ?? 50;
          const offset = input.offset ?? 0;
          const people = store.listActivePeople(limit, offset, input.includeInactive ?? false).map((person) => {
            const dossierReviewedAt = store.getDossierReviewedAt(person.id);
            return {
              person,
              identities: store.listIdentities(person.id),
              hasDossier: dossierReviewedAt !== undefined,
              dossierReviewedAt: dossierReviewedAt ?? null,
            };
          });
          return paginatedResult("people", people, offset, limit);
        }
        case "dossier_changes": {
          const limit = input.limit ?? 20;
          const offset = input.offset ?? 0;
          return paginatedResult("changes", store.listDossierChanges(input.personId, limit, offset), offset, limit);
        }
        case "dossier_change": {
          const change = store.getDossierChange(input.personId, input.changeId);
          return jsonResult(change ? { status: "ok", change } : { status: "not_found" });
        }
        case "todos": {
          const limit = input.limit ?? 20, offset = input.offset ?? 0;
          return paginatedResult("todos", store.listTodos(limit, offset), offset, limit);
        }
      }
    },
  };
}

function createUpdateTool(stores: PeopleStores, config: UnblockMemoryConfig, runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext,
  agentDisplayName: AgentDisplayName | undefined, host: "openclaw" | "ooda", credential?: DecisionCredentialSource) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_people_update",
    label: "Update People Memory",
    description:
      `Curate ongoing interaction feedback during nightly dreaming for the exact person. Replace a complete dossier: identity blurb <=${DEFAULTS.people.backgroundMaxWords} words; role/relationship, preferences and workingStyle sections. Cite original evidence for every claim; preserve verified existing claims and their scope. Agent-assessed lessons require reviewedAt and expiresAt. Automatic review checks every statement; use source-specific manualVerification only after checking original sources yourself. Delete contradicted/stale claims with a reason. Context refreshes on the next user turn.`,
    parameters: updateParameters,
    async execute(_toolCallId: string, raw: unknown, signal?: AbortSignal) {
      const args = record(raw);
      if (args?.action === "set_injection" && typeof args.enabled !== "boolean") {
        throw new Error("Invalid memory_people_update arguments: enabled must be a boolean");
      }
      const input = host === "ooda" ? pickOodaVariant(raw, updateVariants) : raw;
      if (!Value.Check(updateVariants, input)) throw new Error("Invalid memory_people_update arguments for the selected action");
      const store = stores.get(active.agentId);
      switch (input.action) {
        case "set_injection": {
          const person = store.setInjection(input.personId, input.enabled);
          return jsonResult(person ? { status: "ok", person } : { status: "not_found" });
        }
        case "replace_dossier":
          return handleReplaceDossier({ store, config, runtime, active, input, signal, agentDisplayName, credential });
        case "delete_dossier":
          try {
            return jsonResult(
              store.deleteDossier(input.personId, input.reason, input.expectedRevision)
                ? { status: "ok" }
                : { status: "not_found" },
            );
          } catch (error) {
            if (error instanceof DossierConflictError) return conflictResult(error.message);
            throw error;
          }
        case "set_company": {
          const company = store.setCompany(input.personId, {
            name: input.companyName,
            primaryDomain: input.primaryDomain,
          });
          const person = store.getPerson(input.personId);
          return jsonResult(
            company && person ? { status: "ok", company, person } : { status: "not_found" },
          );
        }
        case "resolve_todo": {
          const todo = store.resolveTodoByKey(input.deduplicationKey, input.note);
          return jsonResult(todo ? { status: "ok", todo } : { status: "not_found" });
        }
        case "restore_person": {
          const person = store.restorePerson(input.personId);
          return jsonResult(person ? { status: "ok", person } : { status: "not_found" });
        }
        case "soft_delete_person": {
          const person = store.softDeletePerson(input.personId);
          return jsonResult(person ? { status: "ok", person } : { status: "not_found" });
        }
      }
    },
  };
}

function createSyncTool(
  stores: PeopleStores,
  reader: () => SlackDirectoryReader | undefined,
  maxEntriesPerRun: number,
  ctx: OpenClawPluginToolContext,
) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_people_sync",
    label: "Sync Slack People",
    description:
      "Enrich this agent's people store from an authenticated Slack directory account (users:read). Use nextCursor to resume. Skips unavailable people; deactivation disables the linked person and injection.",
    parameters: syncParameters,
    async execute(_toolCallId: string, raw: unknown, signal?: AbortSignal) {
      const input = Value.Parse(syncParameters, raw);
      const limit = Math.min(input.limit ?? Infinity, maxEntriesPerRun || Infinity);
      try {
        const directory = reader();
        if (!directory) return jsonResult({ status: "unavailable", error: "Enable a Slack plugin that provides slack.directory with users:read access, then retry." });
        return jsonResult(
          await syncSlackDirectory({
            store: stores.get(active.agentId),
            reader: directory,
            accountId: input.accountId.trim(),
            limit: limit === Infinity ? 0 : limit,
            cursor: input.cursor,
            signal,
          }),
        );
      } catch (error) {
        return jsonResult({
          status: "unavailable",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/** `credential` is a host-bound decision credential (OODA) for automatic dossier review; OpenClaw resolves its own. */
export function registerPeopleTools(
  api: Pick<OpenClawPluginApi, "registerTool">,
  stores: PeopleStores,
  config: UnblockMemoryConfig,
  runtime: QmdMemoryRuntime,
  directoryReader?: SlackDirectoryReader | ((ctx: OpenClawPluginToolContext) => SlackDirectoryReader | undefined),
  agentDisplayName?: AgentDisplayName,
  host: "openclaw" | "ooda" = "openclaw",
  credential?: DecisionCredentialSource,
): void {
  api.registerTool((ctx) => createInspectTool(stores, config.people, ctx, host), {
    names: ["memory_people_inspect"],
  });
  api.registerTool((ctx) => createUpdateTool(stores, config, runtime, ctx, agentDisplayName, host, credential), {
    names: ["memory_people_update"],
  });
  api.registerTool(
    (ctx) =>
      createSyncTool(
        stores,
        () => typeof directoryReader === "function" ? directoryReader(ctx) : directoryReader,
        config.people.slackDirectory?.maxEntriesPerRun ?? DEFAULTS.people.slackMaxEntriesPerRun,
        ctx,
      ),
    {
      names: ["memory_people_sync"],
      optional: true,
    },
  );
}
