import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import threads, { Worker, type WorkerOptions } from "node:worker_threads";
import { createStore } from "@unblocklabs/qmd";
import { AgentTranscriptReader } from "../src/agent-transcript.js";
import { abortable } from "../src/abortable.js";
import { DEFAULTS } from "../src/defaults.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { QmdMemoryManager } from "../src/manager.js";
import { resolveSessionSource } from "../src/sources.js";
import { createSessionProjector } from "../src/session-projector.js";
import type { IndexedSession, SessionManifest } from "../src/session-sync-state.js";
import { createSessionSyncWorkerTracker, defaultSessionSyncWorkers, PROJECTOR_VERSION, syncSessionProjections,
  type SessionSyncWorkerTracker, type SnapshotWorkerData, unchangedSessionSync } from "../src/session-sync.js";
import { compressAgentTranscripts, createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { fakeSessionIndex, sqliteSessionState } from "./helpers/session-index.js";
import { suiteTempDir, tempDir, type AfterContext } from "./helpers/temp-dir.js";

const AGENT = { agentId: "main", agentName: "Theo", timezone: "UTC", chatTypes: ["channel"] as ("channel")[] };

/** A private temp root, removed after the test's other hooks and once every default-tracked sync worker has exited. */
async function workerRoot(t: AfterContext, prefix: string): Promise<string> {
  const root = await tempDir(t, prefix);
  t.after(() => defaultSessionSyncWorkers.drain());
  return root;
}

const sharedSourceRoot = suiteTempDir({ before, after }, "unblock-memory-sync-source-");
let sharedSource: Promise<string> | undefined;

/**
 * A multi-MB, zstd-compressed (schema 24) window of near-incompressible turns, plus a small second window. Built once per
 * file (by the first case that needs it) and then made read-only: every sync, worker and inline projection only reads it.
 */
function largeCompressedSource(): Promise<string> {
  return sharedSource ??= (async () => {
    const databasePath = join(sharedSourceRoot(), "agent.sqlite");
    const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
    insertSession(db, { sessionId: "big", chatType: "channel",
      message: { type: "message", message: { role: "user", content: "Kick off the quarterly review" } } });
    insertSession(db, { sessionId: "small", chatType: "channel",
      message: { type: "message", message: { role: "user", content: "Quick follow-up" } } });
    const insert = db.prepare("INSERT INTO transcript_events VALUES ('big', ?, ?, ?)");
    const active = db.prepare("INSERT INTO session_transcript_active_events VALUES ('big', ?, ?, ?)");
    db.exec("BEGIN");
    for (let seq = 2; seq <= 240; seq++) {
      const role = seq % 2 ? "assistant" : "user";
      const text = `Turn ${seq}: ${randomBytes(12 * 1024).toString("base64")}`;
      insert.run(seq, JSON.stringify({ type: "message", message: { role, content: text } }), 3000 + seq);
      active.run(seq - 1, seq, seq - 1);
    }
    db.exec("COMMIT");
    compressAgentTranscripts(db);
    const compressed = Number(db.prepare("SELECT SUM(length(event_zstd)) n FROM transcript_events").get()!.n);
    assert.ok(compressed > 2 * 1024 * 1024, `multi-MB compressed fixture (${compressed} bytes)`);
    db.close();
    await chmod(databasePath, 0o444); // Any write by a case would now fail loudly instead of leaking into the next one.
    return databasePath;
  })();
}

/** One case's view of the shared source: its own private root, writable sync-state database and fake index. */
async function largeCompressedDatabase(t: AfterContext) {
  const databasePath = await largeCompressedSource();
  const root = await workerRoot(t, "unblock-memory-sync-worker-");
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE));
  return { root, databasePath, ...sqlite, fake: fakeSessionIndex() };
}

/** The same window projected inline on this thread, straight through the reader and projector. */
function inlineProjection(databasePath: string, session: IndexedSession) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const projector = createSessionProjector({ sessionId: session.sessionId, provider: session.provider,
      chatType: session.chatType, accountId: session.accountId, conversationId: session.conversationId,
      startedAt: session.startedAt, label: `label-${session.sessionId}`, agentName: AGENT.agentName, timezone: AGENT.timezone,
      diagnostics: { internalMessagesCleaned: 0, attachmentsCleaned: 0, attachmentBudgetSkipped: 0 } });
    const read = new AgentTranscriptReader(db, AGENT.agentId).forEachActiveEvent(session.sessionId, row => { projector.add(row); });
    assert.equal(read.kind, "ready");
    return projector.finish()!;
  } finally { db.close(); }
}

test("a multi-MB compressed session projects off the gateway thread with exact inline-projector parity", async t => {
  const h = await largeCompressedDatabase(t);
  t.after(h.close);
  // Reading a transcript on this thread now throws: the sync can only succeed if its snapshot ran on the worker.
  const onThread = AgentTranscriptReader.prototype.forEachActiveEvent;
  AgentTranscriptReader.prototype.forEachActiveEvent = () => { throw new Error("transcript read on the gateway thread"); };
  let restored = false;
  const restore = () => { if (!restored) { restored = true; AgentTranscriptReader.prototype.forEachActiveEvent = onThread; } };
  t.after(restore);
  let ticks = 0, spinning = true;
  const spin = () => { if (spinning) { ticks += 1; setImmediate(spin); } };
  spin();
  const synced = await syncSessionProjections({ databasePath: h.databasePath, state: h.store, index: h.fake.index, ...AGENT })
    .finally(() => { spinning = false; restore(); });
  assert.deepEqual({ scanned: synced.result.scanned, updated: synced.result.updated, failed: synced.result.failed },
    { scanned: 2, updated: 2, failed: 0 });
  assert.equal(synced.result.diagnostics?.unavailable, undefined);
  assert.ok(ticks > 5, `the event loop kept turning during the pass (${ticks} ticks)`);
  for (const id of ["big", "small"]) {
    const session = synced.manifest.sessions[id]!;
    assert.equal(session.projectorVersion, PROJECTOR_VERSION);
    const expected = inlineProjection(h.databasePath, session);
    assert.equal(h.fake.content(session.documentPath), expected.content, `${id}: byte-identical document`);
    assert.deepEqual(session.messages, expected.messages, `${id}: identical message spans`);
  }
  assert.ok(h.fake.content(synced.manifest.sessions.big!.documentPath)!.length > 1024 * 1024);
  await defaultSessionSyncWorkers.drain();
  assert.equal(defaultSessionSyncWorkers.size, 0, "a finished pass leaves no thread behind");
});

test("abort terminates the session-sync worker, writes nothing, and its tracker drain waits for its exit", async t => {
  const h = await largeCompressedDatabase(t);
  t.after(h.close);
  await defaultSessionSyncWorkers.drain(); // Earlier tests' workers.
  assert.equal(defaultSessionSyncWorkers.size, 0);
  const controller = new AbortController();
  const pending = syncSessionProjections({ databasePath: h.databasePath, state: h.store, index: h.fake.index, ...AGENT,
    signal: controller.signal });
  while (defaultSessionSyncWorkers.size === 0) await new Promise(resolve => setImmediate(resolve));
  assert.equal(defaultSessionSyncWorkers.size, 1, "one worker per sync pass");
  controller.abort(new Error("gateway stopping"));
  await assert.rejects(pending, /gateway stopping/u);
  await defaultSessionSyncWorkers.drain();
  assert.equal(defaultSessionSyncWorkers.size, 0, "no session-sync thread outlives shutdown");
  assert.deepEqual(h.fake.writes, []);
  assert.equal(h.state.revision(), 0, "no manifest from the aborted pass");
  // An already-aborted pass never spawns a worker at all.
  await assert.rejects(syncSessionProjections({ databasePath: h.databasePath, state: h.store, index: h.fake.index, ...AGENT,
    signal: AbortSignal.abort(new Error("already stopped")) }), /already stopped/u);
  assert.equal(defaultSessionSyncWorkers.size, 0);
});

test("the compiled session-sync worker projects under plain Node (no tsx, no .ts)", async t => {
  const worker = new URL("../dist/src/session-sync-worker.js", import.meta.url);
  assert.ok(existsSync(worker), "build emits dist/src/session-sync-worker.js");
  assert.ok(!existsSync(new URL("../dist/src/session-sync-worker.ts", import.meta.url)));

  const h = await largeCompressedDatabase(t);
  t.after(h.close);
  const entry = new URL("../dist/src/session-sync.js", import.meta.url).href;
  const script = join(h.root, "compiled-sync.mjs");
  await writeFile(script, `const m = await import(${JSON.stringify(entry)});
    const documents = new Map(); let generation = 0, manifest = { version: 1, sessions: {} }, workers = 0;
    const index = { async generation() { return generation; }, async upsert(d) { documents.set(d.path, d.content); generation++; return true; },
      async retract(p) { return documents.delete(p); }, async activePaths() { return [...documents.keys()]; },
      async replace(ds) { documents.clear(); for (const d of ds) documents.set(d.path, d.content); generation++; return { changed: ds.length, generation }; },
      async embed() { return 0; }, async ready() { return true; } };
    const pending = m.syncSessionProjections({ databasePath: ${JSON.stringify(h.databasePath)}, ...${JSON.stringify(AGENT)},
      state: { read: () => manifest, write: next => { manifest = next; } }, index });
    await new Promise(resolve => setImmediate(resolve));
    workers = m.defaultSessionSyncWorkers.size;
    const { result } = await pending;
    await m.defaultSessionSyncWorkers.drain();
    process.stdout.write(JSON.stringify({ workers, after: m.defaultSessionSyncWorkers.size, updated: result.updated,
      failed: result.failed, sessions: manifest.sessions, documents: Object.fromEntries(documents) }));`);
  const { stdout } = await promisify(execFile)(process.execPath, [script],
    { env: { ...process.env, NODE_OPTIONS: "" }, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  const out = JSON.parse(stdout) as { workers: number; after: number; updated: number; failed: number;
    sessions: Record<string, IndexedSession>; documents: Record<string, string> };
  assert.deepEqual({ workers: out.workers, after: out.after, updated: out.updated, failed: out.failed },
    { workers: 1, after: 0, updated: 2, failed: 0 });
  for (const id of ["big", "small"]) {
    const session = out.sessions[id]!;
    assert.equal(out.documents[session.documentPath], inlineProjection(h.databasePath, session).content);
  }
});

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; !predicate(); i++) {
    if (i > 2000) throw new Error("condition never held");
    await delay(5);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** `count` small, instantly projected channel windows. */
async function manyWindowsDatabase(t: AfterContext, count: number) {
  const root = await workerRoot(t, "unblock-memory-sync-many-");
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath, "main", "2026.9.2", 19);
  for (let i = 0; i < count; i++) {
    insertSession(db, { sessionId: `s${i}`, chatType: "channel",
      message: { type: "message", message: { role: "user", content: `Decision ${i}` } } });
  }
  db.close();
  return { root, databasePath };
}

function memoryState() {
  let manifest: SessionManifest = { version: 1, sessions: {} };
  return { read: () => manifest, write: (next: SessionManifest) => { manifest = next; } };
}

test("file-backed checks send one reply for a multi-MB manifest and reject stale proofs", async t => {
  const count = 128, { root, databasePath } = await manyWindowsDatabase(t, count);
  using db = new DatabaseSync(databasePath);
  // Generations also appear in source fingerprints: both the stored manifest and its snapshot are large.
  db.prepare("UPDATE transcript_rewrite_watermarks SET generation=?").run("g".repeat(12 * 1024));
  const indexPath = join(root, "index.sqlite"), fake = fakeSessionIndex({ path: indexPath });
  const sqlite = sqliteSessionState(join(root, MEMORY_DATABASE));
  t.after(sqlite.close);
  const state = { ...sqlite.store, manifestSource: sqlite.state.manifestSource, revision: () => sqlite.state.revision() };
  const params = { ...AGENT, databasePath, state, index: fake.index };
  const { manifest } = await syncSessionProjections(params);
  const bytes = Buffer.byteLength(JSON.stringify(manifest));
  assert.ok(bytes >= 3 * 1024 * 1024);

  const requests: number[] = [], replies: string[] = [];
  const OriginalWorker = threads.Worker;
  threads.Worker = class extends OriginalWorker {
    constructor(file: string | URL, options: WorkerOptions = {}) {
      super(file, options);
      requests.push(Buffer.byteLength(JSON.stringify(options.workerData)));
      this.on("message", message => replies.push(message.type));
    }
  };
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = OriginalWorker; syncBuiltinESMExports(); });
  const quiet = (workers?: SessionSyncWorkerTracker) => unchangedSessionSync({ ...params, workers,
    state: { ...state, read: () => assert.fail("main-thread manifest read") } }, indexPath);
  let last = performance.now(), gap = 0;
  const sample = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; };
  const timer = setInterval(sample, 2);
  const result = await quiet().finally(() => { clearInterval(timer); sample(); });
  assert.equal(result?.skipReason, "no_changes");
  assert.equal(result.scanned, count);
  assert.deepEqual(replies, ["unchanged"]);
  assert.ok(gap < 250, `main-thread gap: ${gap.toFixed(1)} ms`);
  t.diagnostic(`${bytes} byte manifest: max main-thread gap ${gap.toFixed(1)} ms, quiet workerData ${requests[0]} bytes`);

  const workers = createSessionSyncWorkerTracker();
  const pending = quiet(workers);
  await until(() => workers.size > 0);
  state.write(manifest); // Same contents and index, newer persisted revision.
  assert.equal(await pending, undefined);
  db.exec("DELETE FROM session_windows WHERE session_id='s1'");
  assert.equal(await quiet(), undefined, "deleted session");
  insertSession(db, { sessionId: "new", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "New decision" } } });
  const synced = await syncSessionProjections(params);
  assert.equal(synced.result.removed, 1);
  assert.equal(synced.result.updated, 1);
  assert.ok(!fake.documents.has(manifest.sessions.s1!.documentPath));
  assert.match(fake.content(synced.manifest.sessions.new!.documentPath)!, /New decision/);
  const reconciled = await syncSessionProjections({ ...params, force: true });
  assert.equal(fake.documents.size, count);
  assert.equal(fake.stats.replaces, 2);
  assert.ok(fake.documents.has(reconciled.manifest.sessions.s0!.documentPath));
  db.exec("UPDATE transcript_rewrite_watermarks SET generation='changed' WHERE session_id='s2'");
  assert.equal(await quiet(), undefined, "changed session");
  assert.ok(requests.every(bytes => bytes < 2048), `workerData sizes: ${requests}`);
});

test("the worker keeps at most one unacknowledged window in flight while the parent stalls, and aborts while blocked",
  async t => {
    const { databasePath } = await manyWindowsDatabase(t, 24);
    const control = new SharedArrayBuffer(4), acknowledged = new Int32Array(control);
    const workerData: SnapshotWorkerData = { control, request: { databasePath, agentId: "main", chatTypes: ["channel"],
      force: true, previousManifest: { sessions: {} }, currentProjectionKey: "test",
      projection: { agentName: AGENT.agentName, timezone: AGENT.timezone } } };
    const worker = new Worker(new URL("../src/session-sync-worker.ts", import.meta.url), { workerData });
    const messages: { type: string }[] = [];
    worker.on("message", message => messages.push(message));
    const exited = new Promise<number>(resolve => worker.once("exit", resolve));
    // The parent never acknowledges: without backpressure all 24 windows would be posted by now.
    await until(() => messages.length === 1);
    await delay(300);
    assert.equal(messages.length, 1, "a stalled consumer holds the worker at one posted window");
    Atomics.store(acknowledged, 0, 1);
    Atomics.notify(acknowledged, 0);
    await until(() => messages.length === 2);
    await delay(200);
    assert.equal(messages.length, 2, "each acknowledgement releases exactly one more window");
    // Abort while the worker is blocked in Atomics.wait on window 2's acknowledgement.
    const abortedAt = Date.now();
    Atomics.store(acknowledged, 0, -1);
    Atomics.notify(acknowledged, 0);
    void worker.terminate();
    await exited;
    assert.ok(Date.now() - abortedAt < 2000, "a blocked worker exits promptly on abort");
    assert.ok(messages.every(message => message.type !== "done"), "an aborted pass never reports done");
  });

test("maxConcurrentWorkers caps live session-sync threads process-wide; a queued pass aborts before spawning", async t => {
  assert.equal(DEFAULTS.sessionSync.maxConcurrentWorkers, 2, "the bundled default");
  const { databasePath } = await manyWindowsDatabase(t, 3);
  const workers = createSessionSyncWorkerTracker();
  let spawned = 0, peak = 0;
  const track = workers.track;
  workers.track = exited => { track(exited); spawned += 1; peak = Math.max(peak, workers.size); };
  const run = (signal?: AbortSignal) => syncSessionProjections({ databasePath, ...AGENT, state: memoryState(),
    index: fakeSessionIndex().index, workers, ...(signal ? { signal } : {}) });
  const queued = new AbortController();
  const runs = [run(), run(), run(), run(), run(), run(queued.signal)];
  await until(() => workers.size === 2);
  queued.abort(new Error("queued pass cancelled"));
  await assert.rejects(runs[5]!, /queued pass cancelled/u);
  assert.ok(spawned <= 2, "the queued pass rejected while the first two still held both slots");
  const settled = await Promise.all(runs.slice(0, 5));
  assert.ok(settled.every(synced => synced.result.updated === 3));
  await workers.drain();
  assert.deepEqual({ spawned, peak, live: workers.size }, { spawned: 5, peak: 2, live: 0 },
    "never more than two live threads; the aborted waiter never spawned");
  // The aborted waiter left the queue: every slot is free again.
  await Promise.all([run(), run(), run()]);
  assert.equal(peak, 2);
});

test("a queued quiet check reads no manifest until it holds a worker slot, and none at all if aborted while queued",
  async t => {
    const blocked = await manyWindowsDatabase(t, 1), quietDb = await manyWindowsDatabase(t, 3);
    const workers = createSessionSyncWorkerTracker();
    // Park two occupying passes on both slots: an exclusive lock holds each worker in SQLite's busy wait.
    const lock = new DatabaseSync(blocked.databasePath);
    lock.exec("BEGIN EXCLUSIVE");
    const occupy = () => syncSessionProjections({ databasePath: blocked.databasePath, ...AGENT, state: memoryState(),
      index: fakeSessionIndex().index, workers });
    const occupiers = [occupy(), occupy()];
    await until(() => workers.size === 2);
    let reads = 0;
    const state = { read: () => { reads += 1; return memoryState().read(); } };
    const quiet = (signal?: AbortSignal) => unchangedSessionSync({ databasePath: quietDb.databasePath, ...AGENT, state,
      workers, ...(signal ? { signal } : {}) }, join(quietDb.root, "index.sqlite"));
    const cancelled = new AbortController();
    const abandoned = quiet(cancelled.signal), waiting = quiet();
    await delay(100);
    assert.equal(workers.size, 2, "both slots are still held by the parked occupiers");
    assert.equal(reads, 0, "queued quiet checks have not read or parsed a manifest");
    cancelled.abort(new Error("quiet check cancelled"));
    await assert.rejects(abandoned, /quiet check cancelled/u);
    assert.equal(reads, 0, "an aborted queued check never reads its manifest");
    lock.exec("COMMIT");
    lock.close();
    assert.equal(await waiting, undefined, "an uncertified manifest skips the pass without spawning");
    assert.equal(reads, 1, "read exactly once, after acquiring its slot");
    await Promise.all(occupiers);
    await workers.drain();
    // Neither the skipped nor the aborted check kept a slot: two passes still run at once.
    let peak = 0;
    const track = workers.track;
    workers.track = exited => { track(exited); peak = Math.max(peak, workers.size); };
    await Promise.all([occupy(), occupy(), occupy()]);
    assert.equal(peak, 2);
  });

test("a queued full sync reads no manifest until it holds a worker slot, and none at all if aborted while queued",
  async t => {
    const blocked = await manyWindowsDatabase(t, 1), queuedDb = await manyWindowsDatabase(t, 3);
    const workers = createSessionSyncWorkerTracker();
    // Park two occupying passes on both slots: an exclusive lock holds each worker in SQLite's busy wait.
    const lock = new DatabaseSync(blocked.databasePath);
    lock.exec("BEGIN EXCLUSIVE");
    const occupy = () => syncSessionProjections({ databasePath: blocked.databasePath, ...AGENT, state: memoryState(),
      index: fakeSessionIndex().index, workers });
    const occupiers = [occupy(), occupy()];
    await until(() => workers.size === 2);
    let reads = 0;
    const backing = memoryState();
    const state = { read: () => { reads += 1; return backing.read(); }, write: backing.write };
    const full = (signal?: AbortSignal) => syncSessionProjections({ databasePath: queuedDb.databasePath, ...AGENT, state,
      index: fakeSessionIndex().index, workers, ...(signal ? { signal } : {}) });
    const cancelled = new AbortController();
    const abandoned = full(cancelled.signal), waiting = full();
    await delay(100);
    assert.equal(workers.size, 2, "both slots are still held by the parked occupiers");
    assert.equal(reads, 0, "queued full syncs have not read or retained a manifest");
    cancelled.abort(new Error("full sync cancelled"));
    await assert.rejects(abandoned, /full sync cancelled/u);
    assert.equal(reads, 0, "an aborted queued sync never reads its manifest");
    lock.exec("COMMIT");
    lock.close();
    assert.equal((await waiting).result.updated, 3);
    assert.equal(reads, 1, "read exactly once, after acquiring its slot");
    await Promise.all(occupiers);
    await workers.drain();
  });

test("interactive discovery passes a session sync waiting for worker slots and for embedding", { timeout: 10_000 }, async t => {
  const blocked = await manyWindowsDatabase(t, 1), queued = await manyWindowsDatabase(t, 2);
  const workers = createSessionSyncWorkerTracker();
  const lock = new DatabaseSync(blocked.databasePath);
  lock.exec("BEGIN EXCLUSIVE");
  const releaseLock = () => { if (lock.isTransaction) lock.exec("ROLLBACK"); };
  const occupiers = Promise.all(Array.from({ length: 2 }, () => syncSessionProjections({
    databasePath: blocked.databasePath, ...AGENT, state: memoryState(), index: fakeSessionIndex().index, workers,
  })));
  const source = resolveSessionSource(join(queued.root, "sessions"), AGENT.chatTypes);
  const index = await createStore({ dbPath: ":memory:", config: { collections: { [source.collection]: { projected: true } } } });
  const manager = new QmdMemoryManager({ dbPath: join(queued.root, "index.sqlite"), workspaceDir: queued.root,
    sources: [source], sessions: { ...AGENT, collection: source.collection, databasePath: queued.databasePath,
      statePath: join(queued.root, MEMORY_DATABASE), maxExpandedTokens: 1000 }, storeFactory: async () => index });
  t.mock.method(index, "discoverCandidates", async () => []);
  let releaseEmbed!: () => void;
  const embedding = new Promise<void>(resolve => { releaseEmbed = resolve; });
  let entered = false;
  t.mock.method(index, "embed", async () => {
    entered = true;
    await embedding;
    return { docsProcessed: 2, chunksEmbedded: 2, errors: 0, durationMs: 0 };
  });
  const discover = () => {
    const signal = AbortSignal.timeout(500);
    return abortable(manager.searchCandidates({ lex: "decision", vec: "decision" }, { signal }), signal);
  };
  const signal = new AbortController();
  let pending: ReturnType<typeof manager.syncSessions> | undefined;
  try {
    await until(() => workers.size === 2);
    let projecting = false;
    pending = manager.syncSessions(false, phase => { if (phase === "projecting") projecting = true; }, { workers, signal: signal.signal });
    await until(() => projecting);
    await discover();
    assert.equal(workers.size, 2, "foreground ran while both slots remained occupied");
    releaseLock();
    await until(() => entered);
    await discover();
    releaseEmbed();
    assert.equal((await pending).updated, 2);
  } finally {
    signal.abort();
    releaseLock();
    lock.close();
    releaseEmbed();
    await Promise.allSettled([occupiers, pending]);
    await workers.drain();
    await manager.close();
  }
});

test("a rewriting session is searchable only in its new conversation while embedding is held", { timeout: 10_000 }, async t => {
  const { root, databasePath } = await manyWindowsDatabase(t, 1);
  const source = resolveSessionSource(join(root, "sessions"), AGENT.chatTypes);
  const index = await createStore({ dbPath: join(root, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } } });
  const manager = new QmdMemoryManager({ dbPath: index.dbPath, workspaceDir: root, sources: [source],
    sessions: { ...AGENT, collection: source.collection, databasePath, statePath: join(root, MEMORY_DATABASE), maxExpandedTokens: 1000 },
    storeFactory: async () => index });
  const gate = deferred<void>(), entered = deferred<void>();
  let hold = false;
  t.mock.method(index, "embed", async () => {
    if (hold) {
      entered.resolve();
      await gate.promise;
    }
    return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
  });
  const search = (term: string, conversationId: string) => {
    const signal = AbortSignal.timeout(1500);
    return abortable(manager.searchCandidates({ lex: term, vec: term },
      { corpora: ["sessions"], sessionFilter: { conversationId }, signal }), signal);
  };
  const check = async (term: string, allowed: string, denied: string) => {
    const matches = await search(term, allowed);
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.session?.conversationId, allowed);
    assert.match(matches[0]!.snippet, new RegExp(term));
    assert.deepEqual(await search(term, denied), []);
    return matches[0]!.path;
  };
  let writing: ReturnType<typeof manager.syncSessions> | undefined;
  try {
    await manager.syncSessions();
    const before = await check("Decision", "native-s0", "new-conversation");
    const host = new DatabaseSync(databasePath);
    try {
      host.prepare("UPDATE conversations SET native_channel_id='new-conversation' WHERE conversation_id='conversation-s0'").run();
      host.prepare("UPDATE transcript_events SET event_json=? WHERE session_id='s0'")
        .run(JSON.stringify({ type: "message", message: { role: "user", content: "Rewritten scope evidence gullwing" } }));
      host.prepare("UPDATE transcript_rewrite_watermarks SET generation='rewritten' WHERE session_id='s0'").run();
    } finally { host.close(); }
    hold = true;
    writing = manager.syncSessions();
    await Promise.race([entered.promise, writing]);
    assert.equal(await check("gullwing", "new-conversation", "native-s0"), before, "the same citation kept its new body and scope together");
    assert.deepEqual(await search("Decision", "new-conversation"), []);
  } finally {
    gate.resolve();
    await Promise.allSettled([writing]);
    await manager.close();
  }
});

test("a forced replace replans when a foreign commit lands at admission and bounds repeated conflicts", { timeout: 10_000 }, async t => {
  const { root, databasePath } = await manyWindowsDatabase(t, 1);
  const source = resolveSessionSource(join(root, "sessions"), AGENT.chatTypes);
  const index = await createStore({ dbPath: join(root, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } } });
  const foreign = await createStore({ dbPath: index.dbPath });
  const manager = new QmdMemoryManager({ dbPath: index.dbPath, workspaceDir: root, sources: [source],
    sessions: { ...AGENT, collection: source.collection, databasePath, statePath: join(root, MEMORY_DATABASE), maxExpandedTokens: 1000 },
    storeFactory: async () => index });
  t.mock.method(index, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
  let writes = 0;
  const admitForeign = () => foreign.upsertDocument(source.collection, "foreign.md", `Foreign generation ${++writes}`);
  try {
    await manager.syncSessions(true, phase => { if (phase === "indexing" && !writes) void admitForeign(); });
    assert.equal(await index.getCollectionGeneration(source.collection), 2, "the replan replaces exactly once");
    assert.equal(index.internal.getActiveDocumentPaths(source.collection).includes("foreign.md"), false);
    await assert.rejects(manager.syncSessions(true, phase => { if (phase === "indexing") void admitForeign(); }), /kept changing/);
    assert.equal(writes, 4, "one initial conflict and three bounded attempts");
    assert.equal(index.internal.getActiveDocumentPaths(source.collection).includes("foreign.md"), true, "a losing plan never overwrites the concurrent writer");
  } finally { await manager.close(); await foreign.close(); }
});

test("runtime shutdown aborts session embedding but keeps the lease until the embed actually drains", { timeout: 10_000 }, async t => {
  const { root, databasePath } = await manyWindowsDatabase(t, 1);
  const stateDir = join(root, "agents", "main", "unblock-memory");
  await mkdir(stateDir, { recursive: true });
  const source = resolveSessionSource(join(root, "sessions"), AGENT.chatTypes);
  const index = await createStore({ dbPath: join(stateDir, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } } });
  const manager = new QmdMemoryManager({ dbPath: index.dbPath, workspaceDir: root, sources: [source],
    sessions: { ...AGENT, collection: source.collection, databasePath, statePath: join(stateDir, MEMORY_DATABASE), maxExpandedTokens: 1000 },
    storeFactory: async () => index });
  const entered = deferred<AbortSignal>(), drain = deferred<void>();
  let embeds = 0;
  t.mock.method(index, "embed", async ({ signal }: { signal: AbortSignal }) => {
    if (++embeds === 1) { entered.resolve(signal); await drain.promise; } // Simulate a backend ignoring cancellation.
    return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
  });
  const corpora = [{ name: "sessions" as const, kind: "sessions" as const, chatTypes: AGENT.chatTypes,
    maxExpandedTokens: 1000, syncIntervalMinutes: 0 }];
  const first = new QmdMemoryRuntime(corpora, { stateRoot: root });
  const second = new QmdMemoryRuntime(corpora, { stateRoot: root });
  for (const runtime of [first, second]) t.mock.method(runtime, "getMemorySearchManager", async () => ({ manager }));
  const params = { cfg: { agents: { entries: { main: { workspace: root, agentDir: root } } } }, agentId: "main" };
  try {
    assert.equal((await first.startSessionSync(params, true)).status, "started");
    const signal = await entered.promise;
    const closing = first.close();
    assert.equal(signal.aborted, true);
    assert.equal((await second.startSessionSync(params, true)).status, "already_running");
    drain.resolve();
    await closing;
    assert.equal((await second.startSessionSync(params, true)).status, "started");
    await until(() => embeds === 2);
    await second.closeAllMemorySearchManagers();
    assert.equal(embeds, 2);
  } finally { drain.resolve(); await Promise.all([first.close(), second.close()]); await manager.close(); }
});

test("maxConcurrentWorkers 0 is unlimited", async t => {
  const { root, databasePath } = await manyWindowsDatabase(t, 3);
  const overrides = join(root, "defaults.json");
  await writeFile(overrides, JSON.stringify({ sessionSync: { maxConcurrentWorkers: 0 } }));
  const script = `const m = await import(${JSON.stringify(new URL("../src/session-sync.ts", import.meta.url).href)});
    const workers = m.createSessionSyncWorkerTracker(), track = workers.track; let peak = 0;
    workers.track = exited => { track(exited); peak = Math.max(peak, workers.size); };
    const index = () => { let generation = 0; return { async generation() { return generation; },
      async upsert() { generation++; return true; }, async retract() { return false; }, async activePaths() { return []; },
      async replace(ds) { generation++; return { changed: ds.length, generation }; }, async embed() { return 0; }, async ready() { return true; } }; };
    const state = () => { let manifest = { version: 1, sessions: {} }; return { read: () => manifest, write: n => { manifest = n; } }; };
    await Promise.all(Array.from({ length: 6 }, () => m.syncSessionProjections({ databasePath: ${JSON.stringify(databasePath)},
      ...${JSON.stringify(AGENT)}, state: state(), index: index(), workers })));
    await workers.drain();
    process.stdout.write(JSON.stringify({ peak, max: (await import(${JSON.stringify(new URL("../src/defaults.ts", import.meta.url).href)}))
      .DEFAULTS.sessionSync.maxConcurrentWorkers }));`;
  const file = join(root, "unlimited.mjs");
  await writeFile(file, script);
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), file],
    { env: { ...process.env, UNBLOCK_MEMORY_DEFAULTS_FILE: overrides }, timeout: 60_000 });
  t.diagnostic(stdout);
  assert.deepEqual(JSON.parse(stdout), { peak: 6, max: 0 }, "all six passes ran their workers at once");
});

test("closing one runtime drains only its own session-sync workers, never an unrelated runtime's", async t => {
  const h = await largeCompressedDatabase(t);
  t.after(h.close);
  const runtime = (root: string) => new QmdMemoryRuntime([{ name: "sessions", kind: "sessions", chatTypes: ["channel"],
    maxExpandedTokens: 500, syncIntervalMinutes: 60 }], { stateRoot: root });
  const rootA = await workerRoot(t, "unblock-memory-runtime-a-");
  const rootB = await workerRoot(t, "unblock-memory-runtime-b-");
  await mkdir(join(rootB, "agents", "main", "unblock-memory"), { recursive: true });
  const runtimeA = runtime(rootA), runtimeB = runtime(rootB);
  t.after(() => runtimeB.close());
  let workersB: SessionSyncWorkerTracker | undefined;
  Object.defineProperty(runtimeB, "getMemorySearchManager", { value: async () => ({ manager: {
    syncSessions: (_force: boolean, _phase: unknown, options: { signal: AbortSignal; workers: SessionSyncWorkerTracker }) => {
      workersB = options.workers;
      return syncSessionProjections({ databasePath: h.databasePath, ...AGENT, state: h.store, index: h.fake.index,
        signal: options.signal, workers: options.workers }).then(synced => synced.result);
    },
  } }) });
  const cfg = { agents: { entries: { main: { agentDir: rootB, workspace: rootB } } } };
  assert.equal((await runtimeB.startSessionSync({ cfg, agentId: "main" } as never, true)).status, "started");
  await until(() => workersB?.size === 1);
  assert.notEqual(workersB, defaultSessionSyncWorkers, "runtime B owns its tracker");
  await runtimeA.close();
  assert.equal(workersB!.size, 1, "runtime A closed without waiting for runtime B's still-running worker");
  await runtimeB.close();
  assert.equal(workersB!.size, 0, "runtime B's own shutdown drains its worker");
});

test("a retiring prepareReload drain resolves only once every session-sync worker thread has exited", async t => {
  const h = await largeCompressedDatabase(t);
  t.after(h.close);
  const root = await workerRoot(t, "unblock-memory-runtime-reload-");
  await mkdir(join(root, "agents", "main", "unblock-memory"), { recursive: true });
  const runtime = new QmdMemoryRuntime([{ name: "sessions", kind: "sessions", chatTypes: ["channel"],
    maxExpandedTokens: 500, syncIntervalMinutes: 60 }], { stateRoot: root });
  t.after(() => runtime.close());
  let workers: SessionSyncWorkerTracker | undefined;
  let syncSessions = (options: { signal: AbortSignal; workers: SessionSyncWorkerTracker }) =>
    syncSessionProjections({ databasePath: h.databasePath, ...AGENT, state: h.store, index: h.fake.index,
      signal: options.signal, workers: options.workers }).then(synced => synced.result);
  Object.defineProperty(runtime, "getMemorySearchManager", { value: async () => ({ manager: {
    syncSessions: (_force: boolean, _phase: unknown, options: { signal: AbortSignal; workers: SessionSyncWorkerTracker }) => {
      workers = options.workers;
      return syncSessions(options);
    },
  } }) });
  const cfg = { agents: { entries: { main: { agentDir: root, workspace: root } } } };
  const start = async () => assert.equal((await runtime.startSessionSync({ cfg, agentId: "main" } as never, true)).status,
    "started");

  // A real pass: its `done` settles the sync while the thread is still terminating.
  await start();
  await until(() => workers?.size === 1);
  const reload = runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
  assert.deepEqual(await reload.drain(), { errors: [] });
  assert.equal(workers!.size, 0, "no session-sync thread is live once the retiring drain resolves");
  reload.resume();

  // A `messageerror` rejects the pass at once; its thread exits only later (slow exit).
  let exit!: () => void;
  syncSessions = async options => {
    options.workers.track(new Promise<void>(resolve => { exit = resolve; }));
    throw new Error("Session sync worker message could not be deserialized");
  };
  await start();
  await until(() => workers?.size === 1 && exit !== undefined);
  const retiring = runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
  let drained = false;
  const draining = retiring.drain().then(result => { drained = true; return result; });
  await delay(100);
  assert.equal(drained, false, "the drain waits for the still-live worker");
  assert.equal(workers!.size, 1);
  exit();
  assert.deepEqual(await draining, { errors: [] });
  assert.equal(workers!.size, 0);
});
