import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Worker } from "node:worker_threads";
import { createStore, formatQueryForEmbedding, type VectorSearchTiming } from "@unblocklabs/qmd";
import { QmdMemoryManager } from "../src/manager.js";
import { purgeQmdStore } from "../src/qmd-purge-worker.js";
import { resolveSource } from "../src/sources.js";
import { closeVectorReadWorker, scanVectorInWorker, withVectorReadFence } from "../src/vector-read-worker.js";
import { tempDir } from "./helpers/temp-dir.js";

async function fixture(t: TestContext) {
  const root = await tempDir(t, "unblock-vector-read-");
  const source = resolveSource(root, "*.md", "memory");
  const dbPath = join(root, "index.sqlite");
  const store = await createStore({ dbPath, config: { collections: { [source.collection]: { path: root, pattern: "*.md" } } } });
  t.after(async () => { await closeVectorReadWorker(dbPath); await store.close(); });
  const { internal } = store;
  const model = internal.llm!.embedModelName;
  internal.ensureVecTable(2);
  for (const [name, vector] of [["first", [1, 0]], ["second", [0, 1]]] as const) {
    const text = `Heading\n${name} passage`;
    internal.insertContent(name, text, "2026-12-01");
    internal.insertDocument(source.collection, name + ".md", name, name, "2026-12-01", "2026-12-01");
    internal.insertEmbedding(name, 0, 8, new Float32Array(vector), model, "2026-12-01", 1, undefined, text.length - 8);
  }
  const workers: Worker[] = [];
  const observe = (worker: Worker) => { workers.push(worker); };
  process.on("worker", observe);
  t.after(() => { process.off("worker", observe); });
  return { root, dbPath, store, source, workers, scan: { embedding: [1, 0], model, limit: 2, collections: [source.collection] } };
}

test("one reader matches in-process scores, refs and scopes, including explicit empty allowlists", async t => {
  const { dbPath, store, scan, workers, source } = await fixture(t);
  const traces: VectorSearchTiming[] = [];
  const expected = await store.internal.searchVec("", scan.model, scan.limit, scan.collections, undefined, scan.embedding);
  assert.equal(expected.length, 2);
  const alias = dbPath + ".link";
  await symlink(dbPath, alias);
  const [hits, noCollections, noPaths, scoped] = await Promise.all([
    scanVectorInWorker(dbPath, { ...scan, trace: timing => traces.push(timing) }),
    scanVectorInWorker(alias, { ...scan, collections: [] }),
    scanVectorInWorker(alias, { ...scan, allowedPaths: { [source.collection]: [] } }),
    scanVectorInWorker(dbPath, { ...scan, allowedPaths: { [source.collection]: ["second.md"] } }),
  ]);
  assert.deepEqual(hits, expected);
  assert.deepEqual([noCollections, noPaths, scoped], [[], [], [expected[1]]]);
  assert.ok(traces.some(event => event.stage === "vector_scan_knn"));
  assert.equal(workers.length, 1);
  await closeVectorReadWorker(alias);
  assert.equal(workers[0]!.threadId, -1);
});

test("a fence drains the preceding scan and holds later readers out until its callback settles", async t => {
  const { dbPath, scan, workers } = await fixture(t);
  const other = await fixture(t);
  const first = scanVectorInWorker(dbPath, scan);
  const fence = withVectorReadFence(dbPath, async () => {
    assert.equal((await first).length, 2);
    assert.equal(workers[0]!.threadId, -1);
    assert.equal((await scanVectorInWorker(other.dbPath, other.scan)).length, 2, "other databases can proceed");
    assert.equal(workers.length, 2, "only the other database has opened while fenced");
    throw new Error("maintenance failed");
  });
  const next = scanVectorInWorker(dbPath, scan);
  await assert.rejects(fence, /maintenance failed/);
  assert.equal((await next).length, 2);
  assert.equal(workers.length, 3);
});

test("purge retires the live reader before truncating the WAL", async t => {
  const { dbPath, store, scan, workers } = await fixture(t);
  await scanVectorInWorker(dbPath, scan);
  assert.ok((await stat(dbPath + "-wal")).size > 0);
  const purge = await purgeQmdStore(store, "removed", 0, "removed");
  assert.equal(purge.completed, true);
  assert.equal(workers[0]!.threadId, -1);
  assert.equal((await stat(dbPath + "-wal")).size, 0);
});

test("aborts before dispatch and in flight do not spawn extra readers or cancel the next caller", async t => {
  const { dbPath, scan, workers } = await fixture(t);
  const reason = new Error("caller left");
  await assert.rejects(scanVectorInWorker(dbPath, { ...scan, signal: AbortSignal.abort(reason) }), e => e === reason);
  const active = new AbortController(), queued = new AbortController();
  process.once("worker", () => { active.abort(reason); queued.abort(reason); });
  const traces: VectorSearchTiming[] = [];
  const cancelled = [active, queued].map(controller =>
    assert.rejects(scanVectorInWorker(dbPath, { ...scan, signal: controller.signal, trace: event => traces.push(event) }),
      e => e === reason));
  const survivor = scanVectorInWorker(dbPath, scan);
  await Promise.all(cancelled);
  assert.equal((await survivor).length, 2);
  assert.equal(workers.length, 1);
  assert.deepEqual(traces, []);
  for (const controller of [active, queued]) assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});

test("unexpected exit rejects the dispatched scan and the next scan starts a fresh reader", async t => {
  const { dbPath, scan, workers } = await fixture(t);
  process.once("worker", worker => { void worker.terminate(); });
  await assert.rejects(scanVectorInWorker(dbPath, scan), /worker exited/i);
  assert.equal((await scanVectorInWorker(dbPath, scan)).length, 2);
  assert.equal(workers.length, 2);
});

test("native manager uses the reader for both search paths and joins it on close", async t => {
  const { root, dbPath, store, source, scan, workers } = await fixture(t);
  const llm = store.internal.llm!;
  const query = "semantic match";
  t.mock.method(Object.getPrototypeOf(llm) as typeof llm, "embed", async (text: string, opts: { isQuery: boolean }) => {
    assert.equal(text, formatQueryForEmbedding(query, scan.model));
    assert.equal(opts.isQuery, true);
    return { embedding: scan.embedding, model: scan.model };
  });
  const manager = new QmdMemoryManager({ dbPath, workspaceDir: root, sources: [source] });
  t.after(() => manager.close());
  const direct = await manager.search(query, { minScore: 0.9 });
  assert.deepEqual(direct.map(hit => [hit.snippet, hit.startLine]), [["first passage", 2]]);
  assert.equal(workers.length, 1);
  await closeVectorReadWorker(dbPath); // Discovery must independently open its own reader.
  const timings: import("../src/retrieval-timing.js").RetrievalTimings = {};
  const hits = await manager.searchCandidates({ lex: "absentword", vec: query }, { timings });
  assert.deepEqual(hits.map(hit => hit.path), ["first", "second"].map(name => `qmd://${source.collection}/${name}.md`));
  assert.ok(timings.vectorScanAttempts && timings.embeddingMs! > 0);
  assert.equal(workers.length, 2);
  store.internal.db.exec("UPDATE content_vectors SET chunk_len = 999 WHERE hash = 'first'");
  const afterBadSpan = await manager.searchCandidates({ lex: "absentword", vec: query }, {});
  assert.deepEqual(afterBadSpan.map(hit => [hit.path, hit.score]), [[hits[1]!.path, hits[1]!.score]],
    "reject invalid spans without promoting a lower-ranked hit");
  await manager.close();
  assert.equal(workers[1]!.threadId, -1);
});

test("a fence closes the live reader during its callback, then pre-starts a warm reader the next scan reuses", async t => {
  const { dbPath, scan, workers } = await fixture(t);
  assert.equal((await scanVectorInWorker(dbPath, scan)).length, 2);
  assert.equal(workers.length, 1);
  const started = once(process, "worker", { signal: AbortSignal.timeout(10_000) });
  await withVectorReadFence(dbPath, async () => {
    assert.equal(workers[0]!.threadId, -1, "no reader is open while fenced");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(workers.length, 1, "nothing is pre-started until the callback settles");
  });
  const [warm] = await started as [Worker];
  assert.equal(workers.length, 2, "the fence pre-starts a replacement reader before any scan");
  assert.equal(workers[1], warm);
  assert.equal((await scanVectorInWorker(dbPath, scan)).length, 2);
  assert.equal(workers.length, 2, "the next scan reuses the warm reader instead of spawning");
  await closeVectorReadWorker(dbPath);
  assert.equal(workers[1]!.threadId, -1, "close joins the warm reader");
});

test("a fence with no live reader does not pre-start one", async t => {
  const { dbPath, scan, workers } = await fixture(t);
  await withVectorReadFence(dbPath, async () => {});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(workers.length, 0);
  assert.equal((await scanVectorInWorker(dbPath, scan)).length, 2);
  assert.equal(workers.length, 1);
});
