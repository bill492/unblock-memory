import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, realpath, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { resolveConfig } from "../src/config.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { INSIDE_OUT_WORK_KIND, INSIDE_OUT_WORK_SCOPE, interruptInsideOut, userTurnClassifier, linkInsideOutPeople, purgeInsideOutPerson, repairInsideOutIdentities, reportInsideOut, reportInsideOutBaselines, runInsideOut } from "../src/inside-out.js";
import { WorkFenceLostError } from "../src/work-store.js";
import { registerInsideOut } from "../src/inside-out-runtime.js";
import { INSIDE_OUT_PRECLASSIFIED, liveTranscriptMessageId, readInsideOutSources } from "../src/inside-out-sources.js";
import { PeopleStore } from "../src/people-store.js";
import type { SyntheticInputFilterConfig } from "../src/synthetic-input.js";
import { createAgentDatabase, createEventsDatabase, insertSession } from "./helpers/session-database.js";
import { tempDir } from "./helpers/temp-dir.js";

const emotions = ["joy", "sadness", "fear", "anger", "disgust", "surprise"];
const cfg = (insideOut = {}) => resolveConfig({ decisionModel: { apiKey: "fake", timeoutMs: 1000 },
  insideOut: { enabled: true, intervalMinutes: 0, ...insideOut } });
const user = (content: string, senderId = "bek", timestamp?: number) => ({ role: "user", content, timestamp,
  __openclaw: { senderId, senderIdentity: { senderKind: "human" } } });
const assistant = (text: string, extra = {}) => ({ role: "assistant", content: [{ type: "text", text }], ...extra });
const event = (id: string, message: unknown, timestamp?: string) => ({ type: "message", id, message, timestamp });

test("Inside Out judges visible replies, not replay metadata, and leaves unsafe inputs unassessed", async t => {
  const root = await tempDir(t, "inside-out-visible-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  t.after(() => db.close());
  const decorated = (text: string, upstreamUserText: string) => {
    const message = user(text);
    return { ...message, __openclaw: { ...message.__openclaw, upstreamUserText } };
  };
  const literal = "Please explain <conversation_context>this literal tag</conversation_context>.";
  const legacy = 'Conversation info: ⟦openclaw:ctx⟧\n```json\n{"sender":{"id":"bek","name":"Bek"}}\n```\n' +
    'PRIVATE_LEGACY_HISTORY\nSystem: [now] Slack DM from Bek\n\nLegacy thanks\n\nContext: ⟦openclaw:ctx⟧\nPRIVATE_CHANNEL_CONTEXT';
  const scenarios = [
    { id: "native", messages: [decorated("Original question", "PRIVATE_PRIOR_REPLAY"), assistant("Visible answer"),
      decorated("Short reply", "<conversation_context>" + "PRIVATE_UPSTREAM ".repeat(7000) +
        "</conversation_context>\n<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>PRIVATE_SYSTEM_CONTEXT")] },
    { id: "legacy", messages: [assistant("Legacy answer"), decorated(legacy, "PRIVATE_LEGACY_REPLAY")] },
    { id: "oversized", messages: [assistant("Short answer"), decorated("x".repeat(100000), "Incorrect substituted reply")] },
    { id: "ambiguous", messages: [assistant("Before unsafe boundary"),
      user("Conversation info: ⟦openclaw:ctx⟧\n```json\nbroken\n```\nPRIVATE_AMBIGUOUS_CONTEXT"),
      user("No safe preceding assistant"), assistant("After unsafe boundary"), user("Safe follow-up")] },
    { id: "literal", messages: [assistant("Literal answer"), user(literal)] },
  ];
  for (const scenario of scenarios) {
    insertSession(db, { sessionId: scenario.id, chatType: "direct" });
    for (const [i, message] of scenario.messages.entries()) {
      db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run(scenario.id, i + 1,
        JSON.stringify(event(`${scenario.id}-${i}`, message)), (i + 1) * 1000);
      db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run(scenario.id, i, i + 1, i);
    }
  }
  const requests: { target: { text: string }; history: { text: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).state[0]);
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  const storePath = join(root, "unblock-memory.sqlite");
  const limited = await runInsideOut({ agentId: "main", databasePath, storePath, config: cfg(), sessionId: "native",
    limits: { maxEvents: 1 } });
  assert.deepEqual("sourceUnavailable" in limited && limited.sourceUnavailable, { oversized: 1, unreadable: 0, cold: 0, stale: 0 });
  await runInsideOut({ agentId: "main", databasePath, storePath, config: cfg() });
  assert.deepEqual(requests.map(r => r.target.text).sort(), ["Short reply", "Legacy thanks", "Safe follow-up", literal].sort());
  assert.ok(!JSON.stringify(requests).includes("PRIVATE_"), "replay metadata and transport context never reach the decision model");
  assert.deepEqual(requests.find(r => r.target.text === "Short reply")?.history.map(m => m.text),
    ["Original question", "Visible answer"]);
  assert.deepEqual(requests.find(r => r.target.text === "Safe follow-up")?.history.map(m => m.text),
    ["No safe preceding assistant", "After unsafe boundary"]);
  const rows = reportInsideOut(storePath);
  assert.equal(rows.length, 5, "ambiguous replies are not assessed; genuine oversized text remains recorded");
  const oversized = rows.find(r => r.session_id === "oversized");
  const budget = cfg().insideOut.maxContextTokens;
  assert.equal(oversized?.error, `Target reply and preceding assistant exceed context budget (${budget} tokens)`);
  assert.ok(emotions.every(e => oversized?.[e] === null), "oversized inputs receive no fabricated emotion scores");
  // Same budget: the recorded context failure is not re-sent. A larger configured budget re-evaluates it automatically.
  requests.length = 0;
  await runInsideOut({ agentId: "main", databasePath, storePath, config: cfg(), manual: true });
  assert.equal(requests.length, 0);
  await runInsideOut({ agentId: "main", databasePath, storePath, config: cfg({ maxContextTokens: 200_000 }), manual: true });
  assert.deepEqual(requests.map(r => r.target.text), ["x".repeat(100000)]);
  const regraded = reportInsideOut(storePath).find(r => r.session_id === "oversized");
  assert.equal(regraded?.error, null);
  assert.equal(regraded?.joy, 0.4);
});

test("People links are stored on new reviews and backfilled on legacy rows without repeating the decision model", async t => {
  const root = await tempDir(t, "inside-out-people-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const storePath = join(root, "unblock-memory.sqlite");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const first = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U111", displayName: "Bek" }).person.id;
  const other = people.upsertIdentity({ provider: "slack", accountScope: "other", externalId: "U111", displayName: "Other person" }).person.id;
  const reply = (channel: string, accountId: string, senderId = "U111") => ({ ...user("Thanks!", senderId),
    __openclaw: { senderId, senderIdentity: { senderKind: "human", pluginId: channel, accountId } } });
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" }, event("a", assistant("Answer")),
    event("b", reply("slack", "default")), event("c", reply("slack", "other")),
    event("d", reply("telegram", "default")), event("e", reply("slack", "default", "unknown"))]
    .map(e => JSON.stringify(e)).join("\n"));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])),
  }));
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg() };
  await runInsideOut(options);
  const rows = reportInsideOut(storePath);
  assert.equal(rows.find(r => r.message_id === "b")?.person_id, first);
  assert.equal(rows.find(r => r.message_id === "c")?.person_id, other);
  assert.equal(rows.find(r => r.message_id === "d")?.person_id, null, "same user ID in another provider is not the same identity");
  assert.equal(rows.find(r => r.message_id === "e")?.person_id, null);
  assert.equal(fetch.mock.callCount(), 4);

  // Downgrade the genuinely written table to the previous release's shape.
  const db = new DatabaseSync(storePath);
  t.after(() => db.close());
  db.exec("DROP INDEX inside_out_person_time; ALTER TABLE inside_out DROP COLUMN person_id");
  const before = reportInsideOut(storePath).map(row => ({ ...row }));
  assert.deepEqual(reportInsideOut(storePath, { personId: first, personal: true }), [], "legacy unlinked rows remain readable without migration");
  assert.deepEqual(linkInsideOutPeople(storePath), { updated: 2, linked: 2, unlinked: 2 });
  assert.deepEqual(reportInsideOut(storePath).map(({ person_id: _person, ...row }) => row), before,
    "backfill changes only person links, not judgments or their original provenance");
  assert.deepEqual(linkInsideOutPeople(storePath), { updated: 0, linked: 2, unlinked: 2 });
  const telegram = people.upsertIdentity({ provider: "telegram", accountScope: "default", externalId: "U111" }).person.id;
  assert.deepEqual(linkInsideOutPeople(storePath), { updated: 1, linked: 3, unlinked: 1 });
  assert.equal(reportInsideOut(storePath).find(r => r.message_id === "d")?.person_id, telegram);
  db.prepare("UPDATE person_identities SET person_id=? WHERE provider='slack' AND account_scope='other'").run(first);
  db.exec("DELETE FROM person_identities WHERE provider='telegram'");
  assert.deepEqual(linkInsideOutPeople(storePath), { updated: 2, linked: 2, unlinked: 2 });
  assert.equal(reportInsideOut(storePath).find(r => r.message_id === "c")?.person_id, first);
  assert.equal(reportInsideOut(storePath).find(r => r.message_id === "d")?.person_id, null);
  await runInsideOut(options);
  assert.equal(fetch.mock.callCount(), 4, "migration, linking and cached reruns do not repeat inference");
});

test("legacy sender metadata links only unambiguous People identities without guessing owners or account scope", async t => {
  const root = await tempDir(t, "inside-out-legacy-people-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const storePath = join(root, "unblock-memory.sqlite");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const known = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U111" }).person.id;
  people.upsertIdentity({ provider: "slack", accountScope: "other", externalId: "U111" });
  const unique = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U222" }).person.id;
  const legacy = (senderId: string, extra = {}) => ({ role: "user", content: "Thanks!", sourceChannel: "slack", senderId,
    __openclaw: { senderIsOwner: true }, ...extra });
  await writeFile(join(sessionsDir, "old.jsonl"), [{ type: "session", id: "old" }, event("a", assistant("Answer")),
    event("unique", legacy("U222")), event("ambiguous", legacy("U111")),
    event("wrong-account", legacy("U222", { __openclaw: { senderIdentity: { accountId: "missing" } } })),
    event("modern", legacy("U222", { sourceChannel: "telegram", __openclaw: {
      senderIdentity: { id: "U111", pluginId: "slack", accountId: "default" } } })),
    event("owner", { role: "user", content: "From: Bek (U222)\nThanks!", sourceChannel: "slack", senderName: "Bek",
      __openclaw: { senderIsOwner: true } }), event("other-provider", legacy("U222", { sourceChannel: "telegram" }))]
    .map(e => JSON.stringify(e)).join("\n"));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])),
  }));
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg() };
  await runInsideOut(options);
  const rows = reportInsideOut(storePath);
  assert.equal(rows.find(r => r.message_id === "unique")?.person_id, unique);
  assert.equal(rows.find(r => r.message_id === "unique")?.sender_id, "U222", "explicit legacy ID takes precedence over owner alias");
  assert.equal(rows.find(r => r.message_id === "ambiguous")?.person_id, null);
  assert.equal(rows.find(r => r.message_id === "wrong-account")?.person_id, null, "known account mismatch cannot use the fallback");
  assert.equal(rows.find(r => r.message_id === "modern")?.person_id, known, "modern sender metadata takes precedence");
  assert.equal(rows.find(r => r.message_id === "owner")?.person_id, null, "names and body envelopes do not establish identity");
  assert.equal(rows.find(r => r.message_id === "other-provider")?.person_id, null);
  assert.equal(fetch.mock.callCount(), 6);

  // Recreate the old reader's persisted identity, then repair through the production backfill path.
  const db = new DatabaseSync(storePath);
  t.after(() => db.close());
  db.prepare("UPDATE inside_out SET person_id=NULL,channel='local',sender_id='owner',human_key=? WHERE message_id='unique'")
    .run(JSON.stringify(["local", "session:old", "owner"]));
  const immutable = () => reportInsideOut(storePath).map(({ channel: _channel, sender_id: _sender, human_key: _human, person_id: _person, ...row }) => row);
  const before = immutable(), checkpoints = db.prepare("SELECT * FROM inside_out_checkpoints").all();
  fetch.mock.mockImplementation(async () => { throw new Error("Identity repair must not call the decision model"); });
  assert.deepEqual(await repairInsideOutIdentities(options), { repaired: 1, errors: [] });
  assert.deepEqual(linkInsideOutPeople(storePath), { updated: 1, linked: 2, unlinked: 4 });
  assert.deepEqual(reportInsideOut(storePath).find(r => r.message_id === "unique"), rows.find(r => r.message_id === "unique"));
  assert.deepEqual(immutable(), before, "identity repair preserves every non-identity review field");
  assert.deepEqual(db.prepare("SELECT * FROM inside_out_checkpoints").all(), checkpoints);
  assert.deepEqual(await repairInsideOutIdentities(options), { repaired: 0, errors: [] });
  assert.deepEqual(linkInsideOutPeople(storePath), { updated: 0, linked: 2, unlinked: 4 });
  await runInsideOut(options);
  assert.equal(fetch.mock.callCount(), 6, "repair and unchanged runs never repeat inference");
});

test("a transcript rewrite retires obsolete grades across rubrics and only regrades changed context", async t => {
  const root = await tempDir(t, "inside-out-rewrite-");
  const databasePath = join(root, "agent.sqlite"), storePath = join(root, "unblock-memory.sqlite");
  using db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "one", chatType: "direct" });
  db.exec("INSERT INTO transcript_rewrite_watermarks VALUES ('one','g1')");
  for (const [i, [id, message]] of [
    ["preface", user("Background context. ".repeat(300))],
    ["original-answer", assistant("Original answer")], ["unchanged", user("First reply")],
    ["second-answer", assistant("Second answer")], ["retained", user("Second reply")], ["removed", user("Abandoned reply")],
  ].entries()) {
    db.prepare("INSERT INTO transcript_events VALUES('one',?,?,?)").run(i + 1, JSON.stringify(event(String(id), message)), (i + 1) * 1000);
    db.prepare("INSERT INTO session_transcript_active_events VALUES('one',?,?,?)").run(i, i + 1, i);
  }
  const requests: { history: { text: string }[]; target: { id: string } }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(String(init.body)).state[0];
    requests.push(input);
    const joy = input.history.some((message: { text: string }) => message.text === "Rewritten answer") ? 0.8 : 0.2;
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: joy }])) });
  });
  const options = { agentId: "main", databasePath, storePath, config: cfg() };
  const alternate = { ...options, config: resolveConfig({ decisionModel: { endpoint: "https://alt.example/v1/decisions", apiKey: "fake", timeoutMs: 1000 },
    insideOut: { enabled: true, intervalMinutes: 0 } }) };
  await runInsideOut(options);
  assert.deepEqual(requests.map(r => r.target.id), ["unchanged", "retained", "removed"]);
  const firstRubric = reportInsideOut(storePath)[0]!.rubric;
  await runInsideOut(alternate);
  assert.deepEqual(requests.slice(3).map(r => r.target.id), ["unchanged", "retained", "removed"]);
  const grades = (activeRubric: boolean) => reportInsideOut(storePath)
    .filter(row => row.error === null && (row.rubric === firstRubric) === activeRubric).map(row => [row.message_id, row.joy]);
  requests.length = 0;

  db.prepare("UPDATE transcript_events SET event_json=? WHERE session_id='one' AND seq=4")
    .run(JSON.stringify(event("second-answer", assistant("Rewritten answer"))));
  db.exec("DELETE FROM session_transcript_active_events WHERE session_id='one' AND event_seq=6; UPDATE transcript_rewrite_watermarks SET generation='g2'");
  await runInsideOut(options);
  assert.deepEqual(requests.map(r => r.target.id), ["retained"]);
  assert.ok(requests[0]?.history.some(message => message.text === "Rewritten answer"));
  assert.deepEqual(grades(true), [["unchanged", 0.2], ["retained", 0.8]]);
  assert.deepEqual(grades(false), [["unchanged", 0.2]], "the inactive rubric must stop reporting obsolete grades immediately");
  requests.length = 0;
  await runInsideOut(alternate);
  assert.deepEqual(requests.map(r => r.target.id), ["retained"], "switching back only regrades invalidated inputs");
  assert.deepEqual(grades(false), grades(true));

  requests.length = 0;
  db.exec("DELETE FROM session_transcript_active_events WHERE session_id='one' AND event_seq=5; UPDATE transcript_rewrite_watermarks SET generation='g3'");
  await runInsideOut(options);
  assert.equal(requests.length, 0, "a removal-only rewrite needs no inference");
  assert.deepEqual(grades(true), [["unchanged", 0.2]]);
  assert.deepEqual(grades(false), grades(true));

  await runInsideOut(alternate);
  const narrow = resolveConfig({ decisionModel: { endpoint: "https://narrow.example/v1/decisions", apiKey: "fake", timeoutMs: 1000 },
    insideOut: { enabled: true, intervalMinutes: 0, maxContextTokens: 256 } });
  await runInsideOut({ ...options, config: narrow });
  assert.deepEqual(requests.map(r => r.target.id), ["unchanged"]);
  assert.ok(requests[0]!.history.every(message => !message.text.includes("Background context")));
  assert.deepEqual(reportInsideOut(storePath).map(row => row.message_id), ["unchanged", "unchanged", "unchanged"],
    "a new rubric with a different context budget does not retire grades already verified on this revision");
});

test("session-scoped passes skip unchanged payloads and resume bounded appends, including delayed replies", async t => {
  const root = await tempDir(t, "inside-out-incremental-");
  const databasePath = join(root, "agent.sqlite"), storePath = join(root, "unblock-memory.sqlite");
  const db = createAgentDatabase(databasePath);
  for (const sessionId of ["one", "two"]) insertSession(db, { sessionId, chatType: "direct" });
  const append = (sessionId: string, seq: number, message: unknown) => {
    db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run(sessionId, seq,
      JSON.stringify(event(`${sessionId}-${seq}`, message)), seq * 1000);
    db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run(sessionId, seq - 1, seq, seq - 1);
  };
  for (const sessionId of ["one", "two"]) {
    append(sessionId, 1, user("Question")); append(sessionId, 2, assistant("Original answer"));
    append(sessionId, 3, user("Initial thanks", "bek", 3000));
  }
  t.after(() => db.close());
  const requests: { history: { text: string }[]; target: { text: string } }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).state[0]);
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.3 }])) });
  });
  let payloadReads = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    if (/^\s*SELECT/i.test(sql) && sql.includes("event_json")) payloadReads++;
    return prepare.call(this, sql);
  });
  const options = { agentId: "main", databasePath, storePath, config: cfg(), sessionId: "one" };
  await runInsideOut(options);
  assert.equal(requests.length, 1, "single-session inference cannot upload another session");
  assert.equal(reportInsideOut(storePath).length, 1);
  payloadReads = 0;
  const unchanged = await runInsideOut(options);
  assert.equal(payloadReads, 0, "completed unchanged transcripts are not loaded");
  assert.equal("sources" in unchanged && unchanged.sources, 0);
  assert.equal(requests.length, 1);

  append("one", 4, assistant("New progress"));
  append("one", 5, user("Delayed follow-up", "bek", 2500));
  append("one", 6, user("New follow-up", "bek", 6000));
  await runInsideOut({ ...options, config: cfg({ maxInteractions: 1 }) });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.target.text, "Delayed follow-up");
  assert.ok(requests[1]?.history.some(m => m.text === "Original answer"));
  assert.ok(!requests[1]?.history.some(m => m.text === "New progress"));
  await runInsideOut(options);
  assert.equal(requests.length, 3, "the next pass resumes without repeating the bounded pass");
  assert.equal(requests[2]?.target.text, "New follow-up");
  assert.ok(requests[2]?.history.some(m => m.text === "Initial thanks"));
  payloadReads = 0;
  await runInsideOut(options);
  assert.equal(payloadReads, 0);
  assert.equal(requests.length, 3);

  await runInsideOut({ ...options, sessionId: "two" });
  assert.equal(requests.length, 4);
  assert.equal(reportInsideOut(storePath, { sessionId: "one" }).length, 3);
  assert.equal(reportInsideOut(storePath, { sessionId: "two" }).length, 1);
  payloadReads = 0;
  await runInsideOut({ ...options, sessionId: undefined });
  assert.equal(payloadReads, 0, "an all-session pass also skips completed sources");
  assert.equal(requests.length, 4);
});

test("Inside Out uses real OpenClaw storage: follow-ups, queued progress replies, archives, caching and reports", async t => {
  const root = await realpath(await tempDir(t, "inside-out-sdk-"));
  const state = join(root, "state"), time = Date.UTC(2026, 9, 2, 12, 0, 0, 250);
  const childOptions = { cwd: root, timeout: 45_000, env: {
    ...process.env, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(root, "openclaw.json"),
  } };
  const messages = [user("Please help."), assistant("<details><summary>Update</summary>Here you go.</details>"),
    user("Great!", "bek", time + 2000), user("Also this, please.", "bek", time + 3000),
    assistant("Working on it.", { channel: "commentary", stopReason: "toolUse" }),
    assistant("Done.\n\nDone.", { stopReason: "stop" }), user("Please include this too.", "alex", time + 4500),
    user("Thank you.", "bek", time + 8000)];
  // Let the SDK write the current projections, compressed events and archive.
  const script = `
    // Keep SDK retention relative to the fixture, not the date the test is run.
    const appendOnly = process.argv[2] === "append";
    Date.now = () => appendOnly ? ${time + 22_000} : ${time};
    globalThis.fetch = () => { throw new Error("Fixture must stay offline"); };
    const { captureRuntimeConfigAsyncReader } = await import(${JSON.stringify(import.meta.resolve("openclaw/plugin-sdk/runtime-config-snapshot"))});
    await captureRuntimeConfigAsyncReader()();
    const store = await import(${JSON.stringify(import.meta.resolve("openclaw/plugin-sdk/session-store-runtime"))});
    const transcript = await import(${JSON.stringify(import.meta.resolve("openclaw/plugin-sdk/session-transcript-runtime"))});
    const append = async (sessionId, sessionKey, messages, eventPrefix, now) => {
      for (const [i, message] of messages.entries()) {
        const result = await transcript.appendSessionTranscriptMessageByIdentity({
          agentId: "main", sessionId, sessionKey, eventId: eventPrefix + i, now: now + i * 1000, message,
        });
        if (!result?.appended) throw new Error("SDK did not append fixture message");
      }
    };
    if (appendOnly) {
      // Whitespace triggers host compression but does not change the visible text.
      const padding = " ".repeat(100_000);
      const turn = ${JSON.stringify([assistant("New compressed answer."), user("That makes me happy!", "bek", time + 21_000)])};
      for (const message of turn) {
        if (typeof message.content === "string") message.content += padding;
        else message.content[0].text += padding;
      }
      await append("live", "agent:main:discord:direct:bek", turn, "compressed-", ${time + 20_000});
    } else {
      const messages = ${JSON.stringify(messages)};
      for (const [sessionId, channel] of [["live", "discord"], ["archived", "telegram"]]) {
        const sessionKey = "agent:main:" + channel + ":direct:bek";
        await store.upsertSessionEntry({agentId:"main",sessionKey,entry:{sessionId,updatedAt:${time},chatType:"direct",
          delivery:store.normalizeSessionDeliveryState({context:{channel,to:"bek",accountId:"account"}})}});
        await append(sessionId, sessionKey, messages, "m", ${time});
        if (sessionId === "archived") await store.deleteSessionEntry({agentId:"main",sessionKey,archiveTranscript:true});
      }
    }
  `;
  const scriptPath = join(root, "write-fixture.mjs");
  await writeFile(scriptPath, script);
  await promisify(execFile)(process.execPath, [scriptPath], childOptions);
  const options = { agentId: "main", databasePath: join(state, "agents/main/agent/openclaw-agent.sqlite"),
    sessionsDir: join(state, "agents/main/sessions"), storePath: join(root, "unblock-memory.sqlite"),
    config: cfg({ maxInteractions: 3 }) };
  assert.ok(existsSync(options.databasePath));
  type Message = { id: string; text: string; human?: string };
  const requests: { state: [{ history: Message[]; target: Message }]; questions: Record<string, { type: string }> }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body)); requests.push(request);
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: e === "joy" ? 0.85 : 0.05 }])) });
  });
  const first = await runInsideOut(options);
  assert.equal("reviewed" in first && first.reviewed, 3);
  await runInsideOut({ ...options, config: cfg() });
  const rows = reportInsideOut(options.storePath);
  assert.equal(rows.length, 8);
  assert.equal(requests.length, 8);
  for (const request of requests) {
    // Six presence Nouls plus one piggybacked 0..3 intensity Score, in the same request.
    assert.deepEqual(Object.keys(request.questions).sort(), [...emotions, "intensity"].sort());
    assert.ok(emotions.every(e => request.questions[e]?.type === "noul"));
    assert.equal(request.questions.intensity?.type, "score");
    const [state] = request.state;
    const target = state.target;
    if (target.text === "Please include this too.") {
      assert.equal(state.history.filter(m => m.text.includes("Done.")).length, 0);
      assert.ok(state.history.some(m => m.text === "Working on it."));
      assert.ok(target.human?.includes("alex"));
    }
    if (target.text === "Also this, please.") assert.ok(state.history.some(m => m.text === "Great!"));
  }
  let payloadReads = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    if (/^\s*SELECT/i.test(sql) && (sql.includes("event_json") || sql.startsWith("SELECT archive_blob,"))) payloadReads++;
    return prepare.call(this, sql);
  });
  const unchanged = await runInsideOut({ ...options, config: cfg() });
  assert.equal("sources" in unchanged && unchanged.sources, 0);
  assert.equal(payloadReads, 0, "unchanged SDK transcripts and compressed archive blobs are never loaded");
  assert.equal(requests.length, 8, "successful interactions are never inferred twice across copies or runs");
  const summaries = reportInsideOut(options.storePath, { summary: true, sender: "bek", bucket: "week" });
  assert.equal(summaries.length, 2);
  assert.ok(summaries.every(s => s.interactions === 3 && s.joy === 0.85));
  assert.equal(reportInsideOut(options.storePath, { emotion: "anger", min: 0.8 }).length, 0);
  assert.equal(reportInsideOut(options.storePath, { sender: "alex" }).length, 2);
  const sourceDb = new DatabaseSync(options.databasePath, { readOnly: true });
  assert.equal(sourceDb.prepare("SELECT encoding FROM session_transcript_archives").get()?.encoding, "zstd");
  sourceDb.close();

  // Exercise actual Commander commands and Gateway startup/stop against that same SDK-written database.
  const commander = createRequire(import.meta.resolve("openclaw/plugin-sdk/session-store-runtime")).resolve("commander");
  const cliPath = join(root, "cli-fixture.mjs");
  await writeFile(cliPath, `
    Date.now = () => ${time + 14 * 86400_000};
    const { Command } = await import(${JSON.stringify(pathToFileURL(commander).href)});
    const { registerInsideOut } = await import(${JSON.stringify(new URL("../src/inside-out-runtime.ts", import.meta.url).href)});
    const { resolveConfig } = await import(${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)});
    const { PeopleStore } = await import(${JSON.stringify(new URL("../src/people-store.ts", import.meta.url).href)});
    const people = new PeopleStore(${JSON.stringify(join(state, "agents/main/unblock-memory/unblock-memory.sqlite"))}, {maxOpenTodos:100,maxBlurbChars:1000});
    const person = people.upsertIdentity({provider:"telegram",accountScope:"account",externalId:"bek"}).person.id;
    people.upsertIdentity({provider:"discord",accountScope:"account",externalId:"bek"});
    people.close();
    let calls = 0, channel = "telegram";
    globalThis.fetch = async (_url,init) => {
      if (JSON.parse(JSON.parse(init.body).state[0].target.human)[0] !== channel) throw new Error("Wrong session uploaded");
      calls++; return Response.json({answers:Object.fromEntries(
      ${JSON.stringify(emotions)}.map(e => [e,{type:"noul",noul:0.7}]))}); };
    const program = new Command(), output = [], hooks = {};
    console.log = text => output.push(JSON.parse(text));
    registerInsideOut({config:{},registerCli:fn=>fn({program,config:{}}),on:(name,fn)=>hooks[name]=fn,
      logger:{warn:text=>{throw new Error(text)}}}, resolveConfig({insideOut:{enabled:true},decisionModel:{apiKey:"fake"}}));
    await program.parseAsync(["node","openclaw","memory-emotions","run","--session","archived"]);
    await program.parseAsync(["node","openclaw","memory-emotions","report","--session","archived","--sender","bek"]);
    await program.parseAsync(["node","openclaw","memory-emotions","export","--session","archived","--emotion","joy","--min","0.5"]);
    channel = "discord";
    await program.parseAsync(["node","openclaw","memory-emotions","run","--session","live"]);
    await program.parseAsync(["node","openclaw","memory-emotions","baseline-refresh"]);
    await program.parseAsync(["node","openclaw","memory-emotions","baselines","--person",person]);
    await program.parseAsync(["node","openclaw","memory-emotions","export","--person",person,"--deviation-history"]);
    hooks.gateway_start();
    await new Promise(setImmediate);
    await hooks.gateway_stop();
    // A first large historical refresh must leave the Gateway event loop free,
    // and stop must cancel it without leaving the shared store locked.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(join(state, "agents/main/unblock-memory/unblock-memory.sqlite"))});
    const seed = db.prepare("SELECT * FROM inside_out WHERE person_id=? LIMIT 1").get(person);
    const insert = db.prepare("INSERT INTO inside_out (" + Object.keys(seed).join(",") + ") VALUES (" + Object.keys(seed).map(()=>"?").join(",") + ")");
    db.exec("BEGIN");
    for (let i=0;i<2000;i++) {
      const row = {...seed,interaction_id:"bulk-"+i,message_id:"bulk-"+i,
        target_at:${time} - 52*7*86400_000 + Math.floor(i/40)*7*86400_000};
      for (const emotion of ${JSON.stringify(emotions)}) row[emotion]=((i*997)%2000+1)/2001;
      insert.run(...Object.values(row));
    }
    db.exec("COMMIT");
    // Manual inference and disabled decision model still publish local statistics on
    // startup. Advancing one UTC week must produce a new empty-week snapshot.
    Date.now = () => ${time + 21 * 86400_000};
    registerInsideOut({config:{},registerCli:()=>{},on:(name,fn)=>hooks[name]=fn,
      logger:{warn:text=>{throw new Error(text)}}}, resolveConfig({insideOut:{enabled:true,intervalMinutes:0},decisionModel:{enabled:false}}));
    hooks.gateway_start();
    await new Promise(setImmediate);
    if (db.prepare("SELECT count(*) n FROM inside_out_deviations WHERE interaction_id LIKE 'bulk-%'").get().n !== 0)
      throw new Error("Gateway startup synchronously completed historical comparisons before yielding");
    await hooks.gateway_stop();
    db.exec("PRAGMA busy_timeout=0; CREATE TABLE stop_probe(x); DROP TABLE stop_probe;");
    await program.parseAsync(["node","openclaw","memory-emotions","baseline-refresh"]);
    if (db.prepare("SELECT count(*) n FROM inside_out_deviations WHERE interaction_id LIKE 'bulk-%'").get().n !== 2000)
      throw new Error("The next refresh did not complete the cancelled historical pass");
    const sample = JSON.parse(db.prepare("SELECT result_json FROM inside_out_deviations WHERE interaction_id='bulk-1000'").get().result_json);
    const score = db.prepare("SELECT joy FROM inside_out WHERE interaction_id='bulk-1000'").get().joy;
    // Percentiles rank within 0.01-wide bins: same-bin grades are ties.
    const bin = value => Math.round(value*100);
    const population = db.prepare("SELECT joy FROM inside_out WHERE person_id=? AND target_at<?").all(person,sample.baselineEnd).map(r => bin(r.joy));
    const expectedRank = (population.filter(b => b<bin(score)).length+population.filter(b => b===bin(score)).length/2)/population.length;
    if (sample.cumulative.count !== population.length || Math.abs(sample.cumulative.emotions.joy.percentile-expectedRank)>1e-12)
      throw new Error("Large-history percentile did not match the preceding binned population");
    db.close();
    await program.parseAsync(["node","openclaw","memory-emotions","baselines","--person",person,"--limit","1"]);
    await program.parseAsync(["node","openclaw","memory-emotions","baselines","--person",person,"--limit","1","--with-drift"]);
    await program.parseAsync(["node","openclaw","memory-emotions","baselines","--person",person,"--limit","0"]);
    await program.parseAsync(["node","openclaw","memory-emotions","baselines","--person",person,"--limit","0","--offset","1"]);
    process.stdout.write(JSON.stringify({output,calls}));
  `);
  const cli = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), cliPath], childOptions);
  const cliResult = JSON.parse(cli.stdout);
  assert.equal(cliResult.output[0].reviewed, 4);
  assert.equal(cliResult.output[1].length, 1);
  assert.equal(cliResult.output[2].length, 4);
  assert.equal(cliResult.output[3].reviewed, 4);
  assert.deepEqual(cliResult.output[4], { snapshots: 0, comparisons: 0 });
  // `baselines` keeps its original array shape by default so existing scripts never break.
  assert.ok(Array.isArray(cliResult.output[5]));
  assert.ok(cliResult.output[5].some((s: { cumulative: { joy: { count: number } } }) => s.cumulative.joy.count === 3));
  assert.equal(cliResult.output[6].length, 3, "the person filter follows exact PeopleSQL links");
  assert.ok(cliResult.output[6].every((r: { personal_deviation: { history: unknown[] } }) => r.personal_deviation.history.length === 1));
  assert.ok(cliResult.output[7].comparisons >= 1, "the refresh after a cancelled stop completes the remaining work");
  assert.equal(cliResult.output[8][0].week_end - cliResult.output[5][0].week_end, 7 * 86400_000,
    "manual-only startup publishes the next completed week without inference");
  assert.equal(cliResult.output[8][0].weekly.joy.count, 0);
  // `--with-drift` opts into the relative snapshots plus absolute intensity profiles and the anchored drift summary.
  assert.deepEqual(Object.keys(cliResult.output[9]), ["baselines", "intensity", "drift"]);
  assert.deepEqual(cliResult.output[9].baselines, cliResult.output[8], "the same snapshots, only wrapped");
  assert.deepEqual(cliResult.output[9].intensity, [], "fixture grades predate intensity, so no profile is invented");
  assert.deepEqual(Object.keys(cliResult.output[9].drift), ["people", "evaluated", "flagged"]);
  assert.ok(cliResult.output[10].length > 1, "--limit 0 lists every weekly snapshot");
  assert.deepEqual(cliResult.output[11], cliResult.output[10].slice(1), "--offset pages past the newest snapshots");
  assert.equal(cliResult.calls, 8, "reports and the cached background pass do not repeat inference");
  const evolved = new DatabaseSync(options.databasePath);
  try {
    // Force a reread; unchanged metadata alone would not prove decoding works.
    evolved.exec("UPDATE transcript_rewrite_watermarks SET generation='compressed-fixture'");
    const reread = await runInsideOut({ ...options, config: cfg() });
    assert.deepEqual("errors" in reread && reread.errors, []);
    assert.deepEqual(reportInsideOut(options.storePath), rows);
    assert.equal(requests.length, 8, "compressed events retain their identities and cached judgments");
    const { seq } = evolved.prepare("SELECT max(seq) seq FROM transcript_events WHERE session_id='live'").get()!;
    await promisify(execFile)(process.execPath, [scriptPath, "append"], childOptions);
    assert.equal(evolved.prepare("SELECT count(*) n FROM transcript_events WHERE session_id='live' AND seq>? AND event_zstd IS NOT NULL")
      .get(seq!)!.n, 2);
    const fresh = await runInsideOut({ ...options, config: cfg() });
    assert.deepEqual("errors" in fresh && fresh.errors, []);
    assert.equal("reviewed" in fresh && fresh.reviewed, 1);
    assert.equal(requests.length, 9);
    assert.equal(requests.at(-1)!.state[0].target.text, "That makes me happy!");
    assert.ok(requests.at(-1)!.state[0].history.some(m => m.text === "New compressed answer."));
    const compressedRows = reportInsideOut(options.storePath);
    assert.equal(compressedRows.length, 9);
    assert.ok(compressedRows.some(row => row.message_id === "compressed-1" && row.joy === 0.85));
    // The marker intentionally names an unavailable archive.
    evolved.prepare(`INSERT INTO session_transcript_cold_archives
      (session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage)
      VALUES ('live','fixture','missing.jsonl.zst',?,1,0,0,?,?,'file')`).run("0".repeat(64), Number(seq) + 2, time);
    const cold = await runInsideOut({ ...options, config: cfg(), sessionId: "live" });
    assert.ok("errors" in cold && cold.errors.some(message => message.includes("transcript deferred (cold)")));
    assert.deepEqual(reportInsideOut(options.storePath), compressedRows);
  } finally { evolved.close(); }
});

test("legacy files keep whole messages, unknown identities, broad formatting, branches and bounded context", async t => {
  const root = await tempDir(t, "inside-out-files-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const events: { type: string; id?: string; parentId?: string | null; targetId?: string; message?: unknown }[] = [
    { type: "session", id: "old" }, event("a", assistant("x".repeat(3000))),
    event("b", user("Old request.")), event("c", assistant("Done.\n\nDone.")), event("d", { role: "user", content: "Thanks!" }),
    { ...event("wrong", user("Abandoned branch")), parentId: "c" },
    { ...event("e", user("Another follow-up")), parentId: "d" }, { type: "leaf", targetId: "e" }];
  events[1] = { ...events[1], parentId: null };
  for (let i = 2; i < 5; i++) events[i] = { ...events[i], parentId: events[i - 1]!.id };
  await writeFile(join(sessionsDir, "old.jsonl.reset.test.zst"), zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join("\n"))));
  for (const suffix of ["jsonl.codex-app-server.json", "jsonl.codex-app-server.json.migrated", "jsonl.lock",
    "jsonl.bak-123", "jsonl.tmp.1", "jsonl.corrupt", "trajectory.jsonl", "compaction.jsonl",
    "checkpoint.12345678-abcd-4321-9876-123456789abc.jsonl", "jsonl.reset.test.bak"]) {
    await writeFile(join(sessionsDir, "sidecar." + suffix), "not-json{");
  }
  await symlink(join(sessionsDir, "sidecar.jsonl.lock"), join(sessionsDir, "link.jsonl"));
  await mkdir(join(sessionsDir, "directory.jsonl"));
  const requests: { history: { text: string }[]; target: { text: string } }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state: [state] } = JSON.parse(String(init.body)); requests.push(state);
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.1 }])) });
  });
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg({ maxContextTokens: 256 }) };
  const initial = await runInsideOut(options);
  assert.deepEqual("errors" in initial && initial.errors, [], "sidecars, symlinks and directories are never parsed");
  assert.equal(requests.length, 2);
  assert.ok(requests.every(s => ![...s.history, s.target].some(m => m.text === "Abandoned branch" || m.text.includes("xxx"))));
  assert.ok(requests[0]!.history.some(m => m.text === "Done.\n\nDone."));
  const rows = reportInsideOut(options.storePath);
  assert.equal(rows.length, 3, "oversized essential pairs are recorded as errors, not truncated or uploaded");
  assert.ok(rows.some(r => String(r.human_key).includes("session:old")));
  assert.ok(rows.some(r => r.context_trimmed === 1));
  const unchanged = await runInsideOut(options);
  assert.equal("sources" in unchanged && unchanged.sources, 0);
  assert.equal(requests.length, 2, "unchanged compressed files are skipped, including cooled-down errors");
  events.pop();
  events.push({ ...event("f", user("Latest follow-up")), parentId: "e" }, { type: "leaf", targetId: "f" });
  await writeFile(join(sessionsDir, "old.jsonl.reset.test.zst"), zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join("\n"))));
  await runInsideOut(options);
  assert.equal(requests.length, 3, "changed files review only previously unseen replies");
  assert.equal(requests[2]?.target.text, "Latest follow-up");
});

test("a changed file cannot publish a late grade or complete an obsolete source snapshot", async t => {
  const sessionsDir = await tempDir(t, "inside-out-file-race-");
  const storePath = join(sessionsDir, "unblock-memory.sqlite"), transcript = join(sessionsDir, "s.jsonl");
  const write = (reply: string) => writeFile(transcript, [
    event("a", assistant("Answer")), event("r", user(reply)),
  ].map(e => JSON.stringify(e)).join("\n"));
  await write("Obsolete reply");
  const targets: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    targets.push(JSON.parse(String(init.body)).state[0].target.text);
    if (targets.length === 1) await write("Current, rewritten reply");
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  const options = { agentId: "main", databasePath: join(sessionsDir, "absent.sqlite"), sessionsDir, storePath, config: cfg() };
  const stale = await runInsideOut(options);
  assert.deepEqual(targets, ["Obsolete reply"]);
  assert.deepEqual(reportInsideOut(storePath), [], "a grade for the superseded file never becomes visible");
  assert.deepEqual("errors" in stale && stale.errors, ["file:s.jsonl: transcript deferred (stale)"]);
  assert.equal("sourceUnavailable" in stale && stale.sourceUnavailable.stale, 1);
  using db = new DatabaseSync(storePath, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT * FROM inside_out_checkpoints").all(), []);

  await runInsideOut(options);
  assert.deepEqual(targets, ["Obsolete reply", "Current, rewritten reply"]);
  assert.equal(reportInsideOut(storePath)[0]?.joy, 0.4);
});

test("opt-in, tool/automation filtering and failed-request retries through the persisted runner", async t => {
  const root = await tempDir(t, "inside-out-retry-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "s", chatType: "direct" });
  const messages = [user("Q"), assistant("Progress", { channel: "commentary", content: [
      { type: "text", text: "Progress<think>INTERNAL_REASONING</think>" },
      { type: "thinking", thinking: "INTERNAL_THINKING" },
      { type: "toolCall", id: "call", name: "exec", arguments: { command: "INTERNAL_TOOL_CALL" } },
      { type: "tool_result", content: [{ type: "text", text: "INTERNAL_NESTED_RESULT" }] },
    ] }),
    { role: "toolResult", content: [{ type: "text", text: "INTERNAL_TOOL_RESULT" }] },
    { role: "tool", content: "INTERNAL_TOOL_ROLE" },
    { role: "system", content: "INTERNAL_SYSTEM" },
    { role: "assistant", content: [{ type: "toolCall", name: "exec", arguments: { command: "INTERNAL_TOOL_ONLY" } }] },
    { ...user("Fast reply"), provenance: { kind: "external_user" } },
    { ...user("Internal reply"), provenance: { kind: "internal_system" } },
    { ...user("Agent relay"), provenance: { kind: "inter_session" } },
    { ...user("Bot reply"), __openclaw: { senderIdentity: { senderKind: "bot" } } },
    user("[cron:abc] Scheduled task"), assistant("Automation output"), user("Human reply")];
  messages.forEach((message, i) => {
    db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run("s", i + 1, JSON.stringify(event(`m${i}`, message)), 1000 + i);
    db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run("s", i, i + 1, i);
  });
  db.close();
  const options = { agentId: "main", databasePath, storePath: join(root, "unblock-memory.sqlite"), config: cfg() };
  const mock = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state: [state] } = JSON.parse(String(init.body));
    assert.ok(!JSON.stringify(state).includes("INTERNAL_"), "tool payloads, system text and hidden reasoning never reach the decision model");
    if (state.target.text === "Fast reply") assert.ok(state.history.some((m: { text: string }) => m.text === "Progress"));
    return Response.json({ answers: {} });
  });
  assert.deepEqual(await runInsideOut({ ...options, config: resolveConfig({}) }), { status: "disabled" });
  assert.ok(!existsSync(options.storePath));
  const failed = await runInsideOut(options);
  assert.equal("failed" in failed && failed.failed, 2);
  assert.ok(reportInsideOut(options.storePath).every(r => r.joy === null && typeof r.error === "string"));
  const cooling = await runInsideOut(options);
  assert.equal("sources" in cooling && cooling.sources, 0, "unchanged failed sources also skip payloads during cooldown");
  assert.equal(mock.mock.callCount(), 2, "failed jobs cool down so they do not starve backfill");
  mock.mock.mockImplementation(async () => Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) }));
  await runInsideOut({ ...options, retry: true });
  assert.ok(reportInsideOut(options.storePath).every(r => r.error === null && r.joy === 0.4));
  assert.equal(reportInsideOut(options.storePath, { summary: true })[0]?.interactions, 2);

  const writer = new DatabaseSync(databasePath);
  writer.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run("s", 99, JSON.stringify(event("later", user("Later follow-up"))), 99000);
  writer.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run("s", 99, 99, 99);
  writer.close();
  mock.mock.mockImplementation(async () => Response.json({ answers: {} }));
  await runInsideOut(options);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600_001);
  mock.mock.mockImplementation(async () => Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) }));
  const retried = await runInsideOut(options);
  assert.equal("reviewed" in retried && retried.reviewed, 1, "due failures retry even when the source has not changed");
  assert.ok(reportInsideOut(options.storePath).every(r => r.error === null));
});

test("bounded passes discover new replies before retries and leave oversized failures for explicit retry", async t => {
  const root = await tempDir(t, "inside-out-forward-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  for (const sessionId of ["one", "two"]) insertSession(db, { sessionId, chatType: "direct" });
  const append = (sessionId: string, seq: number, message: unknown) => {
    db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run(sessionId, seq,
      JSON.stringify(event(`${sessionId}-${seq}`, message)), seq * 1000);
    db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run(sessionId, seq - 1, seq, seq - 1);
  };
  t.after(() => db.close());
  append("one", 1, assistant("Answer"));
  const longReply = "x".repeat(75000);
  append("one", 2, user(longReply));
  append("one", 3, user("Temporary failure"));
  append("two", 1, assistant("Other answer"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const targets: string[] = [];
  let unavailable = true;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const target = JSON.parse(String(init.body)).state[0].target.text;
    targets.push(target);
    return Response.json({ answers: unavailable ? {} : Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  const options = { agentId: "main", databasePath, storePath: join(root, "unblock-memory.sqlite"),
    config: cfg({ maxInteractions: 2, maxContextTokens: 256 }) };
  const first = await runInsideOut(options);
  assert.equal("failed" in first && first.failed, 2);
  const oversizedAt = reportInsideOut(options.storePath).find(r => r.message_id === "one-2")?.reviewed_at;
  now += 86400_000;
  unavailable = false;
  targets.length = 0;
  append("one", 4, user("New reply"));
  append("two", 2, user("Other new reply"));
  const next = await runInsideOut(options);
  assert.equal("reviewed" in next && next.reviewed, 2);
  assert.deepEqual(targets, ["New reply", "Other new reply"], "new work across sessions wins over old failures");
  targets.length = 0;
  now += 86400_000;
  await runInsideOut(options);
  assert.deepEqual(targets, ["Temporary failure"], "remaining capacity retries transient failures only");
  assert.equal(reportInsideOut(options.storePath).find(r => r.message_id === "one-2")?.reviewed_at, oversizedAt);
  const unchanged = await runInsideOut(options);
  assert.equal("sources" in unchanged && unchanged.sources, 0, "permanent budget failures do not trigger transcript reads");
  targets.length = 0;
  await runInsideOut({ ...options, retry: true, config: cfg() });
  assert.deepEqual(targets, [longReply], "the default budget retries long replies whole without repeating successes");
  assert.ok(reportInsideOut(options.storePath).every(r => r.error === null), "explicit retry can reconsider budget failures");
});

test("an unavailable failed copy does not reset the live transcript checkpoint", async t => {
  const root = await tempDir(t, "inside-out-siblings-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "s", chatType: "direct" });
  const append = (seq: number, message: unknown) => {
    db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run("s", seq, JSON.stringify(event(`live-${seq}`, message)), seq * 1000);
    db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run("s", seq - 1, seq, seq - 1);
  };
  t.after(() => db.close());
  append(1, assistant("Live answer")); append(2, user("Thanks"));
  const oldPath = join(sessionsDir, "s.jsonl.reset.old");
  await writeFile(oldPath, [{ type: "session", id: "s" }, event("old-a", assistant("Old answer")),
    event("old-b", user("Old failed reply"))].map(e => JSON.stringify(e)).join("\n"));
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => Response.json({
    answers: JSON.parse(String(init.body)).state[0].target.text === "Old failed reply" ? {}
      : Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])),
  }));
  const options = { agentId: "main", databasePath, sessionsDir, storePath: join(root, "unblock-memory.sqlite"),
    config: cfg({ maxContextTokens: 256 }) };
  await runInsideOut(options);
  await rename(oldPath, `${oldPath}.tmp`);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 86400_000);
  append(3, user("Latest reply"));
  await runInsideOut(options);
  const unchanged = await runInsideOut(options);
  assert.equal("sources" in unchanged && unchanged.sources, 0, "failure in a missing copy cannot reopen a healthy source");
  assert.equal(reportInsideOut(options.storePath).filter(r => r.error === null).length, 2);
});

test("single-session file passes ignore unrelated corruption and preserve legacy header identities", async t => {
  const root = await tempDir(t, "inside-out-file-scope-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const events = [{ type: "session", id: "selected" }, event("a", assistant("Answer")), event("b", user("Thanks"))];
  await writeFile(join(sessionsDir, "selected.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
  await writeFile(join(sessionsDir, "legacy-name.jsonl"), [{ type: "session", id: "selected" },
    event("c", assistant("Another answer")), event("d", user("Legacy thanks"))].map(e => JSON.stringify(e)).join("\n"));
  await writeFile(join(sessionsDir, "legacy-compressed.jsonl.zst"), zstdCompressSync(Buffer.from([
    { type: "session", id: "selected" }, event("e", assistant("Archived answer")), event("f", user("Archive thanks")),
  ].map(e => JSON.stringify(e)).join("\n"))));
  await writeFile(join(sessionsDir, "unrelated.jsonl"), "invalid JSON");
  await writeFile(join(sessionsDir, "unrelated-compressed.jsonl.zst"), Buffer.from("invalid zstd"));
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) }));
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg(), sessionId: "selected" };
  const first = await runInsideOut(options);
  assert.deepEqual("errors" in first && first.errors, [], "an unrelated malformed file cannot fail the canary");
  assert.equal("reviewed" in first && first.reviewed, 3);
  const unchanged = await runInsideOut(options);
  assert.deepEqual("errors" in unchanged && unchanged.errors, []);
  assert.equal("sources" in unchanged && unchanged.sources, 0);
  assert.equal(mock.mock.callCount(), 3);
});

test("Inside Out validates payload.model without aborting and stores the requested alias for baseline continuity", async t => {
  const root = await tempDir(t, "inside-out-model-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  await writeFile(join(sessionsDir, "s.jsonl"), [
    { type: "session", id: "s" },
    event("a1", assistant("Answer")), event("u1", user("Snapshot reply")),
    event("a2", assistant("Answer 2")), event("u2", user("Bad model reply")),
  ].map(e => JSON.stringify(e)).join("\n"));
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const target = JSON.parse(String(init.body)).state[0].target.text;
    return Response.json({
      model: target === "Bad model reply" ? { unexpected: true } : "liquid/d1.2-ultra-20261116",
      answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])),
    });
  });
  const storePath = join(root, "unblock-memory.sqlite");
  const result = await runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg() });
  assert.equal("reviewed" in result && result.reviewed, 1);
  assert.equal("failed" in result && result.failed, 1);
  const rows = reportInsideOut(storePath);
  const good = rows.find(r => r.message_id === "u1");
  const bad = rows.find(r => r.message_id === "u2");
  assert.equal(good?.model, "liquid/d1.2-ultra");
  assert.equal(good?.error, null);
  assert.match(String(bad?.error), /unexpected model/);

  // Switching to a different endpoint under the same model alias must not reuse checkpoints or pool rubrics.
  const alt = await runInsideOut({
    agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath,
    config: resolveConfig({
      decisionModel: { endpoint: "https://alt.example/v1/decisions", model: "liquid/d1.2-ultra", apiKey: "alt-key", timeoutMs: 1000 },
      insideOut: { enabled: true, intervalMinutes: 0, maxInteractions: 100 },
    }),
  });
  assert.equal("reviewed" in alt && alt.reviewed, 1);
  assert.equal("failed" in alt && alt.failed, 1);
  const allRows = reportInsideOut(storePath);
  const u1Rows = allRows.filter(r => r.message_id === "u1");
  assert.equal(u1Rows.length, 2);
  assert.notEqual(u1Rows[0]?.rubric, u1Rows[1]?.rubric);
  assert.ok(u1Rows.every(r => r.model === "liquid/d1.2-ultra"));
});

test("purging a person during in-flight retry grading cannot resurrect grades or dispatch remaining purged retries", async t => {
  const root = await tempDir(t, "inside-out-purge-race-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const storePath = join(root, "unblock-memory.sqlite");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const person = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U111", displayName: "Bek" }).person.id;
  const reply = (text: string) => ({
    ...user(text, "U111"),
    __openclaw: { senderId: "U111", senderIdentity: { senderKind: "human", id: "U111", pluginId: "slack", accountId: "default" } },
  });
  await writeFile(join(sessionsDir, "s.jsonl"), [
    { type: "session", id: "s" },
    event("a1", assistant("Answer 1")),
    event("r1", reply("First failed reply")),
    event("a2", assistant("Answer 2")),
    event("r2", reply("Second failed reply")),
  ].map(e => JSON.stringify(e)).join("\n"));

  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg() };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ answers: {} }));
  const failed = await runInsideOut(options);
  assert.equal("failed" in failed && failed.failed, 2);
  assert.equal(fetchMock.mock.callCount(), 2);

  let retryFetches = 0;
  fetchMock.mock.mockImplementation(async () => {
    retryFetches++;
    // Operator purges this person while retry #1 is in flight.
    if (retryFetches === 1) {
      const purged = purgeInsideOutPerson(storePath, person, { grades: true });
      assert.equal(purged.grades, 2);
    }
    return Response.json({
      model: "liquid/d1.2-ultra-20261116",
      answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.9 }])),
    });
  });

  const retried = await runInsideOut({ ...options, retry: true });
  assert.equal(retryFetches, 1, "rechecking retry eligibility skips remaining purged rows before calling the decision model");
  assert.equal("reviewed" in retried && retried.reviewed, 0, "fenced tombstone write does not report a revived grade");
  assert.equal("failed" in retried && retried.failed, 0);

  const rows = reportInsideOut(storePath);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.error === "Purged by operator" && row.person_id === null && emotions.every(e => row[e] === null)),
    "in-flight retry result cannot overwrite purge tombstones");
  assert.deepEqual(reportInsideOutBaselines(storePath, { personId: person }), []);

  await runInsideOut({ ...options, retry: true });
  assert.equal(retryFetches, 1, "subsequent retries still never dispatch purged rows");
});

test("repeated gateway_start clears prior timers and guards tick/refresh after gateway_stop", async t => {
  const active = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  let cleared = 0;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  t.after(() => {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  });
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const id = nextId++;
    active.set(id, { fn, ms: Number(ms ?? 0) });
    return { id, unref() { return this; } } as unknown as NodeJS.Timeout;
  }) as typeof globalThis.setInterval;
  globalThis.clearInterval = ((handle?: NodeJS.Timeout) => {
    const id = (handle as unknown as { id?: number } | undefined)?.id;
    if (id !== undefined && active.delete(id)) cleared++;
  }) as typeof globalThis.clearInterval;

  const hooks: Record<string, () => void | Promise<void>> = {};
  const warnings: string[] = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Should not call fetch after gateway_stop");
  });
  const api = {
    config: { agents: { list: [] } },
    registrationMode: "full",
    registerCli: () => {},
    on: (name: string, fn: () => void | Promise<void>) => { hooks[name] = fn; },
    logger: { warn: (msg: string) => warnings.push(msg) },
  } as unknown as OpenClawPluginApi;

  registerInsideOut(api, resolveConfig({
    insideOut: { enabled: true, intervalMinutes: 5 },
    decisionModel: { enabled: true, apiKey: "fake" },
  }));

  hooks.gateway_start!();
  assert.equal(active.size, 2, "initial gateway_start arms baseline and review timers");
  assert.equal(cleared, 0);

  hooks.gateway_start!();
  assert.equal(active.size, 2, "second gateway_start replaces prior timers instead of orphaning them");
  assert.equal(cleared, 2);

  hooks.gateway_start!();
  assert.equal(active.size, 2, "third gateway_start still leaves only two active timers");
  assert.equal(cleared, 4);

  const callbacks = [...active.values()].map(entry => entry.fn);
  await hooks.gateway_stop!();
  assert.equal(active.size, 0, "gateway_stop clears all active timers");
  assert.equal(cleared, 6);

  // Invoking stale timer callbacks after abort must be a no-op.
  for (const callback of callbacks) callback();
  await new Promise(setImmediate);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.deepEqual(warnings, []);

  // Restarting after gateway_stop arms a fresh lifecycle cleanly.
  hooks.gateway_start!();
  assert.equal(active.size, 2);
  await hooks.gateway_stop!();
  assert.equal(active.size, 0);
});

const workRow = (storePath: string) => {
  if (!existsSync(storePath)) return undefined;
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='work_items'").get()) return undefined;
    return db.prepare("SELECT * FROM work_items WHERE kind=? AND scope=?").get(INSIDE_OUT_WORK_KIND, INSIDE_OUT_WORK_SCOPE);
  } finally { db.close(); }
};
async function eventually(predicate: () => unknown, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const graded = (noul: number) => Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul }])) });
async function oneReplySessions(sessionsDir: string) {
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(join(sessionsDir, "s.jsonl"), [
    { type: "session", id: "s" }, event("a1", assistant("Answer")), event("r1", user("Thanks, that helps")),
  ].map(e => JSON.stringify(e)).join("\n"));
}

test("hot replacement: two passes on one store contend through the fenced lease, so only one grades", async t => {
  const root = await tempDir(t, "inside-out-lease-"), sessionsDir = join(root, "sessions");
  await oneReplySessions(sessionsDir);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg() };
  let release!: (response: Response) => void, started!: () => void;
  const inflight = new Promise<Response>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  const fetchMock = t.mock.method(globalThis, "fetch", () => { started(); return inflight; });

  const old = runInsideOut({ ...options, owner: "gateway-old" });
  await ready;
  assert.equal(workRow(options.storePath)?.status, "running");
  // A second instance (hot-replaced plugin, second gateway) sharing the DB sees the live lease, not a process-local Set.
  assert.deepEqual(await runInsideOut({ ...options, owner: "gateway-new" }), { status: "skipped", reason: "already_running" });
  await assert.rejects(runInsideOut({ ...options, owner: "cli", manual: true }), /already running/,
    "an explicit CLI pass rejects cleanly while another process holds the lease");
  release(graded(0.7));
  const result = await old;
  assert.equal("reviewed" in result && result.reviewed, 1);
  assert.equal(fetchMock.mock.callCount(), 1, "at most one active pass graded");
  const row = workRow(options.storePath)!;
  assert.equal(row.status, "pending"); assert.equal(row.attempt, 1); assert.equal(row.owner, null); assert.equal(row.strikes, 0);
  assert.equal(reportInsideOut(options.storePath).length, 1);
});

test("a pass that lost its lease cannot publish a late errored grade over the reclaimer's successful grade", async t => {
  const root = await tempDir(t, "inside-out-fence-"), sessionsDir = join(root, "sessions");
  await oneReplySessions(sessionsDir);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg() };
  let release!: (response: Response) => void, started!: () => void;
  const inflight = new Promise<Response>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => {
    if (++calls === 1) { started(); return inflight; }
    return Promise.resolve(graded(0.8));
  });
  // The old pass stalls mid-inference without renewing (event-loop stall, suspended VM) until its lease expires.
  const old = runInsideOut({ ...options, owner: "stalled", leaseMs: 40, heartbeatMs: 60_000 });
  await ready;
  await new Promise(resolve => setTimeout(resolve, 80));
  const fresh = await runInsideOut({ ...options, owner: "replacement", manual: true });
  assert.equal("reviewed" in fresh && fresh.reviewed, 1);
  assert.equal(workRow(options.storePath)?.attempt, 2);
  release(Response.json({ answers: {} })); // late errored result from the stalled pass
  await assert.rejects(old, (error: Error) => error instanceof WorkFenceLostError);
  const rows = reportInsideOut(options.storePath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.error, null); assert.equal(rows[0]?.joy, 0.8);
  const row = workRow(options.storePath)!;
  assert.equal(row.status, "pending"); assert.equal(row.strikes, 0, "the reclaimer's commit clears the expiry strike");
});

test("an errored write never overwrites a successful grade even without a lease (e.g. a 0.16 writer)", async t => {
  const root = await tempDir(t, "inside-out-overwrite-"), sessionsDir = join(root, "sessions");
  await oneReplySessions(sessionsDir);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg() };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ answers: {} }));
  const failed = await runInsideOut(options);
  assert.equal("failed" in failed && failed.failed, 1);
  fetchMock.mock.mockImplementation(async () => {
    // An unfenced concurrent writer lands a successful grade while this retry is mid-inference.
    const other = new DatabaseSync(options.storePath);
    try {
      other.prepare(`UPDATE inside_out SET error=NULL,${emotions.map(e => `${e}=0.6`).join(",")}`).run();
    } finally { other.close(); }
    return Response.json({ answers: {} });
  });
  const retried = await runInsideOut({ ...options, retry: true, manual: true });
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.equal("failed" in retried && retried.failed, 0, "the errored write was rejected");
  const [row] = reportInsideOut(options.storePath);
  assert.equal(row?.error, null); assert.equal(row?.joy, 0.6);
});

function gatewayHarness(root: string) {
  const agentDir = join(root, "agents/main/agent");
  const hostConfig = { agents: { entries: { main: { agentDir, workspace: root } } } };
  const storePath = join(root, "agents/main/unblock-memory/unblock-memory.sqlite");
  const instance = () => {
    const hooks: Record<string, () => void | Promise<void>> = {};
    const warnings: string[] = [];
    const debug: string[] = [];
    const api = {
      config: hostConfig, registrationMode: "full", registerCli: () => {},
      on: (name: string, fn: () => void | Promise<void>) => { hooks[name] = fn; },
      logger: { warn: (msg: string) => warnings.push(msg), debug: (msg: string) => debug.push(msg) },
    } as unknown as OpenClawPluginApi;
    registerInsideOut(api, resolveConfig({ insideOut: { enabled: true, intervalMinutes: 5 },
      decisionModel: { enabled: true, apiKey: "fake", timeoutMs: 10_000 } }));
    return { start: () => hooks.gateway_start!(), stop: () => hooks.gateway_stop!(), warnings, debug };
  };
  return { agentDir, storePath, sessionsDir: join(root, "agents/main/sessions"), instance };
}

for (const unreadable of [false, true]) {
  test(`scheduled Inside Out logs only counts for cold sources (unreadable=${unreadable})`, async t => {
    const root = await tempDir(t, "inside-out-gateway-counts-");
    const previous = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = root;
    t.after(() => { if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous; });
    const harness = gatewayHarness(root);
    await mkdir(harness.agentDir, { recursive: true });
    using db = createEventsDatabase(join(harness.agentDir, "openclaw-agent.sqlite"));
    insertSession(db, { sessionId: "private-session-id", chatType: "direct" });
    db.exec("INSERT INTO session_transcript_cold_archives VALUES ('private-session-id','gen',0)");
    if (unreadable) {
      await mkdir(harness.sessionsDir, { recursive: true });
      await writeFile(join(harness.sessionsDir, "private-filename.jsonl"), "not-json{");
    }
    const gateway = harness.instance();
    gateway.start();
    try {
      await eventually(() => gateway.warnings.length || gateway.debug.length);
      const messages = unreadable ? gateway.warnings : gateway.debug;
      assert.deepEqual(unreadable ? gateway.debug : gateway.warnings, []);
      assert.equal(messages.length, 1);
      const { event_type, failedReviews, unreadableSources, oversizedSources, staleSources, coldSources } = JSON.parse(messages[0]!);
      assert.equal(event_type, unreadable ? "inside_out_degraded" : "inside_out_deferred");
      assert.deepEqual([failedReviews, unreadableSources, oversizedSources, staleSources, coldSources], [0, Number(unreadable), 0, 0, 1]);
      assert.doesNotMatch(messages[0]!, /private-|sample=|export/i);
    } finally { await gateway.stop(); }
  });
}

test("scheduled gateway passes respect due_at: restarts and replacements inside the interval do not re-run", async t => {
  const root = await tempDir(t, "inside-out-gateway-due-");
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous; });
  const harness = gatewayHarness(root);
  await oneReplySessions(harness.sessionsDir);
  const fetchMock = t.mock.method(globalThis, "fetch", async () => graded(0.5));

  const first = harness.instance();
  first.start();
  await eventually(() => workRow(harness.storePath)?.status === "pending" && Number(workRow(harness.storePath)?.due_at) > Date.now());
  await first.stop();
  assert.equal(fetchMock.mock.callCount(), 1);
  const due = Number(workRow(harness.storePath)?.due_at);
  assert.ok(due > Date.now() + 4 * 60_000, "re-armed one interval out");

  // Append a reply so a re-run would be observable as another inference.
  await writeFile(join(harness.sessionsDir, "s.jsonl"), [
    { type: "session", id: "s" }, event("a1", assistant("Answer")), event("r1", user("Thanks, that helps")),
    event("a2", assistant("More")), event("r2", user("Great")),
  ].map(e => JSON.stringify(e)).join("\n"));
  first.start(); // same instance restarted
  const replacement = harness.instance(); // hot-replaced plugin instance on the same store
  replacement.start();
  await first.stop(); await replacement.stop();
  assert.equal(fetchMock.mock.callCount(), 1, "no pass re-ran inside intervalMinutes");
  assert.equal(Number(workRow(harness.storePath)?.due_at), due);
  assert.equal(workRow(harness.storePath)?.attempt, 1);
  assert.deepEqual([...first.warnings, ...replacement.warnings], []);
});

test("gateway_stop releases the lease synchronously: graceful stops add no strikes and the next start resumes", async t => {
  const root = await tempDir(t, "inside-out-gateway-stop-");
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous; });
  const harness = gatewayHarness(root);
  await oneReplySessions(harness.sessionsDir);
  let started = 0;
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    started++;
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  });
  const gateway = harness.instance();
  for (let i = 1; i <= 3; i++) {
    gateway.start();
    await eventually(() => started === i);
    assert.equal(workRow(harness.storePath)?.status, "running");
    await gateway.stop();
    const row = workRow(harness.storePath)!;
    assert.equal(row.status, "pending", `stop ${i} released the lease`);
    assert.equal(row.owner, null); assert.equal(row.lease_until, 0);
    assert.equal(row.strikes, 0, `graceful stop ${i} adds no strikes`);
    assert.equal(row.attempt, 2 * i, "claim and interruptOwner each bump attempt, fencing out the stopped worker");
    assert.equal(row.due_at, 0, "an interrupted pass stays due so the next start resumes it");
  }
  assert.deepEqual(reportInsideOut(harness.storePath), [], "aborted inference never writes a grade");
  assert.deepEqual(gateway.warnings, []);
});

test("scheduled cadence is measured from pass start, so a slow pass still runs once per interval", async t => {
  const root = await tempDir(t, "inside-out-cadence-"), sessionsDir = join(root, "sessions");
  await oneReplySessions(sessionsDir);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg({ intervalMinutes: 5 }) };
  const delayMs = 250;
  let firstFetchAt = 0;
  t.mock.method(globalThis, "fetch", async () => {
    firstFetchAt ||= Date.now();
    await new Promise(resolve => setTimeout(resolve, delayMs));
    return graded(0.6);
  });
  const before = Date.now();
  const result = await runInsideOut({ ...options, owner: "gateway" });
  const finished = Date.now();
  assert.equal("reviewed" in result && result.reviewed, 1);
  const row = workRow(options.storePath)!;
  assert.equal(row.status, "pending");
  const startedAt = Number(row.due_at) - 5 * 60_000;
  assert.ok(startedAt >= before && startedAt <= firstFetchAt,
    `due_at re-arms from pass start (${startedAt}), not after the ${delayMs}ms pass finished (${finished})`);
  assert.ok(finished - startedAt >= delayMs, "the pass itself took non-zero time");
});

test("a manual pass keeps the row's due_at as of commit, even if the schedule moved mid-pass", async t => {
  const root = await tempDir(t, "inside-out-manual-due-"), sessionsDir = join(root, "sessions");
  await oneReplySessions(sessionsDir);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg({ intervalMinutes: 5 }) };
  const sentinel = 4_102_444_800_000; // 2100-01-01: clearly distinct from any pre-claim value.
  let release!: (response: Response) => void, started!: () => void;
  const inflight = new Promise<Response>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", () => { started(); return inflight; });
  const pass = runInsideOut({ ...options, owner: "cli", manual: true });
  await ready;
  assert.equal(workRow(options.storePath)?.status, "running");
  // Another writer (e.g. the gateway's schedule) moves the due time while the manual pass is in flight.
  const other = new DatabaseSync(options.storePath);
  try {
    other.exec("PRAGMA busy_timeout=2000");
    other.prepare("UPDATE work_items SET due_at=? WHERE kind=? AND scope=?").run(sentinel, INSIDE_OUT_WORK_KIND, INSIDE_OUT_WORK_SCOPE);
  } finally { other.close(); }
  release(graded(0.6));
  const result = await pass;
  assert.equal("reviewed" in result && result.reviewed, 1);
  const row = workRow(options.storePath)!;
  assert.equal(row.status, "pending", "a manual commit re-arms the schedule rather than completing it");
  assert.equal(Number(row.due_at), sentinel, "the due time is read inside the commit transaction, not before claim");
});

test("interruptInsideOut is a synchronous no-op for owners without an active pass", () => {
  assert.equal(interruptInsideOut("nobody"), 0);
});

test("intensity piggybacks on the presence call: mixed joy+grief keeps its weight, and missing or malformed answers stay unknown", async t => {
  const root = await tempDir(t, "inside-out-intensity-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const replies = ["Mixed", "Routine", "Missing", "Malformed"];
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" },
    ...replies.flatMap((text, i) => [event(`a${i}`, assistant(`Answer ${i}`)), event(`u${i}`, user(text))])]
    .map(e => JSON.stringify(e)).join("\n"));
  const score = (probabilities: number[]) => ({ type: "score", confidence: Math.max(...probabilities),
    score: probabilities.reduce((sum, p, i) => sum + i * p, 0),
    probabilities: Object.fromEntries(probabilities.map((p, i) => [String(i), p])) });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    calls++;
    const request = JSON.parse(String(init.body)), target = request.state[0].target.text as string;
    assert.equal(request.questions.intensity.type, "score");
    assert.equal(request.questions.intensity.criteria.length, 4, "anchored 0..3 levels");
    const presence = (values: Record<string, number>) => Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: values[e] ?? 0.05 }]));
    const answers = {
      // Graduation the week of a funeral: strong joy and strong sadness net to ~0 valence, but the moment is a 3.
      Mixed: { ...presence({ joy: 0.9, sadness: 0.9 }), intensity: score([0, 0, 0.1, 0.9]) },
      Routine: { ...presence({}), intensity: score([0.9, 0.1, 0, 0]) },
      Missing: presence({ joy: 0.6 }),
      Malformed: { ...presence({ anger: 0.7 }), intensity: { type: "score", score: 7, confidence: 1, probabilities: { 0: 1 } } },
    }[target];
    return Response.json({ answers });
  });
  const storePath = join(root, "unblock-memory.sqlite");
  const result = await runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg() });
  assert.equal("reviewed" in result && result.reviewed, 4, "a missing or malformed intensity never fails the presence grade");
  assert.equal(calls, 4, "one decision request per reply");
  const rows = new Map(reportInsideOut(storePath).map(row => [row.message_id, row]));
  const mixed = rows.get("u0")!;
  assert.ok(Math.abs(Number(mixed.intensity) - 2.9) < 1e-9);
  assert.equal(mixed.valence, 0, "valence = joy - max(negatives) nets out");
  assert.equal(mixed.intensity_rubric, "emotion-intensity-v1");
  assert.match(String(mixed.rubric), /^emotion-presence-v2(@|$)/, "the presence rubric is unchanged, so 6-emotion history is not forked");
  assert.deepEqual(JSON.parse(String(mixed.intensity_probs_json)), { 0: 0, 1: 0, 2: 0.1, 3: 0.9 });
  assert.ok(Math.abs(Number(rows.get("u1")!.intensity) - 0.1) < 1e-9);
  for (const id of ["u2", "u3"]) {
    const row = rows.get(id)!;
    assert.equal(row.error, null);
    assert.equal(row.intensity, null, "unknown intensity is NULL, never 0");
    assert.equal(row.intensity_probs_json, null);
    assert.equal(row.intensity_rubric, null);
    assert.equal(typeof row.valence, "number");
  }
  assert.ok(Math.abs(Number(rows.get("u2")!.valence) - 0.55) < 1e-9);
  const [summary] = reportInsideOut(storePath, { summary: true });
  assert.equal(summary?.intensity_interactions, 2, "bucket intensity averages only rows that have one");
  assert.ok(Math.abs(Number(summary?.intensity) - 1.5) < 1e-9);
  const [exported] = reportInsideOut(storePath, { personal: true });
  assert.equal((exported?.personal_intensity as { status: string }).status, "unlinked_person");
  assert.equal((exported?.personal_intensity as { absoluteIntensity: number }).absoluteIntensity, mixed.intensity);
});

test("legacy Inside Out stores gain intensity columns additively: old grades keep NULL intensity and get derived valence", async t => {
  const root = await tempDir(t, "inside-out-legacy-intensity-"), storePath = join(root, "unblock-memory.sqlite");
  linkInsideOutPeople(storePath);
  const legacy = new DatabaseSync(storePath);
  // Downgrade to the previous release's table shape, before intensity and valence existed.
  for (const column of ["intensity", "intensity_probs_json", "intensity_rubric", "valence", "input_hash"]) legacy.exec(`ALTER TABLE inside_out DROP COLUMN ${column}`);
  assert.deepEqual(legacy.prepare("SELECT name FROM pragma_table_info('inside_out')").all().map(row => row.name).slice(-2), ["error", "person_id"]);
  const insert = legacy.prepare(`INSERT INTO inside_out VALUES (?,'emotion-presence-v2','s',?,'a','h','u','slack','s.jsonl',1,1,'m',0,?,?,?,?,?,?,?,NULL)`);
  insert.run("ok", "ok", 0.7, 0.1, 0.2, 0.4, 0, 0, null);
  insert.run("failed", "failed", null, null, null, null, null, null, "Decision model request failed");
  legacy.close();
  assert.equal(reportInsideOut(storePath, { summary: true })[0]?.interactions, 1, "read-only reports work before migration");
  assert.equal(linkInsideOutPeople(storePath).unlinked, 2);
  const rows = new Map(reportInsideOut(storePath).map(row => [row.interaction_id, row]));
  assert.ok(Math.abs(Number(rows.get("ok")!.valence) - 0.3) < 1e-9);
  assert.equal(rows.get("ok")!.intensity, null);
  assert.equal(rows.get("ok")!.joy, 0.7, "existing probabilities are untouched");
  assert.equal(rows.get("failed")!.valence, null);
  linkInsideOutPeople(storePath);
  assert.ok(Math.abs(Number(reportInsideOut(storePath).find(row => row.interaction_id === "ok")?.valence) - 0.3) < 1e-9, "the migration is idempotent");
});

test("upgraded grades with unchanged source checkpoints are reconciled once without reviving purge tombstones", async t => {
  const sessionsDir = await tempDir(t, "inside-out-legacy-reconcile-");
  const storePath = join(sessionsDir, "unblock-memory.sqlite");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const erased = people.upsertIdentity({ provider: "local", accountScope: "default", externalId: "erased" }).person.id;
  await writeFile(join(sessionsDir, "s.jsonl"), [
    event("a", assistant("Answer")), event("erase", user("Purged reply", "erased")), event("keep", user("Current reply")),
  ].map(e => JSON.stringify(e)).join("\n"));
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(String(init.body));
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  const options = { agentId: "main", databasePath: join(sessionsDir, "absent.sqlite"), sessionsDir, storePath, config: cfg() };
  await runInsideOut(options);
  assert.equal(requests.length, 2);
  assert.equal(purgeInsideOutPerson(storePath, erased, { grades: true }).grades, 1);
  using db = new DatabaseSync(storePath);
  if (db.prepare("SELECT 1 FROM pragma_table_info('inside_out_checkpoints') WHERE name='needs_reconcile'").get()) {
    db.exec("ALTER TABLE inside_out_checkpoints DROP COLUMN needs_reconcile");
  }
  db.exec("ALTER TABLE inside_out DROP COLUMN input_hash; UPDATE inside_out SET joy=0.1 WHERE message_id='keep'");
  // The old schema retained the unchanged checkpoint but no proof of the graded input.
  requests.length = 0;
  await runInsideOut(options);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /Current reply/);
  assert.doesNotMatch(requests[0]!, /Purged reply/);
  assert.deepEqual(Object.fromEntries(reportInsideOut(storePath).map(row => [String(row.message_id), row.joy])),
    { keep: 0.4, erase: null });
  const unchanged = await runInsideOut(options);
  assert.equal("sources" in unchanged && unchanged.sources, 0, "the upgrade reconciles once");
  assert.equal(requests.length, 1);
});

test("Inside Out grades exactly the human text Captain's Log sees: runtime framing is stripped, synthetic turns are skipped", async t => {
  const root = await tempDir(t, "inside-out-synthetic-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "s", chatType: "channel" });
  const internal = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nPRIVATE_RUNTIME_CONTEXT\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
  const messages = [user("Q"), assistant("Deployed."),
    user(`Thanks, the deploy worked!\n\n${internal}`), assistant("Great."),
    user("[Queued messages while agent was busy]\nAlso, the dashboard looks right."), assistant("Noted."),
    { ...user("Hidden carrier text"), display: false }, assistant("Ok."),
    user("A new session was started via /new or /reset. Greet the user."), assistant("Hi!"),
    user("Human follow-up")];
  messages.forEach((message, i) => {
    db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run("s", i + 1, JSON.stringify(event(`m${i}`, message)), 1000 + i);
    db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run("s", i, i + 1, i);
  });
  db.close();
  const targets: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state: [state] } = JSON.parse(String(init.body));
    assert.doesNotMatch(JSON.stringify(state), /PRIVATE_RUNTIME_CONTEXT|Queued messages|Hidden carrier/u);
    targets.push(state.target.text);
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  await runInsideOut({ agentId: "main", databasePath, storePath: join(root, "unblock-memory.sqlite"), config: cfg() });
  assert.deepEqual([...new Set(targets)], ["Thanks, the deploy worked!", "Also, the dashboard looks right.", "Human follow-up"]);
});

test("purged replies stay tombstoned across endpoint/rubric changes: never re-sent as targets or history", async t => {
  const root = await tempDir(t, "inside-out-purge-rubric-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const storePath = join(root, "unblock-memory.sqlite");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const person = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U111", displayName: "Bek" }).person.id;
  const reply = (text: string) => ({ ...user(text, "U111"),
    __openclaw: { senderId: "U111", senderIdentity: { senderKind: "human", id: "U111", pluginId: "slack", accountId: "default" } } });
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" },
    event("a1", assistant("Answer 1")), event("r1", reply("PURGED_SECRET reply")),
  ].map(e => JSON.stringify(e)).join("\n"));
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg() };
  await runInsideOut(options);
  assert.equal(bodies.length, 1);
  assert.equal(purgeInsideOutPerson(storePath, person, { grades: true }).grades, 1);
  // A later reply whose history would include the purged message, then a switch to a new endpoint (new rubric).
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" },
    event("a1", assistant("Answer 1")), event("r1", reply("PURGED_SECRET reply")),
    event("a2", assistant("Answer 2")), event("r2", reply("Fresh reply")),
  ].map(e => JSON.stringify(e)).join("\n"));
  bodies.length = 0;
  const alt = resolveConfig({ decisionModel: { endpoint: "https://alt.example/v1/decisions", apiKey: "alt", timeoutMs: 1000 },
    insideOut: { enabled: true, intervalMinutes: 0 } });
  await runInsideOut({ ...options, config: alt, manual: true });
  assert.equal(bodies.length, 1, "only the fresh reply is graded under the new rubric");
  assert.ok(bodies[0]!.includes("Fresh reply"));
  assert.ok(!bodies.some(body => body.includes("PURGED_SECRET")), "the purged reply never reaches the model, even as context");
});

test("an in-flight purge blocks a new rubric write and removes the retained reply from later requests", async t => {
  const root = await tempDir(t, "inside-out-purge-in-flight-");
  const storePath = join(root, "unblock-memory.sqlite"), transcript = join(root, "s.jsonl");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const person = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U111", displayName: "Operator" }).person.id;
  const erased = { ...user("Erased reply", "U111"), __openclaw: {
    senderId: "U111", senderIdentity: { senderKind: "human", id: "U111", pluginId: "slack", accountId: "default" },
  } };
  const initial = [{ type: "session", id: "s" }, event("a1", assistant("First answer")), event("r1", erased)];
  const write = (...events: unknown[]) => writeFile(transcript, events.map(row => JSON.stringify(row)).join("\n"));
  await write(...initial);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir: root, storePath, config: cfg() };
  const answers = Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }]));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ answers }));
  const seeded = await runInsideOut(options);
  assert.equal("reviewed" in seeded && seeded.reviewed, 1);
  fetch.mock.restore();
  await write(...initial, event("a2", assistant("Second answer")), event("r2", user("Unrelated follow-up")));
  const requests: { target: { text: string }; history: { text: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).state[0]);
    if (requests.length === 1) assert.equal(purgeInsideOutPerson(storePath, person, { grades: true }).grades, 1);
    return Response.json({ answers });
  });
  const alternate = resolveConfig({ decisionModel: { endpoint: "https://alt.example/v1/decisions", apiKey: "fake", timeoutMs: 1000 },
    insideOut: { enabled: true, intervalMinutes: 0 } });
  await runInsideOut({ ...options, config: alternate, manual: true });
  assert.deepEqual(requests.map(request => request.target.text), ["Erased reply", "Unrelated follow-up"]);
  using db = new DatabaseSync(storePath, { readOnly: true });
  assert.deepEqual({
    erasedGrades: db.prepare("SELECT joy FROM inside_out WHERE message_id='r1'").all().map(row => row.joy),
    erasedHistory: requests[1]!.history.some(message => message.text === "Erased reply"),
  }, { erasedGrades: [null], erasedHistory: false });
});

test("insideOut limits are configurable: maxInteractions 0 is unlimited and context has no hardcoded ceiling", async t => {
  const resolved = cfg({ maxInteractions: 0, maxContextTokens: 200_000 }).insideOut;
  assert.equal(resolved.maxInteractions, 0);
  assert.equal(resolved.maxContextTokens, 200_000);
  assert.equal(cfg({ maxInteractions: 50_000 }).insideOut.maxInteractions, 50_000);
  const root = await tempDir(t, "inside-out-unlimited-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" },
    ...[1, 2, 3].flatMap(i => [event(`a${i}`, assistant(`Answer ${i}`)), event(`r${i}`, user(`Reply ${i}`))]),
  ].map(e => JSON.stringify(e)).join("\n"));
  t.mock.method(globalThis, "fetch", async () => Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) }));
  const result = await runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg({ maxInteractions: 0 }) });
  assert.equal("reviewed" in result && result.reviewed, 3, "0 never reads as an exhausted budget");
});

test("legacy context failures without a recorded budget re-evaluate once and record it", async t => {
  const root = await tempDir(t, "inside-out-context-legacy-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" }, event("a", assistant("Answer")),
    event("r", user("y".repeat(100000)))].map(e => JSON.stringify(e)).join("\n"));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) }));
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg() };
  await runInsideOut(options);
  const db = new DatabaseSync(options.storePath);
  t.after(() => db.close());
  db.prepare("UPDATE inside_out SET error='Target reply and preceding assistant exceed context budget'").run();
  await runInsideOut({ ...options, manual: true });
  assert.equal(fetch.mock.callCount(), 0, "context failures are decided locally, never sent");
  const budget = cfg().insideOut.maxContextTokens;
  assert.equal(db.prepare("SELECT error FROM inside_out").get()?.error,
    `Target reply and preceding assistant exceed context budget (${budget} tokens)`, "the legacy row now records its budget");
});

test("insideOut lease and heartbeat timing accept config overrides", () => {
  const defaults = cfg().insideOut;
  assert.equal(defaults.leaseMs, 120_000);
  assert.equal(defaults.heartbeatMs, 20_000);
  assert.deepEqual([cfg({ leaseMs: 600_000, heartbeatMs: 30_000 }).insideOut.leaseMs, cfg({ leaseMs: 600_000, heartbeatMs: 30_000 }).insideOut.heartbeatMs], [600_000, 30_000]);
  assert.equal(cfg({ leaseMs: 60 }).insideOut.heartbeatMs, 10, "an unset heartbeat follows the lease");
  assert.throws(() => cfg({ leaseMs: 1000, heartbeatMs: 1000 }), /heartbeatMs must be shorter/u);
});

test("insideOut rejects an explicit null leaseMs/heartbeatMs (only an omitted key takes the default)", () => {
  assert.throws(() => cfg({ leaseMs: null }), /insideOut.leaseMs/u);
  assert.throws(() => cfg({ heartbeatMs: null }), /insideOut.heartbeatMs/u);
  assert.throws(() => cfg({ intervalMinutes: null }), /insideOut.intervalMinutes/u);
  assert.equal(cfg({ leaseMs: undefined }).insideOut.leaseMs, 120_000);
  assert.equal(cfg({ heartbeatMs: undefined }).insideOut.heartbeatMs, 20_000);
});

test("insideOut interval and baseline floors stay, but the former 10080 / 10000 ceilings are lifted", () => {
  const wide = cfg({ intervalMinutes: 525_600, baselineMinInteractions: 50_000, leaseMs: 600_000, heartbeatMs: 60_000 }).insideOut;
  assert.deepEqual([wide.intervalMinutes, wide.baselineMinInteractions, wide.leaseMs, wide.heartbeatMs], [525_600, 50_000, 600_000, 60_000]);
  assert.throws(() => cfg({ baselineMinInteractions: 0 }), /insideOut.baselineMinInteractions/u);
  assert.throws(() => cfg({ intervalMinutes: -1 }), /insideOut.intervalMinutes/u);
  assert.throws(() => cfg({ intervalMinutes: Math.floor(Number.MAX_SAFE_INTEGER / 60_000) + 1 }), /insideOut.intervalMinutes/u,
    "the interval still converts to safe milliseconds");
});

test("a configured insideOut.leaseMs sets the live work lease", async t => {
  const root = await tempDir(t, "inside-out-lease-config-"), sessionsDir = join(root, "sessions");
  await oneReplySessions(sessionsDir);
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config: cfg({ leaseMs: 3_600_000, heartbeatMs: 600_000 }) };
  let release!: (response: Response) => void, started!: () => void;
  const inflight = new Promise<Response>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", () => { started(); return inflight; });
  const before = Date.now();
  const pass = runInsideOut(options);
  await ready;
  const leaseUntil = Number(workRow(options.storePath)?.lease_until);
  assert.ok(leaseUntil >= before + 3_600_000 && leaseUntil <= Date.now() + 3_600_000, "the lease follows config");
  release(Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) }));
  await pass;
});

test("Inside Out sources prioritize live activity, then newest archives, then newest legacy files", async t => {
  const root = await tempDir(t, "inside-out-source-order-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const deleted = "dotted.id.jsonl.deleted.2026-12-08T12-00-00.123Z.0123456789abcdef0123456789abcdef.zst";
  for (const [name, mtime] of [[deleted, 50], ["z-old.jsonl", 100], ["a-new.jsonl", 200], ["b-new.jsonl", 200], ["published.jsonl", 300]] as const) {
    const path = join(sessionsDir, name);
    await writeFile(path, JSON.stringify({ type: "session", id: name }));
    await utimes(path, mtime, mtime);
  }
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  t.after(() => db.close());
  for (const id of ["active", "recent-a", "recent-b"]) insertSession(db, { sessionId: id, chatType: "direct" });
  db.exec(`UPDATE session_windows SET started_at=2000 WHERE session_id='active';
    UPDATE session_windows SET started_at=3000 WHERE session_id LIKE 'recent-%';
    INSERT INTO transcript_events VALUES ('active', 1, '{}', 4000);
    CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT, generation TEXT, archive_name TEXT,
      created_at INTEGER, archive_blob BLOB, encoding TEXT);
    INSERT INTO session_transcript_archives VALUES
      ('z', '', '1', 'old.jsonl', 1000, X'', 'identity'),
      ('a', '', '1', 'published.jsonl', 5000, X'', 'identity'),
      ('b', '', '1', 'b1.jsonl', 5000, X'', 'identity'),
      ('b', '', '2', 'b2.jsonl', 5000, X'', 'identity');`);
  const order = async () => {
    const sources: string[] = [], errors: string[] = [];
    for await (const reader of readInsideOutSources({ agentId: "main", databasePath, sessionsDir,
      classifyUserTurn: userTurnClassifier() }, errors)) sources.push(reader.source);
    assert.deepEqual(errors, []);
    return sources;
  };
  const remaining = ["live:recent-b", "live:recent-a", "archive:b:2", "archive:b:1", "archive:a:1", "archive:z:1",
    "file:b-new.jsonl", "file:a-new.jsonl", "file:z-old.jsonl", "file:" + deleted];
  assert.deepEqual(await order(), ["live:active", ...remaining], "legacy schemas use transcript activity");
  db.exec(`ALTER TABLE session_windows ADD COLUMN updated_at INTEGER;
    UPDATE session_windows SET updated_at=3500 WHERE session_id='active';
    UPDATE transcript_events SET created_at=1000 WHERE session_id='active';`);
  assert.deepEqual(await order(), ["live:active", ...remaining], "the session update can be newer than the transcript tail");
  db.exec(`ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER;
    UPDATE session_windows SET transcript_updated_at=4500 WHERE session_id='recent-a';`);
  assert.deepEqual(await order(), ["live:recent-a", "live:active", ...remaining.filter(source => source !== "live:recent-a")],
    "host appends can advance the transcript clock without updating the session entry");
});

test("live sources stream: only gradeable text turns are retained, with full-event ids and the true last sequence", async t => {
  const root = await tempDir(t, "inside-out-stream-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "big", chatType: "channel",
    message: { type: "message", id: "u1", message: { role: "user", content: "Can you run the import?", timestamp: 1000 } } });
  const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
  const blob = "x".repeat(2 * 1024 * 1024);
  const rows = [
    { type: "message", id: "t1", message: { role: "toolResult", content: [{ type: "text", text: blob }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }, { type: "image", data: blob }] } },
    { type: "custom", data: blob },
    { type: "message", id: "mirror", message: { role: "assistant", content: "Done.", openclawDeliveryMirror: { copy: blob } } },
    { type: "message", id: "system", message: { role: "user", content: `notice ${blob}`, provenance: { kind: "internal_system" } } },
    { type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "Thanks!" }, { type: "image", data: blob }],
      __openclaw: { senderId: "U1", upstreamUserText: blob, raw: { blob }, senderIdentity: { id: "U1", pluginId: "slack", extra: blob },
        transport: { channel: "slack", threadId: 7, payload: blob } } } },
  ];
  rows.forEach((event, i) => { insert.run(i + 2, JSON.stringify(event), 4000 + i); active.run(i + 1, i + 2, i + 1); });
  db.close();
  const errors: string[] = [];
  const sources = [];
  for await (const reader of readInsideOutSources({ agentId: "main", databasePath, classifyUserTurn: userTurnClassifier() }, errors)) sources.push(reader.read());
  assert.deepEqual(errors, []);
  const [source] = sources;
  assert.equal(source?.lastSeq, 7, "the checkpoint covers every streamed row, not just the retained ones");
  assert.deepEqual(source?.events.map(event => [event.seq, event.message?.role, event.message?.content]),
    // An internal-system user carrier resets history (as grading does for any provenance field), keeping no body.
    [[1, "user", "Can you run the import?"], [3, "assistant", "Done."], [6, undefined, undefined], [7, "user", "Thanks!"]]);
  assert.equal(source?.events[2]?.type, "reset");
  assert.ok(JSON.stringify(source?.events).length < 4096, "no raw tool/image/mirror/metadata payload is retained");
  // Ungraded mirrors and internal-system bodies are discarded during the visit; metadata keeps only graded fields.
  assert.deepEqual(source?.events[3]?.message?.__openclaw,
    { senderId: "U1", senderIdentity: { id: "U1", pluginId: "slack" }, transport: { channel: "slack", threadId: 7 } });
  // An ID-less event keeps the identity Inside Out and Captain's Log join on: the hash of the full event.
  assert.equal(source?.events[1]?.id, liveTranscriptMessageId({ eventJson: JSON.stringify(rows[1]), seq: 3, createdAt: 4001 }));
});

test("hidden host carriers in any field are discarded during the visit, leaving only a timestamped history reset", async t => {
  const root = await tempDir(t, "inside-out-carrier-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "big", chatType: "channel",
    message: { type: "message", id: "a0", message: { role: "assistant", content: "Ready.", timestamp: 1000 } } });
  const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
  const blob = "x".repeat(1024 * 1024);
  const rows = [
    { type: "message", id: "mp", message: { role: "user", content: `wake ${blob}`, timestamp: 2000, inputProvenance: { kind: "internal_system" } } },
    { type: "message", id: "ep", inputProvenance: { kind: "internal_system", sourceTool: "exec" }, message: { role: "user", content: `handoff ${blob}` } },
    { type: "message", id: "hd", display: false, message: { role: "user", content: `hidden ${blob}`, timestamp: 4000 } },
    { type: "message", id: "md", message: { role: "user", content: `hidden ${blob}`, display: false } },
    { type: "message", id: "ok", message: { role: "user", content: "NO_REPLY", display: false } },
    { type: "message", id: "u1", message: { role: "user", content: "Thanks!", timestamp: 6000 } },
  ];
  rows.forEach((event, i) => { insert.run(i + 2, JSON.stringify(event), 3000 + i); active.run(i + 1, i + 2, i + 1); });
  db.close();
  const read = async (syntheticInput?: SyntheticInputFilterConfig) => {
    const errors: string[] = [], sources = [];
    for await (const reader of readInsideOutSources({ agentId: "main", databasePath, classifyUserTurn: userTurnClassifier(syntheticInput) }, errors)) sources.push(reader.read());
    assert.deepEqual(errors, []);
    return sources[0]!;
  };
  const source = await read();
  assert.deepEqual(source.events.map(event => [event.id, event.type, event.message?.timestamp, event.message?.content]), [
    ["a0", "message", 1000, "Ready."],
    ["mp", "reset", 2000, undefined],
    ["ep", "reset", undefined, undefined],
    ["hd", "reset", 4000, undefined],
    ["md", "reset", undefined, undefined],
    // A bare control reply is skipped by grading without resetting history, so it is dropped, not turned into a reset.
    ["u1", "message", 6000, "Thanks!"],
  ]);
  assert.ok(source.events[2]?.timestamp, "an untimed carrier's reset still sorts by its event timestamp");
  assert.ok(JSON.stringify(source.events).length < 4096, "no hidden carrier body is retained");
  // The configured synthetic-input policy decides: with filtering disabled, grading would read the body, so it is kept.
  const unfiltered = await read({ enabled: false });
  assert.equal(unfiltered.events.filter(event => event.type === "reset").length, 0);
  assert.ok(String(unfiltered.events[1]?.message?.content).startsWith("wake "));
});

test("streaming applies grading's exact user-turn decision: cron carriers and configured prefixes retain 0 body chars", async t => {
  const root = await tempDir(t, "inside-out-decision-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "big", chatType: "channel",
    message: { type: "message", id: "a0", message: { role: "assistant", content: "Ready.", timestamp: 1000 } } });
  const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
  const blob = "x".repeat(1024 * 1024);
  const rows = [
    // Astra's triggers: a hidden cron-execution carrier (grading resets: cron tasks are never human evidence) ...
    { type: "message", id: "cron", display: false, message: { role: "user", content: blob, timestamp: 2000,
      inputProvenance: { kind: "internal_system", sourceTool: "cron_execution" } } },
    // ... and a configured `extraPrefixes` match (grading resets before reading the body).
    { type: "message", id: "prefix", message: { role: "user", content: `[[relay]] ${blob}`, timestamp: 3000 } },
    // A decorated prompt with no visible human text resets after grading tracks its thread.
    { type: "message", id: "ctx", message: { role: "user", content: `Context: ⟦openclaw:ctx⟧ ${blob}`, timestamp: 4000,
      __openclaw: { transport: { channel: "slack", threadId: "T9" } } } },
    { type: "message", id: "u1", message: { role: "user", content: "Thanks!", timestamp: 5000 } },
  ];
  rows.forEach((event, i) => { insert.run(i + 2, JSON.stringify(event), 3000 + i); active.run(i + 1, i + 2, i + 1); });
  db.close();
  const syntheticInput: SyntheticInputFilterConfig = { extraPrefixes: ["[[relay]]"] };
  const errors: string[] = [], sources = [];
  for await (const reader of readInsideOutSources({ agentId: "main", databasePath, classifyUserTurn: userTurnClassifier(syntheticInput) }, errors)) sources.push(reader.read());
  assert.deepEqual(errors, []);
  const source = sources[0]!;
  assert.deepEqual(source.events.map(event => [event.id, event.type, event.message?.timestamp, event.message?.content]), [
    ["a0", "message", 1000, "Ready."],
    ["cron", "reset", 2000, undefined],
    ["prefix", "reset", 3000, undefined],
    ["ctx", "reset", 4000, undefined],
    ["u1", "message", 5000, "Thanks!"],
  ]);
  assert.deepEqual(source.events[3]?.message?.__openclaw, { transport: { threadId: "T9" } },
    "a reset reached after thread tracking keeps only the thread id");
  const retained = JSON.stringify(source.events);
  assert.ok(!retained.includes("xxxx"), "no reset body chars are retained");
  assert.ok(retained.length < 2048);
  assert.equal(source.events.at(-1)?.[INSIDE_OUT_PRECLASSIFIED], true, "a kept turn is marked as already decided");
  assert.equal(JSON.stringify(source.events.at(-1)).includes("insideOutPreclassified"), false, "the mark never serializes");
  // Without the configured prefix, grading reads that body, so streaming keeps it too.
  const plain = [];
  for await (const reader of readInsideOutSources({ agentId: "main", databasePath, classifyUserTurn: userTurnClassifier() }, errors)) plain.push(reader.read());
  assert.equal(plain[0]!.events.find(event => event.id === "prefix")?.type, "message");
});

const CRON_PROVENANCE = [{ kind: "internal_system", sourceTool: "cron_execution" }, { kind: "internal_system", sourceTool: "cron" }];

test("a display:false cron carrier in message.provenance streams as a zero-body reset, exactly like inputProvenance", async t => {
  const root = await tempDir(t, "inside-out-provenance-");
  const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
  insertSession(db, { sessionId: "big", chatType: "channel",
    message: { type: "message", id: "a0", message: { role: "assistant", content: "Ready.", timestamp: 1000 } } });
  const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
  const blob = "x".repeat(1024 * 1024);
  const rows = [
    ...CRON_PROVENANCE.map((provenance, i) => ({ type: "message", id: `message-${provenance.sourceTool}`, display: false,
      message: { role: "user", content: blob, timestamp: 2000 + i, provenance } })),
    { type: "message", id: "input", display: false, message: { role: "user", content: blob, timestamp: 3000,
      inputProvenance: CRON_PROVENANCE[0] } },
    { type: "message", id: "event", display: false, inputProvenance: CRON_PROVENANCE[0],
      message: { role: "user", content: blob, timestamp: 3500 } },
    // A bare control reply stays a skip whatever carrier it rides on.
    { type: "message", id: "ok", display: false, message: { role: "user", content: "NO_REPLY", timestamp: 4000,
      provenance: CRON_PROVENANCE[0] } },
    { type: "message", id: "u1", message: { role: "user", content: "Thanks!", timestamp: 5000 } },
  ];
  rows.forEach((row, i) => { insert.run(i + 2, JSON.stringify(row), 3000 + i); active.run(i + 1, i + 2, i + 1); });
  db.close();
  const errors: string[] = [], sources = [];
  for await (const reader of readInsideOutSources({ agentId: "main", databasePath, classifyUserTurn: userTurnClassifier() }, errors)) sources.push(reader.read());
  assert.deepEqual(errors, []);
  assert.deepEqual(sources[0]!.events.map(e => [e.id, e.type, e.message?.timestamp, e.message?.content]), [
    ["a0", "message", 1000, "Ready."],
    ["message-cron_execution", "reset", 2000, undefined],
    ["message-cron", "reset", 2001, undefined],
    ["input", "reset", 3000, undefined],
    ["event", "reset", 3500, undefined],
    ["u1", "message", 5000, "Thanks!"],
  ]);
  assert.ok(!JSON.stringify(sources[0]!.events).includes("xxxx"), "no carrier body chars are retained");
});

/** Grades one raw JSONL file session (never pre-classified) and returns every decision request body. */
async function gradeFile(t: import("node:test").TestContext, events: unknown[], config = cfg()) {
  const root = await tempDir(t, "inside-out-file-"), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" }, ...events].map(e => JSON.stringify(e)).join("\n"));
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
  });
  await runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir,
    storePath: join(root, "unblock-memory.sqlite"), config });
  return bodies;
}

test("grading resets history on a display:false cron carrier in message.provenance, for either cron provenance shape", async t => {
  for (const provenance of CRON_PROVENANCE) {
    const bodies = await gradeFile(t, [event("a1", assistant("STALE_ANSWER before the cron run")),
      { type: "message", id: "cron", display: false, message: { ...user("Run the nightly digest"), provenance } },
      event("a2", assistant("Fresh answer")), event("u1", user("Thanks, that helps"))]);
    assert.equal(bodies.length, 1, `one human target (${provenance.sourceTool})`);
    assert.match(bodies[0]!, /Fresh answer/u);
    assert.doesNotMatch(bodies[0]!, /STALE_ANSWER|nightly digest/u, `the carrier reset history (${provenance.sourceTool})`);
  }
});

/**
 * Astra's conflicting carriers: an `external_user` in `message.inputProvenance` never masks a cron carrier riding in
 * `event.inputProvenance` or `message.provenance`.
 */
const MASKED_CRON = (body: string) => [
  ["event.inputProvenance", { type: "message", id: "cron", inputProvenance: CRON_PROVENANCE[0],
    message: { ...user(body), inputProvenance: { kind: "external_user" } } }],
  ["message.provenance", { type: "message", id: "cron",
    message: { ...user(body), inputProvenance: { kind: "external_user" }, provenance: CRON_PROVENANCE[0] } }],
] as const;

test("live streaming: a cron carrier in any provenance field resets with zero body, even behind an external_user", async t => {
  for (const [field, row] of MASKED_CRON("x".repeat(1024 * 1024))) {
    const root = await tempDir(t, "inside-out-masked-cron-");
    const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
    insertSession(db, { sessionId: "big", chatType: "channel",
      message: { type: "message", id: "a0", message: { role: "assistant", content: "Ready.", timestamp: 1000 } } });
    const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
    const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
    const timed = { ...row, message: { ...row.message, timestamp: 2000 } };
    [timed, { type: "message", id: "ok", message: { role: "user", content: "NO_REPLY", timestamp: 2500,
      inputProvenance: { kind: "external_user" }, provenance: CRON_PROVENANCE[0] } },
    { type: "message", id: "u1", message: { role: "user", content: "Thanks!", timestamp: 3000 } }]
      .forEach((event, i) => { insert.run(i + 2, JSON.stringify(event), 3000 + i); active.run(i + 1, i + 2, i + 1); });
    db.close();
    const errors: string[] = [], sources = [];
    for await (const reader of readInsideOutSources({ agentId: "main", databasePath, classifyUserTurn: userTurnClassifier() }, errors)) sources.push(reader.read());
    assert.deepEqual(errors, []);
    assert.deepEqual(sources[0]!.events.map(e => [e.id, e.type, e.message?.timestamp, e.message?.content]), [
      ["a0", "message", 1000, "Ready."], ["cron", "reset", 2000, undefined], ["u1", "message", 3000, "Thanks!"],
    ], `${field}: a reset (bare NO_REPLY stays a skip)`);
    assert.ok(!JSON.stringify(sources[0]!.events).includes("xxxx"), `${field}: no carrier body chars are retained`);
  }
});

test("file grading: a cron carrier in any provenance field resets history, even behind an external_user", async t => {
  for (const [field, row] of MASKED_CRON("CRON_TASK_BODY run the nightly digest")) {
    const bodies = await gradeFile(t, [event("a1", assistant("STALE_ANSWER before the cron run")), row,
      event("a2", assistant("Fresh answer")), event("u1", user("Thanks, that helps"))]);
    assert.equal(bodies.length, 1, `${field}: one human target`);
    assert.match(bodies[0]!, /Fresh answer/u);
    assert.doesNotMatch(bodies[0]!, /STALE_ANSWER|CRON_TASK_BODY/u, `${field}: the carrier reset history and was never graded`);
  }
});

test("archive grading: a cron carrier in any provenance field resets history, even behind an external_user", async t => {
  for (const [field, row] of MASKED_CRON("CRON_TASK_BODY run the nightly digest")) {
    const root = await tempDir(t, "inside-out-archive-cron-");
    const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
    db.exec(`CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT, generation INTEGER, archive_name TEXT,
      created_at INTEGER, archive_blob BLOB, encoding TEXT)`);
    const lines = [{ type: "session", id: "s" }, event("a1", assistant("STALE_ANSWER before the cron run")), row,
      event("a2", assistant("Fresh answer")), event("u1", user("Thanks, that helps"))].map(e => JSON.stringify(e)).join("\n");
    db.prepare("INSERT INTO session_transcript_archives VALUES ('s', 'agent:main:slack:channel:c1', 1, 's.jsonl', 1, ?, 'utf8')")
      .run(Buffer.from(lines));
    db.close();
    const bodies: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
    });
    await runInsideOut({ agentId: "main", databasePath, storePath: join(root, "unblock-memory.sqlite"), config: cfg() });
    t.mock.restoreAll();
    assert.equal(bodies.length, 1, `${field}: one human target`);
    assert.match(bodies[0]!, /Fresh answer/u);
    assert.doesNotMatch(bodies[0]!, /STALE_ANSWER|CRON_TASK_BODY/u, `${field}: the carrier reset history and was never graded`);
  }
});

test("a raw file turn with a JSON \"visible\": true field is still classified: display:false never grades as human text", async t => {
  const bodies = await gradeFile(t, [event("a1", assistant("Answer")),
    { type: "message", id: "forged", visible: true, display: false, message: user("HIDDEN_CARRIER_BODY pretending to be human") },
    event("a2", assistant("Second answer")), event("u1", user("Real human reply"))]);
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(bodies.join("\n"), /HIDDEN_CARRIER_BODY/u, "neither a target nor history");
  assert.match(bodies[0]!, /Real human reply/u);
});

/**
 * Astra's Round-7 #6: with only `intersession_subagent` enabled (`internal_context` off), a `display: false` flag must
 * never short-circuit the provenance check, wherever the `inter_session` carrier rides.
 */
const INTERSESSION_ONLY: SyntheticInputFilterConfig = { skipFamilies: ["intersession_subagent"] };
const HIDDEN_INTERSESSION = (body: string) => [
  ["message.inputProvenance", { type: "message", id: "handoff", display: false,
    message: { ...user(body), inputProvenance: { kind: "inter_session" } } }],
  ["message.provenance", { type: "message", id: "handoff", display: false,
    message: { ...user(body), provenance: { kind: "inter_session" } } }],
  ["event.inputProvenance", { type: "message", id: "handoff", display: false, inputProvenance: { kind: "inter_session" },
    message: user(body) }],
  ["message.display", { type: "message", id: "handoff",
    message: { ...user(body), display: false, inputProvenance: { kind: "inter_session" } } }],
] as const;

test("live streaming: a display:false inter_session carrier resets with zero body while internal_context is disabled", async t => {
  for (const [field, row] of HIDDEN_INTERSESSION(`INTERSESSION_BODY ${"x".repeat(1024 * 1024)}`)) {
    const root = await tempDir(t, "inside-out-hidden-intersession-");
    const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
    insertSession(db, { sessionId: "big", chatType: "channel",
      message: { type: "message", id: "a0", message: { role: "assistant", content: "Ready.", timestamp: 1000 } } });
    const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
    const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
    [{ ...row, message: { ...row.message, timestamp: 2000 } },
      { type: "message", id: "u1", message: { role: "user", content: "Thanks!", timestamp: 3000 } }]
      .forEach((event, i) => { insert.run(i + 2, JSON.stringify(event), 3000 + i); active.run(i + 1, i + 2, i + 1); });
    db.close();
    const errors: string[] = [], sources = [];
    for await (const reader of readInsideOutSources({ agentId: "main", databasePath,
      classifyUserTurn: userTurnClassifier(INTERSESSION_ONLY) }, errors)) sources.push(reader.read());
    assert.deepEqual(errors, []);
    assert.deepEqual(sources[0]!.events.map(e => [e.id, e.type, e.message?.timestamp, e.message?.content]), [
      ["a0", "message", 1000, "Ready."], ["handoff", "reset", 2000, undefined], ["u1", "message", 3000, "Thanks!"],
    ], `${field}: a reset`);
    assert.ok(!JSON.stringify(sources[0]!.events).includes("INTERSESSION_BODY"), `${field}: zero carrier body retained`);
  }
});

test("file grading: a display:false inter_session carrier resets history while internal_context is disabled", async t => {
  for (const [field, row] of HIDDEN_INTERSESSION("INTERSESSION_BODY relayed from the other session")) {
    const bodies = await gradeFile(t, [event("a1", assistant("STALE_ANSWER before the handoff")), row,
      event("a2", assistant("Fresh answer")), event("u1", user("Thanks, that helps"))],
    resolveConfig({ decisionModel: { apiKey: "fake", timeoutMs: 1000 }, insideOut: { enabled: true, intervalMinutes: 0 },
      syntheticInput: INTERSESSION_ONLY }));
    t.mock.restoreAll();
    assert.equal(bodies.length, 1, `${field}: one human target`);
    assert.match(bodies[0]!, /Fresh answer/u);
    assert.doesNotMatch(bodies[0]!, /STALE_ANSWER|INTERSESSION_BODY/u, `${field}: the carrier reset history and was never graded`);
  }
});

test("archive grading: a display:false inter_session carrier resets history while internal_context is disabled", async t => {
  for (const [field, row] of HIDDEN_INTERSESSION("INTERSESSION_BODY relayed from the other session")) {
    const root = await tempDir(t, "inside-out-archive-hidden-intersession-");
    const databasePath = join(root, "agent.sqlite"), db = createAgentDatabase(databasePath);
    db.exec(`CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT, generation INTEGER, archive_name TEXT,
      created_at INTEGER, archive_blob BLOB, encoding TEXT)`);
    const lines = [{ type: "session", id: "s" }, event("a1", assistant("STALE_ANSWER before the handoff")), row,
      event("a2", assistant("Fresh answer")), event("u1", user("Thanks, that helps"))].map(e => JSON.stringify(e)).join("\n");
    db.prepare("INSERT INTO session_transcript_archives VALUES ('s', 'agent:main:slack:channel:c1', 1, 's.jsonl', 1, ?, 'utf8')")
      .run(Buffer.from(lines));
    db.close();
    const bodies: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({ answers: Object.fromEntries(emotions.map(e => [e, { type: "noul", noul: 0.4 }])) });
    });
    await runInsideOut({ agentId: "main", databasePath, storePath: join(root, "unblock-memory.sqlite"),
      config: resolveConfig({ decisionModel: { apiKey: "fake", timeoutMs: 1000 }, insideOut: { enabled: true, intervalMinutes: 0 },
        syntheticInput: INTERSESSION_ONLY }) });
    t.mock.restoreAll();
    assert.equal(bodies.length, 1, `${field}: one human target`);
    assert.match(bodies[0]!, /Fresh answer/u);
    assert.doesNotMatch(bodies[0]!, /STALE_ANSWER|INTERSESSION_BODY/u, `${field}: the carrier reset history and was never graded`);
  }
});

test("insideOut.gradeConcurrency defaults to serial, accepts 0 as unlimited, and rejects invalid values", () => {
  assert.equal(cfg().insideOut.gradeConcurrency, 1);
  assert.equal(cfg({ gradeConcurrency: 0 }).insideOut.gradeConcurrency, 0);
  assert.equal(cfg({ gradeConcurrency: 8 }).insideOut.gradeConcurrency, 8);
  for (const gradeConcurrency of [-1, 1.5, null, "2"]) assert.throws(() => cfg({ gradeConcurrency }), /insideOut.gradeConcurrency/u);
});

async function manyReplySession(t: import("node:test").TestContext, prefix: string, count: number, senderId = "bek") {
  const root = await tempDir(t, prefix), sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const reply = (text: string) => ({ ...user(text, senderId),
    __openclaw: { senderId, senderIdentity: { senderKind: "human", id: senderId, pluginId: "slack", accountId: "default" } } });
  await writeFile(join(sessionsDir, "s.jsonl"), [{ type: "session", id: "s" },
    ...Array.from({ length: count }, (_, i) => [event(`a${i}`, assistant(`Answer ${i}`)), event(`r${i}`, reply(`Reply ${i}`))]).flat(),
  ].map(e => JSON.stringify(e)).join("\n"));
  return { root, sessionsDir, storePath: join(root, "unblock-memory.sqlite") };
}

test("gradeConcurrency > 1 overlaps grading calls while maxInteractions stays exact at dispatch", async t => {
  const { root, sessionsDir, storePath } = await manyReplySession(t, "inside-out-concurrency-", 6);
  let active = 0, peak = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const targets: string[] = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    targets.push(JSON.parse(String(init.body)).state[0].target.text);
    peak = Math.max(peak, ++active);
    if (active >= 3) release();
    await gate;
    active--;
    return graded(0.4);
  });
  const result = await runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath,
    config: cfg({ gradeConcurrency: 3, maxInteractions: 4 }) });
  assert.equal(peak, 3, "three grading calls were in flight at once");
  assert.equal(fetchMock.mock.callCount(), 4, "the budget counts in-flight grades, so no call exceeds maxInteractions");
  assert.deepEqual(targets, ["Reply 0", "Reply 1", "Reply 2", "Reply 3"], "interactions are dispatched in transcript order");
  assert.equal("reviewed" in result && result.reviewed, 4);
  assert.deepEqual(reportInsideOut(storePath).map(row => row.message_id).sort(), ["r0", "r1", "r2", "r3"]);
  // The partial pass resumes from the per-interaction cache: only the remaining reply is graded.
  targets.length = 0;
  await runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath,
    config: cfg({ gradeConcurrency: 0 }) });
  assert.deepEqual(targets, ["Reply 4", "Reply 5"]);
});

test("concurrent retry grading still rechecks purge and retry eligibility immediately before each dispatch", async t => {
  const { root, sessionsDir, storePath } = await manyReplySession(t, "inside-out-concurrency-purge-", 4, "U111");
  const people = new PeopleStore(storePath, { maxOpenTodos: 100, maxBlurbChars: 1000 });
  t.after(() => people.close());
  const person = people.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U111", displayName: "Bek" }).person.id;
  const options = { agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath, config: cfg({ gradeConcurrency: 2 }) };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ answers: {} }));
  const failed = await runInsideOut(options);
  assert.equal("failed" in failed && failed.failed, 4);

  let second!: () => void;
  const bothInFlight = new Promise<void>(resolve => { second = resolve; });
  let retryFetches = 0;
  fetchMock.mock.mockImplementation(async () => {
    const call = ++retryFetches;
    if (call === 2) second();
    if (call === 1) {
      await bothInFlight;
      // Operator purges this person while two retries are in flight.
      assert.equal(purgeInsideOutPerson(storePath, person, { grades: true }).grades, 4);
    }
    return graded(0.9);
  });
  const retried = await runInsideOut({ ...options, retry: true });
  assert.equal(retryFetches, 2, "only the two already in-flight retries were sent; later purged rows are never dispatched");
  assert.equal("reviewed" in retried && retried.reviewed, 0, "in-flight results cannot overwrite purge tombstones");
  assert.ok(reportInsideOut(storePath).every(row => row.error === "Purged by operator" && emotions.every(e => row[e] === null)));
});

test("an aborted concurrent pass settles every in-flight grade without publishing late saves", async t => {
  const { root, sessionsDir, storePath } = await manyReplySession(t, "inside-out-concurrency-abort-", 3);
  const controller = new AbortController();
  let started = 0;
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    if (++started === 3) controller.abort(new Error("stop"));
    init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    setTimeout(() => resolve(graded(0.4)), 200);
  }));
  await assert.rejects(runInsideOut({ agentId: "main", databasePath: join(root, "absent.sqlite"), sessionsDir, storePath,
    config: cfg({ gradeConcurrency: 0 }), signal: controller.signal }), /stop/u);
  assert.equal(started, 3);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(reportInsideOut(storePath), [], "no grade from the aborted pass was saved, before or after it returned");
});
