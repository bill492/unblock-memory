import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { SearchResult, VectorScanOptions, VectorSearchTiming } from "@unblocklabs/qmd";
import { abortable } from "./abortable.js";
import { resolveWorkerSpec, spawnWorker } from "./worker-threads.js";

type ScanOptions = VectorScanOptions & { limit: number; signal?: AbortSignal };
type Request = Omit<ScanOptions, "signal" | "trace"> & { id: number; collectTrace: boolean };
type Reply = { id: number; hits: SearchResult[]; traces: VectorSearchTiming[] } | { id: number; error: string };
const KIND = "unblock-memory:vector-read";
const readers = new Map<string, ReturnType<typeof openReader>>();
const queues = new Map<string, Promise<void>>();
let nextId = 0;

// Reads, closes and purges share one FIFO, including callers using a symlink to the index.
function enqueue<T>(dbPath: string, run: (path: string) => Promise<T>): Promise<T> {
  let path: string;
  try { path = realpathSync.native(dbPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    path = resolve(dbPath); // An index may already have been removed at shutdown.
  }
  const result = (queues.get(path) ?? Promise.resolve()).then(() => run(path));
  const settled = result.then(() => {}, () => {});
  queues.set(path, settled);
  void settled.then(() => { if (queues.get(path) === settled) queues.delete(path); });
  return result;
}

/** `idle`: a pre-started reader that never holds the process open until it is given a scan. */
function openReader(dbPath: string, idle = false) {
  const worker = spawnWorker(resolveWorkerSpec(new URL("./vector-read-worker.ts", import.meta.url)),
    { workerData: { kind: KIND, dbPath } });
  if (idle) worker.unref();
  let pending: { id: number; resolve: (reply: Reply) => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined;
  worker.once("error", error => { failure = error; }); // Node emits exit after error.
  worker.once("messageerror", error => { failure = error; void worker.terminate(); });
  const exited = new Promise<void>(done => worker.once("exit", code => {
    readers.delete(dbPath);
    if (pending || code !== 0) failure ??= new Error(`Vector read worker exited (code ${code})`);
    if (failure) pending?.reject(failure);
    done();
  }));
  worker.on("message", (reply: Reply) => {
    if (pending?.id !== reply.id) return;
    worker.unref();
    pending.resolve(reply);
    pending = undefined;
  });
  const reader = {
    scan(request: Request): Promise<Reply> {
      return new Promise((resolve, reject) => {
        worker.ref();
        pending = { id: request.id, resolve, reject };
        try { worker.postMessage(request); }
        catch (error) { pending = undefined; worker.unref(); reject(error); }
      });
    },
    async close() {
      worker.ref();
      worker.postMessage(null);
      await exited;
      if (failure) throw failure;
    },
  };
  readers.set(dbPath, reader);
  return reader;
}

export async function scanVectorInWorker(dbPath: string, { signal, trace, ...options }: ScanOptions): Promise<SearchResult[]> {
  signal?.throwIfAborted();
  // An aborted caller detaches immediately. The queue still owns the real reply, so a purge cannot overtake it.
  return abortable(enqueue(dbPath, async path => {
    signal?.throwIfAborted();
    const reader = readers.get(path) ?? openReader(path);
    const reply = await reader.scan({ ...options, id: ++nextId, collectTrace: !!trace });
    signal?.throwIfAborted();
    if ("error" in reply) throw new Error(reply.error);
    if (trace) for (const timing of reply.traces) trace(timing);
    return reply.hits;
  }), signal);
}

/**
 * Runs `fn` with no reader open on `dbPath` (e.g. while purge truncates the WAL). A reader that was live before the
 * fence is replaced afterwards by a warm, unref'd one, so the next turn does not pay a cold worker spawn.
 */
export async function withVectorReadFence<T>(dbPath: string, fn: () => Promise<T>): Promise<T> {
  return enqueue(dbPath, async path => {
    const wasOpen = readers.has(path);
    try { await readers.get(path)?.close(); }
    catch { /* The reader has exited; never let a crashed reader block purge maintenance. */ }
    try { return await fn(); }
    finally {
      // Best effort: a failed warm start only means the next scan spawns its reader cold.
      if (wasOpen && !readers.has(path) && existsSync(path)) try { openReader(path, true); } catch { /* cold start */ }
    }
  });
}

export function closeVectorReadWorker(dbPath: string): Promise<void> {
  return enqueue(dbPath, async path => { await readers.get(path)?.close(); });
}

async function serve(port: MessagePort, dbPath: string) {
  const { openReadOnlyVectorScanner } = await import("@unblocklabs/qmd");
  const scanner = openReadOnlyVectorScanner(dbPath);
  port.on("message", (request: Request | null) => {
    if (!request) { scanner.close(); port.close(); return; }
    const { id, collectTrace, ...options } = request;
    try {
      const traces: VectorSearchTiming[] = [];
      const hits = scanner.scanVector({ ...options, trace: collectTrace ? timing => traces.push(timing) : undefined });
      port.postMessage({ id, hits, traces } satisfies Reply);
    } catch (error) {
      port.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies Reply);
    }
  });
}

if (!isMainThread && parentPort && workerData?.kind === KIND) void serve(parentPort, workerData.dbPath);
