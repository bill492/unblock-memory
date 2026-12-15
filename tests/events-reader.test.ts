import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import zlib from "node:zlib";
import { listEventSessions, readSessionEvents, searchEventTranscripts } from "../src/events-reader.js";
import { createEventsDatabase, insertEventSession } from "./helpers/session-database.js";
import { tempDirSync } from "./helpers/temp-dir.js";

const baseTime = Date.parse("2026-10-13T00:00:00Z");
const iso = (offset: number) => new Date(baseTime + offset).toISOString();
const user = (content: string) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const message = (seq: number, id: string, text: string, role = "user", at = baseTime + seq) =>
  ({ seq, id, message: { role, content: text }, at });

function fixture(t: TestContext) {
  const databasePath = join(tempDirSync(t, "events-reader-"), "openclaw-agent.sqlite");
  const db = createEventsDatabase(databasePath);
  t.after(() => db.close());
  return { db, access: { databasePath, agentId: "main", allowedChatTypes: ["channel", "group"] as const } };
}

function ok<T extends { status: string }>(result: T): Extract<T, { status: "ok" }> {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result as Extract<T, { status: "ok" }>;
}

test("lists catalog metadata, effective chat types, inclusive activity dates, names, and stable pages", t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "a", display: "Café Ops", at: baseTime + 100, rows: [message(1, "intro", "intro")] });
  insertEventSession(db, { id: "b", type: null, key: "agent:main:imessage:group:go", at: baseTime + 200 });
  insertEventSession(db, { id: "c", type: "invalid", key: "agent:main:slack:channel:ops", at: baseTime + 200 });
  insertEventSession(db, { id: "d", type: "channel", key: "agent:main:slack:direct:dm-key-wins", at: baseTime });
  db.exec("UPDATE session_windows SET channel=NULL,transcript_updated_at=NULL,updated_at=" + baseTime + " WHERE session_id='d';"
    + "UPDATE conversations SET channel='imessage' WHERE conversation_id='conversation-d';"
    + "UPDATE session_windows SET channel='imessage' WHERE session_id='b';");
  const first = ok(listEventSessions({ ...access, limit: 2 }));
  assert.deepEqual(first.sessions.map(s => s.sessionId), ["c", "b"]);
  assert.equal(first.total, 3);
  assert.equal(first.hasMore, true);
  const rest = ok(listEventSessions({ ...access, limit: 0, offset: 2 }));
  assert.deepEqual(rest.sessions.map(s => s.sessionId), ["a"]);
  assert.equal(rest.hasMore, false);
  assert.equal(rest.total, 3);
  assert.deepEqual(rest.sessions[0], {
    sessionId: "a", sessionKey: "agent:main:slack:channel:a", displayName: "Café Ops", channel: "slack",
    chatType: "channel", startedAt: 2000, updatedAt: baseTime + 100, activeEventCount: 1, isCold: false,
  });
  assert.deepEqual(ok(listEventSessions({ ...access, nameContains: "CAFÉ" })).sessions.map(s => s.sessionId), ["a"]);
  assert.deepEqual(ok(listEventSessions({ ...access, nameContains: ":OPS" })).sessions.map(s => s.sessionId), ["c"]);
  assert.deepEqual(ok(listEventSessions({ ...access, channel: "imessage", chatType: "group",
    since: iso(200), until: iso(200) })).sessions.map(s => s.sessionId), ["b"]);
  assert.deepEqual(ok(listEventSessions({ ...access, channel: "imessage" })).sessions.map(s => s.sessionId), ["b"]);
  const owner = ok(listEventSessions({ ...access, callerSessionId: "d", channel: "imessage" }));
  assert.deepEqual(owner.sessions.map(s => [s.sessionId, s.chatType]), [["b", "group"], ["d", "direct"]]);
  assert.throws(() => listEventSessions({ ...access, since: "2026-02-30" }), /ISO 8601/);
  assert.throws(() => listEventSessions({ ...access, since: iso(2), until: iso(1) }), /since must not/);
});

test("the same ACL and automation gate protect list, search and read, without a DM existence oracle", async t => {
  const { db, access } = fixture(t);
  const cases = [
    { id: "shared" },
    { id: "dm", type: "direct" },
    { id: "fallback-dm", type: null, key: "agent:main:slack:group:direct:U2" },
    { id: "conversation-dm", kind: "direct" },
    { id: "foreign", key: "agent:other:slack:channel:foreign" },
    { id: "incognito", key: "agent:main:dashboard:incognito-private" },
    { id: "ambiguous", type: null, key: "agent:main:slack:group:channel:C1" },
    { id: "untyped", type: null, key: "agent:main:inbox" },
    { id: "cron", key: "agent:main:cron:J1" },
    { id: "heartbeat", key: "agent:main:heartbeat" },
    { id: "heartbeat-channel", key: "agent:main:slack:channel:heartbeat" },
    { id: "isolated", key: "agent:main:main:heartbeat" },
    { id: "acp", key: "agent:main:acp:worker" },
    { id: "bridge", key: "agent:main:acp-bridge:worker" },
    { id: "node", key: "agent:main:node:worker" },
    { id: "spawn", key: "agent:main:custom-worker" },
    { id: "global", key: "global" },
    { id: "subagent", key: "agent:main:subagent:N1" },
    { id: "webhook", hook: "webhook" },
    { id: "hook-key", key: "agent:main:hooks:webhook" },
  ];
  for (const entry of cases) insertEventSession(db, { ...entry, rows: [message(1, "match", "reconciliation password=private-credential")] });
  db.exec(`UPDATE session_nodes SET entry_json='{"heartbeatIsolatedBaseSessionKey":"agent:main:main"}' WHERE session_key='agent:main:main:heartbeat';
    UPDATE session_nodes SET created_via='spawn' WHERE session_key='agent:main:custom-worker'`);
  for (const view of [
    { opts: access, visible: ["shared", "heartbeat-channel"] },
    { opts: { ...access, includeAutomation: true }, visible: ["shared", "heartbeat-channel", "cron", "heartbeat", "isolated",
      "acp", "bridge", "node", "spawn", "subagent", "webhook", "hook-key"] },
    { opts: { ...access, callerSessionId: "dm" }, visible: ["shared", "heartbeat-channel", "dm"] },
    { opts: { ...access, callerSessionId: "ambiguous" }, visible: ["shared", "heartbeat-channel", "ambiguous"] },
    { opts: { ...access, allowedChatTypes: ["direct"] as const }, visible: ["dm", "fallback-dm", "conversation-dm"] },
    { opts: { ...access, allowedChatTypes: [], callerSessionId: "untyped" }, visible: ["untyped"] },
    { opts: { ...access, callerSessionId: "foreign", callerSessionKey: "agent:other:slack:channel:foreign" },
      visible: ["shared", "heartbeat-channel"] },
    { opts: { ...access, callerSessionId: "incognito" }, visible: ["incognito", "shared", "heartbeat-channel"] },
    { opts: { ...access, callerSessionId: "cron", allowedChatTypes: [] }, visible: ["cron"] },
    { opts: { ...access, callerSessionId: "subagent", allowedChatTypes: [] }, visible: ["subagent"] },
    { opts: { ...access, callerSessionId: "global", callerSessionKey: "global", allowedChatTypes: [] }, visible: ["global"] },
    { opts: { ...access, databaseAgentId: "main", agentId: "other", callerSessionId: "global", callerSessionKey: "global" },
      visible: ["foreign"] },
  ]) {
    const sessions = ok(listEventSessions(view.opts));
    const found = ok(await searchEventTranscripts({ ...view.opts, query: "reconciliation" }));
    assert.deepEqual(sessions.sessions.map(s => s.sessionId).sort(), view.visible.sort());
    assert.deepEqual(found.hits.map(s => s.sessionId).sort(), view.visible);
    assert.equal(sessions.total, view.visible.length);
    assert.equal(found.totalMatched, view.visible.length);
    for (const { id } of [...cases, { id: "nonexistent" }]) {
      const result = readSessionEvents({ ...view.opts, sessionId: id, aroundMessageId: "match" });
      if (view.visible.includes(id)) {
        assert.equal(ok(result).events[0]?.text, "reconciliation password=[redacted]");
      } else {
        assert.deepEqual(result, { status: "not_found" });
      }
    }
  }
  assert.deepEqual(ok(await searchEventTranscripts({ ...access, sessionId: "dm", query: "reconciliation" })).hits, []);
  assert.deepEqual(ok(await searchEventTranscripts({ ...access, chatType: "direct", query: "reconciliation" })).hits, []);
  insertEventSession(db, { id: "cron-agent", key: "agent:cron:slack:channel:ops:heartbeat:42" });
  db.exec("ALTER TABLE session_windows DROP COLUMN hook_external_content_source");
  assert.deepEqual(readSessionEvents({ ...access, sessionId: "hook-key" }), { status: "not_found" });
  assert.equal(ok(listEventSessions({ ...access, databaseAgentId: "main", agentId: "cron" })).total, 1);
});

test("own DM generations match a stable key or conversation ID, never blanks or another agent", async t => {
  const { db, access } = fixture(t);
  const key = "agent:main:slack:direct:U1";
  for (const [id, sessionKey] of [
    ["current", key], ["same-key", key], ["renamed", "agent:main:direct:U1"],
    ["someone-else", "agent:main:direct:U2"], ["different-agent", "agent:main2:direct:U1"],
  ] as const) insertEventSession(db, { id, key: sessionKey, type: "direct", rows: [message(0, id, "receipt")] });
  db.exec("UPDATE session_windows SET primary_conversation_id='conversation-current' WHERE session_id IN ('renamed','different-agent')");
  const own = { ...access, callerSessionId: "current", callerSessionKey: key };
  assert.deepEqual(ok(listEventSessions(own)).sessions.map(s => s.sessionId).sort(), ["current", "renamed", "same-key"]);
  assert.deepEqual(ok(await searchEventTranscripts({ ...own, query: "receipt" })).hits.map(s => s.sessionId).sort(),
    ["current", "renamed", "same-key"]);
  assert.equal(ok(readSessionEvents({ ...own, sessionId: "renamed", toSeq: 0 })).events[0]?.seq, 0);
  assert.deepEqual(readSessionEvents({ ...own, sessionId: "different-agent" }), { status: "not_found" });
  db.exec("UPDATE session_windows SET primary_conversation_id=' ' WHERE session_id IN ('current','someone-else')");
  assert.equal(ok(listEventSessions({ ...own, callerSessionKey: " " })).total, 2);
  assert.equal(ok(listEventSessions({ ...access, callerSessionKey: key })).total, 2);
});

test("FTS phrases, Boolean operators, prefixes, literal punctuation, filters, ordering and paging", async t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "ops", rows: [
    message(1, "first", "deploy alpha ORD-1234 prc_v2 foo/bar.ts user@domain foo__bar _foo foo_ ++ 🚀", "user", baseTime + 10),
    message(2, "strong", "deploy alpha deploy alpha", "assistant", baseTime + 20),
    message(3, "latest", "deploy alpha quarantined", "user", baseTime + 30),
    message(4, "decoy", "FORD-123 ORD 1234 prc unrelated v2 foo bar ts user domain +", "user", baseTime + 40),
  ] });
  insertEventSession(db, { id: "elsewhere", type: "group", rows: [message(1, "other", "deploy beta")] });
  const ids = async (params: Omit<Parameters<typeof searchEventTranscripts>[0], keyof typeof access>) =>
    ok(await searchEventTranscripts({ ...access, ...params })).hits.map(hit => hit.messageId);
  const scan = ok(await searchEventTranscripts({ ...access, query: '"deploy alpha" NOT quarantined' }, { diagnostics: true }));
  assert.deepEqual(scan.hits.map(h => h.messageId), ["strong", "first"]);
  assert.deepEqual([scan.diagnostics?.planKind, scan.diagnostics?.authorizedRawCount, scan.diagnostics?.visibleCount],
    ["active_scan", 5, 2]);
  assert.ok(scan.diagnostics!.decodeVerifyMs > 0);
  assert.deepEqual(await ids({ query: '"deploy alpha" AND quaran*' }), ["latest"]);
  assert.deepEqual(await ids({ query: 'quaran* OR "deploy beta"', sort: "oldest" }), ["other", "latest"]);
  for (const query of ["ORD-1234", "ORD-12*", "prc_v2", "foo/bar.ts", "user@domain", "foo__bar", "_foo", "foo_", "++", "🚀", '"🚀"']) {
    const result = ok(await searchEventTranscripts({ ...access, query }));
    assert.equal(result.queryMode, "literal_fallback", query);
    assert.deepEqual(result.hits.map(hit => hit.messageId), ["first"], query);
  }
  for (const query of ["NEAR(foo bar, nope)", '"unterminated', "AND)", '"deploy" NOT']) {
    assert.deepEqual(await ids({ query }), [], query);
  }
  assert.deepEqual(await ids({ query: '"deploy alpha"', sessionId: "ops", sort: "newest" }), ["latest", "strong", "first"]);
  assert.deepEqual(await ids({ query: '"deploy alpha"', sessionId: "ops", sort: "oldest" }), ["first", "strong", "latest"]);
  assert.deepEqual(await ids({ query: "deploy", role: "assistant", channel: "slack", chatType: "channel",
    since: iso(20), until: iso(20) }), ["strong"]);
  assert.deepEqual(await ids({ query: "deploy", role: "assistant", channel: "imessage" }), []);
  const page = ok(await searchEventTranscripts({ ...access, query: "deploy", sort: "newest", limit: 1, offset: 1 }));
  assert.deepEqual(page.hits.map(hit => hit.messageId), ["strong"]);
  assert.equal(page.queryMode, "fts5");
  assert.equal(page.totalMatched, 4);
  assert.equal(page.hasMore, true);
  const tail = ok(await searchEventTranscripts({ ...access, query: "deploy", sort: "newest", limit: 0, offset: 1 }));
  assert.equal(tail.hits.length, 3);
  assert.equal(tail.hasMore, false);
});

test("skip counts classify distinct accessible windows independently of message filters", async t => {
  const { db, access } = fixture(t);
  for (const id of ["visible", "cold", "dirty", "lag", "events-only", "active-only", "pending", "hidden", "hidden-cold", "other-channel"]) {
    insertEventSession(db, { id, dirty: ["dirty", "cold", "other-channel"].includes(id),
      rows: [message(1, id, "needle")] });
  }
  insertEventSession(db, { id: "empty" });
  db.exec(`INSERT INTO session_transcript_cold_archives VALUES ('cold','gen',1),('hidden-cold','gen',1);
    UPDATE session_transcript_index_state SET indexed_seq=2 WHERE session_id='lag';
    DELETE FROM session_transcript_index_state WHERE session_id IN ('empty','events-only','active-only');
    DELETE FROM session_transcript_active_events WHERE session_id='events-only';
    DELETE FROM transcript_events WHERE session_id='active-only';
    UPDATE session_transcript_active_events SET context_eligible=NULL WHERE session_id IN ('pending','dirty','cold');
    UPDATE session_windows SET channel='imessage' WHERE session_id='other-channel';`);
  const view = { ...access, query: "needle", channel: "slack",
    sessionVisible: ({ key }: { key: string }) => !key.includes(":hidden") };
  for (const filters of [{}, { role: "assistant" as const }, { since: iso(2) }]) {
    const result = ok(await searchEventTranscripts({ ...view, ...filters }, { diagnostics: true }));
    assert.deepEqual(result.skipped, { cold: 1, stale: 5 });
    assert.deepEqual(result.hits.map(h => h.messageId), filters.role || filters.since ? [] : ["visible"]);
    assert.equal(result.diagnostics?.authorizedRawCount, filters.role ? 0 : 1);
    assert.equal(result.diagnostics?.visibleCount, result.totalMatched);
  }
  assert.deepEqual(ok(await searchEventTranscripts({ ...view, sessionId: "empty" })).skipped, { cold: 0, stale: 0 });
});

test("a Pearl-sized FTS miss only checks host visibility for exceptional sessions", async t => {
  const { db, access } = fixture(t);
  db.exec("BEGIN");
  for (let i = 0; i < 7770; i++) {
    insertEventSession(db, { id: String(i), dirty: i === 1, rows: [message(1, "m", "ordinary")] });
  }
  db.exec("INSERT INTO session_transcript_cold_archives VALUES ('0','gen',1); COMMIT");
  const checked = new Set<string>();
  const result = ok(await searchEventTranscripts({ ...access, query: "absent",
    sessionVisible: ({ key }) => { checked.add(key); return true; } }, { diagnostics: true }));
  assert.deepEqual(result.skipped, { cold: 1, stale: 1 });
  assert.deepEqual(result.hits, []);
  assert.equal(checked.size, 2, "a miss must not authorize the 7,768 ready windows");
  const d = result.diagnostics!;
  assert.deepEqual([d.planKind, d.authorizedRawCount, d.visibleCount, d.decodeVerifyMs], ["fts_prefilter", 0, 0, 0]);
  assert.ok(d.matchMs > 0);
  assert.ok(d.skipCountMs > 0 && d.skipCountMs < 2_000, `skip count took ${d.skipCountMs} ms`);
  t.diagnostic(`7,770 windows: skip=${d.skipCountMs.toFixed(2)} ms, match=${d.matchMs.toFixed(2)} ms`);
});

test("positive FTS and punctuated literals decode only FTS matches; v38 fallback scans skip tool blobs", async t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "match", rows: [{ ...message(0, "one", "relevant ORD-12 café"), compressed: true }] });
  insertEventSession(db, { id: "unrelated", rows: [
    { ...message(0, "other", "unrelated"), compressed: true },
    { ...message(1, "tool", "relevant ORD-12", "toolResult"), compressed: true, fts: "relevant" },
  ] });
  db.exec("UPDATE transcript_events SET event_zstd=X'FF' WHERE session_id='unrelated'");
  const decode = t.mock.method(zlib, "zstdDecompressSync");
  syncBuiltinESMExports();
  try {
    assert.deepEqual(ok(await searchEventTranscripts({ ...access, query: "absent" })).hits, []);
    assert.equal(decode.mock.callCount(), 0);
    assert.deepEqual(ok(await searchEventTranscripts({ ...access, query: "relevant" })).hits.map(h => h.messageId), ["one"]);
    assert.equal(decode.mock.callCount(), 1);
    decode.mock.resetCalls();
    assert.deepEqual(ok(await searchEventTranscripts({ ...access, query: "cafe" })).hits.map(h => h.messageId), ["one"]);
    assert.equal(decode.mock.callCount(), 1, "ASCII fast path still folds diacritics on non-ASCII messages");
    decode.mock.resetCalls();
    assert.deepEqual(ok(await searchEventTranscripts({ ...access, sessionId: "unrelated", query: "ORD-12" })).hits, []);
    assert.equal(decode.mock.callCount(), 0, "punctuated literals prefilter through FTS before decoding");
    assert.deepEqual(ok(await searchEventTranscripts({ ...access, sessionId: "unrelated", query: "++" })).hits, []);
    assert.equal(decode.mock.callCount(), 1, "only the corrupt user message is considered during a tokenless fallback scan");
  } finally {
    decode.mock.restore();
    syncBuiltinESMExports();
  }
});

test("hidden DMs do not change relevance, and clipping never exposes a secret fragment", async t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "ops", display: "Bearer display-secret", key: "agent:main:slack:channel:token=metadata-secret", rows: [
    message(1, "first", "deploy api_key=example-private " + "context ".repeat(120)),
    message(2, "second", "deploy deploy"),
  ] });
  const query = { ...access, query: "deploy", maxExcerptChars: 18 };
  const before = ok(await searchEventTranscripts(query));
  assert.equal(before.hits[1]?.snippet, "deploy api_key=[re");
  assert.equal(before.hits[1]?.displayName, "[redacted]");
  for (const nameContains of ["display-secret", "metadata-secret"]) {
    assert.equal(ok(listEventSessions({ ...access, nameContains })).total, 0);
  }
  assert.ok(ok(await searchEventTranscripts({ ...query, maxExcerptChars: 0 })).hits[1]!.snippet.endsWith("context "));
  insertEventSession(db, { id: "secret", type: "direct", rows: [message(1, "private", "deploy ".repeat(5000))] });
  assert.deepEqual(await searchEventTranscripts(query), before);
});

test("long message snippets center around the first unredacted match without leaking secret offsets", async t => {
  const { db, access } = fixture(t);
  const lead = "intro " + "Bearer super-long-token-value-1234567890 " + "padding ".repeat(180);
  const tail = " trailing ".repeat(80);
  insertEventSession(db, { id: "long-msg", rows: [
    message(1, "fts-deep", lead + "🚀 quarantined milestone" + tail),
    message(2, "lit-deep", lead + "migrated to prc_v2 schema" + tail),
    message(3, "redacted-only", "start-prefix " + "padding ".repeat(180) + "password=hiddenneedlevalue" + tail),
  ] });
  const ftsHit = ok(await searchEventTranscripts({ ...access, query: "quaran*", maxExcerptChars: 80 })).hits[0]!;
  assert.equal(ftsHit.messageId, "fts-deep");
  assert.ok(ftsHit.snippet.includes("quarantined milestone"), ftsHit.snippet);
  assert.ok(ftsHit.snippet.length <= 80);
  assert.ok(!ftsHit.snippet.includes("super-long-token"));

  const litHit = ok(await searchEventTranscripts({ ...access, query: "PRC_V2", maxExcerptChars: 60 })).hits[0]!;
  assert.equal(litHit.messageId, "lit-deep");
  assert.ok(litHit.snippet.includes("prc_v2"), litHit.snippet);
  assert.ok(litHit.snippet.length <= 60);

  for (const query of ["hiddenneedlevalue", '"password h"*', "password AND hidden*", '"password=hiddenneedlevalue"']) {
    const redactedHit = ok(await searchEventTranscripts({ ...access, query, limit: 1, maxExcerptChars: 40 }));
    assert.deepEqual([redactedHit.hits, redactedHit.totalMatched, redactedHit.hasMore], [[], 0, false], query);
  }
});

test("older databases without FTS return unavailable without disabling reads or writing to disk", async t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "thread", rows: [message(1, "a", "hello")] });
  db.exec("DROP TABLE session_transcript_fts; DROP TABLE transcript_event_identities");
  const before = readFileSync(access.databasePath);
  assert.deepEqual(await searchEventTranscripts({ ...access, query: "hello" }),
    { status: "unavailable", reason: "session_transcript_fts_unavailable" });
  assert.equal(ok(readSessionEvents({ ...access, sessionId: "thread", aroundMessageId: "a" })).events[0]?.text, "hello");
  assert.deepEqual(readFileSync(access.databasePath), before);
  assert.equal(existsSync(access.databasePath + "-journal"), false);
  assert.equal(existsSync(access.databasePath + "-wal"), false);
  const missing = access.databasePath + ".missing";
  assert.equal(listEventSessions({ ...access, databasePath: missing }).status, "unavailable");
  assert.equal(existsSync(missing), false);
  assert.equal(listEventSessions({ ...access, agentId: "another" }).status, "unavailable");
  db.exec("PRAGMA user_version=16");
  assert.deepEqual(listEventSessions(access), { status: "unavailable", reason: "schema_unsupported" });
});

test("reads the active branch in host order by durable sequence or compressed message ID", async t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "thread", rows: [
    { seq: 1, id: "start", message: user("question") },
    { seq: 2, id: "inactive", inactive: true, message: assistant("old branch") },
    { seq: 7, id: "tool", message: assistant([{ type: "toolCall", name: "lookup", arguments: {
      id: "ORD-1234", token: "bare-secret", headers: { Authorization: "Basic secret-value" }, "ghp_abcd12345": 1,
    } }]) },
    { seq: 8, id: "result", message: { role: "toolResult", toolName: "lookup", content: [{ type: "text", text: "Bearer private-result found" }] } },
    { seq: 6, id: "answer", compressed: true, message: {
      ...assistant([{ type: "text", text: "hidden raw answer" }, { type: "thinking", thinking: "private reasoning" }]),
      openclawDisplayContent: [{ type: "text", text: "visible answer" }],
    } },
    { seq: 9, id: "end", message: user("ack") },
  ] });
  const read = { ...access, sessionId: "thread" };
  const plain = ok(readSessionEvents({ ...read, fromSeq: 6, toSeq: 8 }));
  assert.deepEqual(plain.events.map(e => [e.seq, e.text]), [[6, "visible answer"]]);
  assert.deepEqual(plain.range, { fromSeq: 6, toSeq: 8 });
  assert.equal(plain.totalActiveEvents, 5);
  assert.deepEqual(plain.activeRange, { fromPosition: 1, toPosition: 3 });
  const hit = ok(await searchEventTranscripts({ ...access, query: "answer" })).hits[0]!;
  assert.ok(hit.messageId);
  const anchored = ok(readSessionEvents({ ...read, aroundMessageId: hit.messageId, radius: 1, includeTools: true }));
  assert.deepEqual(anchored.events.map(e => [e.seq, e.text]), [[8, "[redacted] found"], [6, "visible answer"], [9, "ack"]]);
  const tools = ok(readSessionEvents({ ...read, fromSeq: 6, toSeq: 8, includeTools: true, maxChars: 0 }));
  assert.deepEqual(tools.events[0]?.toolCalls, [{ toolName: "lookup",
    args: '{"id":"ORD-1234","token":"[redacted]","headers":{"Authorization":"[redacted]"},"[redacted]":1}' }]);
  assert.deepEqual(tools.events.map(e => e.seq), [7, 8, 6]);
  assert.deepEqual(ok(readSessionEvents({ ...read, fromPosition: tools.activeRange.toPosition! + 1 })).events.map(e => e.seq), [9]);
  assert.equal(tools.truncated, false);
  assert.deepEqual(readSessionEvents({ ...read, aroundMessageId: "inactive" }), { status: "anchor_not_found" });
  assert.deepEqual(ok(readSessionEvents({ ...read, aroundMessageId: "answer", radius: 0, maxEvents: 1 })).events.map(e => e.seq), [6]);
  const clipped = ok(readSessionEvents({ ...read, fromSeq: 6, toSeq: 6, maxChars: 7 }));
  assert.equal(clipped.events[0]?.text, "visible");
  assert.equal(clipped.events[0]?.truncated, true);
  assert.equal(clipped.truncated, true);
});

test("latest, unlimited and capped reads skip out-of-window blobs; cold, stale and corrupt are distinguishable", t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "long", rows: Array.from({ length: 60 }, (_, i) => ({
    seq: i + 1, id: "m" + (i + 1), compressed: i === 0, message: user("message " + (i + 1)),
  })) });
  const read = { ...access, sessionId: "long" };
  const latest = ok(readSessionEvents(read));
  assert.deepEqual(latest.range, { fromSeq: 41, toSeq: 60 });
  assert.equal(latest.events.length, 20);
  assert.equal(latest.truncated, false);
  assert.equal(ok(readSessionEvents({ ...read, limit: 0, maxEvents: 0 })).events.length, 60);
  assert.equal(ok(readSessionEvents({ ...read, limit: 0 })).events.length, 50);
  assert.deepEqual(ok(readSessionEvents({ ...read, maxEvents: 2 })).range, { fromSeq: 59, toSeq: 60 });
  assert.deepEqual(ok(readSessionEvents({ ...read, toPosition: 8, maxEvents: 3 })).events.map(e => e.activePosition), [6, 7, 8]);
  const capped = ok(readSessionEvents({ ...read, fromSeq: 20, toSeq: 30, maxEvents: 2 }));
  assert.deepEqual(capped.range, { fromSeq: 20, toSeq: 21 });
  assert.equal(capped.truncated, true);
  db.exec("UPDATE transcript_events SET event_zstd=X'FF' WHERE session_id='long' AND seq=1");
  assert.equal(ok(readSessionEvents(read)).events.length, 20);
  assert.equal(ok(readSessionEvents({ ...read, aroundMessageId: "m45" })).events.length, 13);
  assert.equal(ok(readSessionEvents({ ...read, fromSeq: 45, toSeq: 45 })).events[0]?.text, "message 45");
  assert.deepEqual(readSessionEvents({ ...read, fromSeq: 1, toSeq: 1 }), { status: "unreadable" });
  db.exec("UPDATE session_transcript_index_state SET indexed_seq=59 WHERE session_id='long'");
  assert.deepEqual(readSessionEvents({ ...read, aroundMessageId: "missing" }), { status: "stale" });
  db.exec("INSERT INTO session_transcript_cold_archives VALUES ('long','archive',60)");
  assert.deepEqual(readSessionEvents(read), { status: "cold" });
  assert.equal(ok(listEventSessions(access)).sessions[0]?.isCold, true);
});

test("search and read share whitespace-preserving visible text across active projections", async t => {
  const { db, access } = fixture(t);
  const visible = "  release note \n  line two  \n\tline three ";
  insertEventSession(db, { id: "active", rows: [
    { seq: 0, id: "plain", message: user(visible) },
    { seq: 1, id: "display", compressed: true, message: {
      ...assistant("draft-only " + "release ".repeat(100) + "\u0001\u001f\u001f\u0002"),
      openclawDisplayContent: [
        { type: "text", text: "  release note " }, { type: "input_text", text: "  line two  " },
        { type: "output_text", text: "\tline three " }, { type: "thinking", thinking: "hidden" },
      ],
    } },
    { seq: 2, id: "analysis", message: { ...assistant("release analysis-only"), channel: "analysis" } },
    { seq: 3, id: "control", message: user(visible.replace("note", "\u0001\u001fnote\u001f\u0002")) },
    { seq: 4, id: "display-string", at: baseTime + 4, message: { ...assistant("public draft"), openclawDisplayContent: "   public result  " } },
    { seq: 5, id: "message-text", at: baseTime + 5, message: { role: "assistant", text: "\tpublic fallback\n " } },
    { seq: 6, id: "cleared", message: { ...assistant("release cleared-only"), openclawDisplayContent: [] } },
    { seq: 7, id: "rewound", inactive: true, message: user("release rewound-only"), fts: "release rewound-only" },
  ] });
  for (const id of ["dirty", "cold", "lagging", "pending-context"]) {
    insertEventSession(db, { id, dirty: id === "dirty", rows: [message(0, id, "release")] });
  }
  db.exec("INSERT INTO session_transcript_cold_archives VALUES ('cold','gen',0);"
    + "UPDATE session_transcript_index_state SET indexed_seq=-1 WHERE session_id='lagging';"
    + "UPDATE session_transcript_active_events SET context_eligible=NULL WHERE session_id='pending-context';");
  for (const schema of ["mapped", "legacy"]) {
    if (schema === "legacy") db.exec("DROP TABLE session_transcript_fts_rows");
    const results = ok(await searchEventTranscripts({ ...access, query: "release", limit: 0, maxExcerptChars: 0 }));
    assert.deepEqual(results.hits.map(h => h.messageId).sort(), ["control", "display", "plain"]);
    assert.equal(results.totalMatched, 3);
    assert.deepEqual(results.skipped, { cold: 1, stale: 3 });
    assert.deepEqual(new Set(results.hits.map(h => h.score)).size, 1);
    assert.ok(results.hits.every(h => h.snippet === visible));
    for (const query of ["draft-only", "analysis-only", "cleared-only", "rewound-only"]) {
      assert.equal(ok(await searchEventTranscripts({ ...access, query })).totalMatched, 0);
    }
    assert.equal(ok(await searchEventTranscripts({ ...access, query: "release NOT draft" })).totalMatched, 3);
    assert.deepEqual(ok(await searchEventTranscripts({ ...access, query: "public", sort: "oldest", maxExcerptChars: 0 }))
      .hits.map(h => h.snippet), ["   public result  ", "\tpublic fallback\n "]);
  }
  assert.deepEqual(ok(readSessionEvents({ ...access, sessionId: "active", fromSeq: 0 })).events.map(e => e.text),
    [visible, visible, visible, "   public result  ", "\tpublic fallback\n "]);
});

test("restored timestamp strings and UTC date-only ends filter and order by the same time read returns", async t => {
  const { db, access } = fixture(t);
  const noon = 12 * 60 * 60 * 1000;
  const eod = 86_399_999;
  insertEventSession(db, { id: "dates", at: baseTime + eod, rows: [
    { ...message(0, "end", "receipt ORD-12", "user", baseTime + eod), timestamp: null, ftsTimestamp: String(baseTime + eod + 1) },
    { ...message(1, "start", "receipt ORD-12", "user", baseTime), timestamp: null },
    { ...message(2, "noon", "receipt", "user", baseTime + 5), timestamp: iso(noon), ftsTimestamp: String(baseTime + noon) },
    { seq: 3, id: "tomorrow", timestamp: null, at: baseTime + 6, message: { ...user("receipt"), timestamp: iso(eod + 1) } },
  ] });
  const query = { ...access, query: "receipt", since: "2026-10-13", until: "2026-10-13" };
  const hits = async (sort: "oldest" | "newest", until?: string) =>
    ok(await searchEventTranscripts({ ...query, sort, until: until ?? query.until })).hits.map(h => [h.messageId, h.timestamp]);
  assert.deepEqual(await hits("oldest"), [["start", baseTime], ["noon", baseTime + noon], ["end", baseTime + eod]]);
  assert.deepEqual(await hits("newest", iso(noon)), [["noon", baseTime + noon], ["start", baseTime]]);
  assert.deepEqual(ok(await searchEventTranscripts({ ...query, query: "ORD-12", sort: "oldest" })).hits.map(h => [h.messageId, h.timestamp]),
    [["start", baseTime], ["end", baseTime + eod]]);
  assert.equal(ok(listEventSessions({ ...access, until: "2026-10-13" })).total, 1);
  assert.equal(ok(listEventSessions({ ...access, until: iso(noon) })).total, 0);
  const read = ok(readSessionEvents({ ...access, sessionId: "dates", fromSeq: 0 }));
  assert.deepEqual(read.events.map(e => e.timestamp), [baseTime + eod, baseTime, baseTime + noon, baseTime + eod + 1]);
});

test("radius budgets the anchor before its neighbors, even when legacy identities are missing", t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "history", rows: [
    { ...message(0, "preceding", "oversized ".repeat(100)), legacyIdentity: true },
    { ...message(7, "anchor", "anchor"), compressed: true, legacyIdentity: true },
    { ...message(6, "following", "following"), compressed: true, legacyIdentity: true, legacyNavigation: true },
    message(8, "end", "end"),
  ] });
  const read = { ...access, sessionId: "history" };
  const near = ok(readSessionEvents({ ...read, aroundMessageId: "anchor", radius: 2, maxChars: 10 }));
  assert.deepEqual(near.events.map(e => [e.seq, e.text]), [[0, "over"], [7, "anchor"]]);
  assert.equal(near.truncated, true);
  assert.deepEqual(near.activeRange, { fromPosition: 0, toPosition: 1 });
  assert.deepEqual(ok(readSessionEvents({ ...read, fromPosition: 2 })).events.map(e => e.seq), [6, 8]);
  for (const [id, seq] of [["preceding", 0], ["anchor", 7], ["following", 6]] as const) {
    assert.deepEqual(ok(readSessionEvents({ ...read, aroundMessageId: id, radius: 0 })).events.map(e => e.seq), [seq]);
  }
  insertEventSession(db, { id: "empty" });
  const empty = ok(readSessionEvents({ ...access, sessionId: "empty" }));
  assert.deepEqual([empty.events, empty.truncated, empty.totalActiveEvents], [[], false, 0]);
});

test("latest counts visible payloads past a trailing tool burst", t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "busy", rows: [
    message(0, "start", "first"),
    ...Array.from({ length: 60 }, (_, i) => ({
      seq: i + 1, id: "trail" + i, compressed: i % 2 === 1,
      message: i % 2 === 0 ? assistant([{ type: "toolCall", name: "fetch" }]) : { role: "toolResult", content: "result" },
    })),
  ] });
  const read = { ...access, sessionId: "busy" };
  assert.deepEqual(ok(readSessionEvents(read)).events.map(e => e.messageId), ["start"]);
  assert.deepEqual(ok(readSessionEvents({ ...read, limit: 0, maxEvents: 1 })).events.map(e => e.messageId), ["start"]);
  db.exec("UPDATE transcript_events SET event_zstd=X'FF' WHERE message_role='toolResult'");
  assert.deepEqual(ok(readSessionEvents(read)).events.map(e => e.messageId), ["start"]);
});

test("inline, JSON and structured HTTP headers are redacted before read budgets and search scoring", async t => {
  const { db, access } = fixture(t);
  const headers = "Authorization: Digest digest-secret\r\nCookie: a=cookie-secret; b=also-secret\n"
    + "Set-Cookie: c=cooking-secret\nProxy-Authorization: Basic proxy-secret extra-secret";
  const inline = '> Authorization: Digest marker-secret\n< Set-Cookie: sid=inbound-secret\ncurl -H "Cookie: sid=curl-secret"\n- Cookie: sid=bullet-secret';
  const structured = {
    headers: [{ name: "X-Csrf-Token", value: "object-secret" }, ["X-Auth-Token", "pair-secret"]],
    request: { "Set-Cookie": "map-secret", "X-ApI-Key": "api-secret", "API-KEY": "bare-api-secret",
      "x-access-token": "access-secret", "x-xsrf-token": "xsrf-secret", "x-service-key": "service-secret",
      "X-New-Token": "new-token-secret", "x-provider-secret": "opaque-provider-value", "x-ops.v2-key": "dotted-secret" },
  };
  insertEventSession(db, { id: "busy", rows: [
    message(0, "start", "first"), message(1, "end", "last\n" + headers),
    { seq: 2, id: "call", message: assistant([{ type: "toolCall", name: "fetch", arguments: structured }]) },
    message(3, "result", JSON.stringify(structured), "toolResult"),
    message(4, "inline", inline),
    message(5, "serialized", JSON.stringify(structured)),
    message(6, "embedded", 'request {"Authorization":"Digest json-secret","x-custom-key":"quoted-secret"}'),
    message(7, "duplicate", '{"Cookie":"duplicate-secret","Cookie":"[redacted]"}'),
  ] });
  const read = { ...access, sessionId: "busy" };
  const withTools = ok(readSessionEvents({ ...read, fromSeq: 0, includeTools: true }));
  assert.equal(withTools.events[1]?.text, "last\nAuthorization: [redacted]\r\nCookie: [redacted]\n"
    + "Set-Cookie: [redacted]\nProxy-Authorization: [redacted]");
  const redacted = { headers: [{ name: "X-Csrf-Token", value: "[redacted]" }, ["X-Auth-Token", "[redacted]"]],
    request: Object.fromEntries(Object.keys(structured.request).map(name => [name, "[redacted]"])) };
  assert.deepEqual(JSON.parse(withTools.events[2]!.toolCalls![0]!.args!), redacted);
  assert.deepEqual(JSON.parse(withTools.events[3]!.text!), redacted);
  assert.deepEqual(JSON.parse(withTools.events[5]!.text!), redacted);
  for (const secret of ["object-secret", "pair-secret", ...Object.values(structured.request),
    "digest-secret", "cookie-secret", "marker-secret", "inbound-secret", "curl-secret", "bullet-secret", "json-secret", "quoted-secret",
    "duplicate-secret"]) {
    assert.ok(!JSON.stringify(withTools).includes(secret), secret);
    for (const query of [secret, '"' + secret + '"']) {
      assert.equal(ok(await searchEventTranscripts({ ...access, query })).totalMatched, 0, query);
    }
  }
  const snippets = ok(await searchEventTranscripts({ ...access, query: "Cookie", maxExcerptChars: 21 })).hits;
  assert.ok(snippets.length > 0 && snippets.every(h => !h.snippet.includes("secret")));
});

test("batched scratch FTS matches exactly like one document at a time, including diacritics, highlights and order", async t => {
  const { db, access } = fixture(t);
  const texts = ["Café crème at noon", "cafe CAFE café", "crème brûlée recipe", "plain deploy note", "Ça va, café?",
    "naïve résumé café", "brulee without accents", "nothing relevant", "café " + "filler ".repeat(40) + "creme", "🚀 café launch"];
  insertEventSession(db, { id: "menu", rows: texts.map((text, index) =>
    message(index + 1, `m${index}`, text, index % 2 ? "assistant" : "user", baseTime + (index % 3) * 10)) });
  insertEventSession(db, { id: "other", type: "group", rows: texts.slice(0, 5).map((text, index) =>
    message(index + 1, `o${index}`, text.toUpperCase(), "user", baseTime + index)) });
  for (const query of ["cafe", '"creme brulee" OR cafe*', "cafe NOT launch", "brulee AND recipe", "naive"]) {
    const run = async (matchBatchRows: number) =>
      ok(await searchEventTranscripts({ ...access, query, limit: 0, maxExcerptChars: 24 }, { matchBatchRows }));
    const single = await run(1);
    assert.ok(single.totalMatched > 0, query);
    for (const matchBatchRows of [2, 3, 64, 0]) assert.deepEqual(await run(matchBatchRows), single, `${query} @ ${matchBatchRows}`);
  }
  const folded = ok(await searchEventTranscripts({ ...access, query: '"creme brulee"', maxExcerptChars: 0 }, { matchBatchRows: 64 }));
  assert.deepEqual(folded.hits.map(hit => [hit.messageId, hit.snippet]), [["m2", "crème brûlée recipe"], ["o2", "CRÈME BRÛLÉE RECIPE"]]);
});

test("cooperative yielding lets timers run and aborts a scan mid-way on the same snapshot", async t => {
  const { db, access } = fixture(t);
  insertEventSession(db, { id: "long", rows: Array.from({ length: 12 }, (_, index) => message(index + 1, `r${index}`, `release ${index}`)) });
  const query = { ...access, query: "release", limit: 0 };
  const timerFiredDuring = async (yieldEveryRows: number) => {
    let fired = false;
    setTimeout(() => { fired = true; }, 0);
    for (const until = performance.now() + 5; performance.now() < until;) { /* make the timer due */ }
    const result = ok(await searchEventTranscripts(query, { yieldEveryRows }));
    assert.equal(result.totalMatched, 12);
    const during = fired;
    await new Promise(resolve => setTimeout(resolve, 1));
    return during;
  };
  assert.equal(await timerFiredDuring(0), false, "without yielding the scan holds the event loop");
  assert.equal(await timerFiredDuring(1), true, "a due timer runs while the scan yields");

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(searchEventTranscripts({ ...query, signal: aborted.signal }), { name: "AbortError" });
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await assert.rejects(searchEventTranscripts({ ...query, signal: controller.signal }, { yieldEveryRows: 2 }), { name: "AbortError" });
  const late = new AbortController();
  setImmediate(() => late.abort());
  assert.equal(ok(await searchEventTranscripts({ ...query, signal: late.signal }, { yieldEveryRows: 0 })).totalMatched, 12,
    "an abort that arrives after an unyielding scan finishes cannot cancel it");
  // The cancelled scan released its connection and snapshot.
  assert.equal(ok(await searchEventTranscripts(query)).totalMatched, 12);
});
