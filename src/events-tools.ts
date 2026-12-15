import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { Type, type Static, type TObject, type TProperties } from "typebox";
import { Value } from "typebox/value";
import type { UnblockMemoryConfig } from "./config.js";
import { listEventSessions, listOodaEventSessions, readSessionEvents, readOodaSessionEvents,
  searchEventTranscripts, searchOodaEventTranscripts, type EventAccess } from "./events-reader.js";
import { jsonResult } from "./tool-result.js";

const text = (description: string) => Type.String({ pattern: "\\S", description });
const count = (description: string) => Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description }));
const automation = { includeAutomation: Type.Optional(Type.Boolean({ description: "Include eligible automation sessions besides the caller's own. Default: false." })) };
const filters = {
  ...automation,
  channel: Type.Optional(text("Exact provider name, e.g. slack.")),
  chatType: Type.Optional(Type.Union([Type.Literal("channel"), Type.Literal("group"), Type.Literal("direct")],
    { description: "Filter accessible sessions by chat type." })),
  since: Type.Optional(text("Inclusive start: ISO timestamp with time zone or UTC date.")),
  until: Type.Optional(text("Inclusive end: ISO timestamp with time zone or UTC date through 23:59:59.999Z.")),
  limit: count("Results per page; 0 = unlimited."), offset: count("Number of matching results to skip."),
};

const sessions = {
  ...filters, nameContains: Type.Optional(text("Case-insensitive text in the redacted display name or session key.")),
};
const search = {
  ...filters, query: text("Search visible text: FTS5 terms, phrases, prefixes, or literal identifiers."),
  sessionId: Type.Optional(text("Restrict hits to this transcript session ID.")),
  role: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("assistant")], { description: "Message author role." })),
  sort: Type.Optional(Type.Union([Type.Literal("relevance"), Type.Literal("newest"), Type.Literal("oldest")],
    { description: "Order hits by relevance (default) or event timestamp." })),
  maxExcerptChars: count("Characters per excerpt; 0 = unlimited."),
};
const read = {
  ...automation, sessionId: text("Transcript session ID."),
  fromSeq: count("Inclusive 0-based durable event sequence to start at (default: 0)."),
  toSeq: count("Inclusive 0-based durable event sequence to end at."),
  fromPosition: count("Inclusive active branch position; resume after activeRange.toPosition."),
  toPosition: count("Inclusive active branch position; page backward before activeRange.fromPosition."),
  aroundMessageId: Type.Optional(text("Read around this active message ID instead of a range.")),
  radius: count("Host message positions on either side; radius: 0 reads only the anchor."),
  limit: count("Visible events to return in latest mode only; 0 = unlimited."),
  includeTools: Type.Optional(Type.Boolean({ description: "Include redacted tool calls and results. Default: false." })),
  maxChars: count("Total content characters; 0 = unlimited."),
  maxEvents: count("Events to scan, or visible events in latest mode without tools; 0 = unlimited."),
};

export function registerEventsTools(
  api: Pick<OpenClawPluginApi, "registerTool"> & Partial<Pick<OpenClawPluginApi, "logger">>,
  config: UnblockMemoryConfig["eventsTools"],
  access: (ctx: OpenClawPluginToolContext) => EventAccess | undefined, alwaysRegister = false) {
  if (!config.enabled && !alwaysRegister) return;
  const chatTypes = alwaysRegister ? {
    chatType: Type.Optional(Type.Union([Type.Literal("channel"), Type.Literal("group"), Type.Literal("direct"), Type.Literal("internal")])),
  } : { chatType: filters.chatType };
  const automationFilter = alwaysRegister ? {
    includeAutomation: Type.Optional(Type.Boolean({ description: "Include accessible cron, heartbeat, and subagent sessions. Default: true. The caller's own session is always eligible." })),
  } : automation;
  function register<Props extends TProperties>(
    name: string, label: string, description: string, props: Props,
    run: (context: EventAccess, input: Static<TObject<Props>>, signal?: AbortSignal) => unknown,
  ) {
    const parameters = Type.Object(props, { additionalProperties: false });
    api.registerTool(ctx => {
      if (!access(ctx)) return null;
      return {
        name, label, description, parameters,
        async execute(_id: string, input: unknown, signal?: AbortSignal) {
          const parsed = Value.Parse(parameters, input);
          signal?.throwIfAborted();
          if (!config.enabled) return jsonResult({ status: "disabled" });
          ctx.assertInvocationCurrent?.();
          const context = access(ctx);
          return jsonResult(context ? await run(context, parsed, signal) : { status: "unavailable", reason: "transcript_database_unavailable" });
        },
      };
    }, { names: [name], workspaceAccess: false });
  }
  register("memory_events_sessions", "List Transcript Sessions",
    "Find accessible conversation sessions by channel, name, or last activity (ISO 8601). Use the returned sessionId to search or read the thread. Local SQLite, zero LLM cost.",
    { ...sessions, ...chatTypes, ...automationFilter }, (context, params, signal) => {
      const page = { ...params, limit: params.limit ?? config.defaultSessionsLimit };
      return "transcriptSource" in context ? listOodaEventSessions({ ...page, ...context, signal }) : listEventSessions({ ...page, ...context });
    });
  register("memory_events_search", "Search Transcript Messages",
    "Find exact IDs, error strings, or quoted phrases in conversation history. FTS5 supports AND/OR/NOT and prefix*. Use sort oldest/newest for first/latest, then read around the hit. Local SQLite, zero LLM cost; use memory_search for semantic or workspace Markdown recall.",
    { ...search, ...chatTypes, ...automationFilter }, async (context, params, signal) => {
      const page = { ...params, limit: params.limit ?? config.defaultSearchLimit, maxExcerptChars: params.maxExcerptChars ?? config.defaultSnippetMaxChars };
      const result = "transcriptSource" in context
        ? await searchOodaEventTranscripts({ ...page, ...context, signal }, { matchBatchRows: config.matchBatchRows })
        : await searchEventTranscripts({ ...page, ...context, signal },
          { diagnostics: true, yieldEveryRows: config.yieldEveryRows, matchBatchRows: config.matchBatchRows });
      if (result.status !== "ok") return result;
      const diagnostics = "diagnostics" in result ? result.diagnostics : undefined;
      const payload = "diagnostics" in result ? (({ diagnostics: _, ...rest }) => rest)(result) : result;
      if (diagnostics) {
        api.logger?.debug?.("unblock-memory memory_events_search " + JSON.stringify({
          ...diagnostics, hits: payload.hits.length, skipped: payload.skipped,
        }));
      }
      if (!payload.skipped.cold) return payload;
      return { ...payload, note: `${payload.skipped.cold} cold session windows were not searched. Use memory_events_sessions to list them (isCold: true). Their messages are unavailable through memory_events_read while cold.` };
    });
  register("memory_events_read", "Read Transcript Context",
    "Read the active thread around a search hit (aroundMessageId + radius), by inclusive event sequence, or from the latest events. Tool calls and results are opt-in. Local SQLite, zero LLM cost."
      + (alwaysRegister ? " On rewritten branches, sequence and latest reads report the sequence range instead of active positions." : ""),
    { ...read, ...automationFilter }, (context, params, signal) => {
      const page = { ...params, limit: params.limit ?? config.defaultReadEvents,
        radius: params.aroundMessageId === undefined ? params.radius : params.radius ?? config.defaultReadRadius,
        maxChars: params.maxChars ?? config.defaultReadMaxChars, maxEvents: params.maxEvents ?? config.defaultReadMaxEvents };
      return "transcriptSource" in context ? readOodaSessionEvents({ ...page, ...context, signal }) : readSessionEvents({ ...page, ...context });
    });
}
