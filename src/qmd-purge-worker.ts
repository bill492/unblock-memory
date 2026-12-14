import { existsSync } from "node:fs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { QMDStore } from "@unblocklabs/qmd";
import { resolveWorkerSpec, spawnWorker } from "./worker-threads.js";
import { withVectorReadFence } from "./vector-read-worker.js";

/**
 * Secure QMD purge maintenance (inactive/orphan cleanup, FTS optimize, VACUUM, verified WAL truncate). On a 100+ MiB index the
 * VACUUM alone stalls the gateway event loop for seconds, so file-backed stores run it here on a worker thread with
 * its own connection; `:memory:` stores (tests) run it inline on the caller's connection.
 */

type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
export type QmdPurgeMode = "removed" | "superseded";
/**
 * `completed` certifies physical erasure: every orphan row is gone AND the WAL was fully checkpointed and truncated, so
 * no superseded plaintext survives in `-wal` frames. Anything less keeps the caller's purge debt for a retry.
 */
export type QmdPurgeOutcome = {
  cleaned: number;
  completed: boolean;
  reason?: "wal_checkpoint_busy" | "orphan_vectors_remain" | "inactive_documents_remain";
};
/**
 * Compaction (FTS optimize, plus VACUUM for `removed`) still owed by debt no earlier purge compacted. A purge compacts
 * when it erases rows itself or when debt owes it; `false` means every outstanding token was already compacted, so a
 * retry (e.g. after a busy WAL checkpoint) only re-verifies and truncates the WAL instead of rewriting the database.
 */
export type QmdCompaction = QmdPurgeMode | false;
/** `tokens`: the settled purge debt this purge may certify, marked compacted when it cannot (see `markDebtCompacted`). */
type PurgeTask = { kind: typeof TASK_KIND; dbPath: string; mode: QmdPurgeMode; changedDocuments: number; owed: QmdCompaction;
  tokens: string[] };
type PurgeReply = { outcome: QmdPurgeOutcome } | { error: string };

const TASK_KIND = "unblock-memory:qmd-purge";

const ORPHAN_VECTORS_SQL = `SELECT 1 FROM content_vectors cv
  WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = cv.hash AND d.active = 1) LIMIT 1`;

function exists(db: MaintenanceDb, sql: string): boolean {
  try { return db.prepare(sql).get() !== undefined; }
  catch (error) {
    if (/no such table/iu.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

/** Inactive (retracted) document tombstones: removed-document residue that only the `removed` purge erases. */
export function hasInactiveDocuments(db: MaintenanceDb): boolean {
  return exists(db, "SELECT 1 FROM documents WHERE active = 0 LIMIT 1");
}

/** Cheap existence probe for leftover purge work (inactive tombstones, unreferenced content, orphan vectors). */
export function hasPendingPurgeRows(db: MaintenanceDb): boolean {
  return hasInactiveDocuments(db) ||
    exists(db, "SELECT 1 FROM content c WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = c.hash) LIMIT 1") ||
    exists(db, ORPHAN_VECTORS_SQL);
}

/**
 * `PRAGMA wal_checkpoint(TRUNCATE)` reports `busy` when a reader or writer blocked it and `checkpointed < log` when
 * frames are still un-checkpointed. A non-WAL database reports `log = -1`, which needs no truncation.
 */
function truncateWal(db: MaintenanceDb): boolean {
  const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
    { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
  const busy = Number(row?.busy ?? 0), log = Number(row?.log ?? -1), checkpointed = Number(row?.checkpointed ?? -1);
  return busy === 0 && (log < 0 || checkpointed >= log);
}

const VECTOR_TABLE_SQL = "SELECT 1 FROM sqlite_schema WHERE name = 'vectors_vec'";

/**
 * QMD's `cleanupOrphanedVectors` returns 0 whenever `vectors_vec` is unusable, while verification probes the
 * `content_vectors` rows directly. With no `vectors_vec` table at all, no embedding payload exists: orphan rows are bare
 * chunk metadata, so erase them here instead of failing verification forever. With a `vectors_vec` table this connection
 * cannot open (sqlite-vec not loadable), the embedding payload is unreachable: the rows stay and the purge fails closed
 * until sqlite-vec is available again, its debt marked compacted so those retries never rewrite the database.
 */
function cleanupVectors(internal: MaintenanceStore["internal"]): number {
  const cleaned = internal.cleanupOrphanedVectors();
  if (cleaned > 0 || !exists(internal.db, ORPHAN_VECTORS_SQL) || exists(internal.db, VECTOR_TABLE_SQL)) return cleaned;
  return Number(internal.db.prepare(`DELETE FROM content_vectors
    WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = content_vectors.hash AND d.active = 1)`).run().changes);
}

function verify(db: MaintenanceDb, cleaned: number): QmdPurgeOutcome {
  if (hasInactiveDocuments(db)) return { cleaned, completed: false, reason: "inactive_documents_remain" };
  // Probe the backing rows directly: cleanup may be unavailable on a connection without sqlite-vec.
  if (exists(db, ORPHAN_VECTORS_SQL)) return { cleaned, completed: false, reason: "orphan_vectors_remain" };
  if (!truncateWal(db)) return { cleaned, completed: false, reason: "wal_checkpoint_busy" };
  return { cleaned, completed: true };
}

/** Merges FTS5 segments so deleted tokens (with `secure_delete`, zeroed pages) no longer survive in old segments. */
function optimizeFts(db: MaintenanceDb): void {
  db.exec("INSERT INTO documents_fts(documents_fts) VALUES('optimize')");
}

/**
 * Hard-delete inactive documents and every orphan. Compaction runs at most once per debt: FTS optimize when anything
 * was cleaned or compaction is `owed`; VACUUM only when this purge hard-deleted documents (withdrawn or deleted
 * plaintext) or `removed` debt still owes it (an interrupted earlier purge may have deleted the rows but not compacted).
 * Orphan content or vectors alone are superseded residue, which FTS optimize plus `secure_delete` erase. Always verifies
 * that no tombstone or orphan vector remains and truncates the WAL before certifying.
 */
export function cleanupRemovedDocuments(store: MaintenanceStore, changedDocuments = 0, owed: QmdCompaction = false):
  QmdPurgeOutcome {
  const { internal } = store;
  internal.db.exec("PRAGMA secure_delete = ON");
  const removed = changedDocuments + internal.deleteInactiveDocuments();
  const cleaned = removed + cleanupVectors(internal) + internal.cleanupOrphanedContent();
  if (cleaned > 0 || owed) optimizeFts(internal.db);
  if (removed > 0 || owed === "removed") internal.vacuumDatabase();
  return verify(internal.db, cleaned);
}

/**
 * Securely purge content and vectors no live document references (e.g. a projection replaced in place), compacting
 * FTS when anything was cleaned or compaction is `owed`. The WAL still holds the superseded pages until it is
 * checkpointed, so this mode verifies and truncates it too.
 */
export function cleanupSupersededContent(store: MaintenanceStore, owed: QmdCompaction = false): QmdPurgeOutcome {
  store.internal.db.exec("PRAGMA secure_delete = ON");
  const cleaned = cleanupVectors(store.internal) + store.internal.cleanupOrphanedContent();
  if (cleaned > 0 || owed) optimizeFts(store.internal.db);
  return verify(store.internal.db, cleaned);
}

/**
 * Records, on the connection that just compacted, that these debt rows (`unblock_memory_purge_debt`, owned by
 * `qmd-purge-debt.ts`) owe no further compaction: a retry only re-verifies and truncates the WAL. Only a purge that could
 * not certify marks them (a certified one releases them), and never after the WAL truncation it certified.
 */
function markDebtCompacted(db: MaintenanceDb, tokens: readonly string[]): void {
  if (!tokens.length) return;
  db.prepare("UPDATE unblock_memory_purge_debt SET compacted = 1 WHERE token IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(tokens));
}

function runMaintenance(store: MaintenanceStore, task: Pick<PurgeTask, "mode" | "changedDocuments" | "owed" | "tokens">):
  QmdPurgeOutcome {
  const outcome = task.mode === "removed" ? cleanupRemovedDocuments(store, task.changedDocuments, task.owed)
    : cleanupSupersededContent(store, task.owed);
  if (!outcome.completed) {
    // Best effort: a busy write lock must not mask the real failure; unmarked debt just compacts again on retry.
    try { markDebtCompacted(store.internal.db, task.tokens); } catch { /* The purge's own reason wins. */ }
  }
  return outcome;
}

/** Published code runs the compiled `.js` sibling; under tsx only the `.ts` source exists (see `resolveWorkerSpec`). */
const workerEntry = () => resolveWorkerSpec(new URL("./qmd-purge-worker.ts", import.meta.url));

function spawnPurge(task: PurgeTask): Promise<{ reply?: PurgeReply; failure?: Error }> {
  return new Promise(resolve => {
    let reply: PurgeReply | undefined;
    let failure: Error | undefined;
    const worker = spawnWorker(workerEntry(), { workerData: task });
    worker.once("message", (message: PurgeReply) => { reply = message; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => resolve(reply ? { reply } : {
      failure: failure ?? new Error(`QMD purge worker exited with code ${code} before replying`),
    }));
  });
}

/**
 * Run purge maintenance for a store, off the main thread whenever the store is file-backed. Purges of one database are
 * serialized; the promise settles only after the worker committed (or failed), so callers can certify afterwards.
 * Production (compiled `.js`) always uses the worker and propagates its failures. Only a tsx source checkout whose
 * worker cannot even start (an exotic harness without the loader) falls back to the caller's connection.
 */
export function purgeQmdStore(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments = 0,
  owed: QmdCompaction = false, tokens: readonly string[] = []): Promise<QmdPurgeOutcome> {
  const task = { mode, changedDocuments, owed, tokens: [...tokens] };
  const dbPath = store.internal.dbPath;
  if (typeof dbPath !== "string" || !dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:") ||
    !existsSync(dbPath)) {
    return Promise.resolve().then(() => runMaintenance(store, task));
  }
  return withVectorReadFence(dbPath, async () => {
    const { reply, failure } = await spawnPurge({ kind: TASK_KIND, dbPath, ...task });
    if (reply && "outcome" in reply) return reply.outcome;
    if (reply) throw new Error(reply.error);
    if (!workerEntry().compiled) return runMaintenance(store, task);
    throw failure!;
  });
}

if (!isMainThread && parentPort && (workerData as Partial<PurgeTask> | undefined)?.kind === TASK_KIND) {
  const port = parentPort;
  const task = workerData as PurgeTask;
  void (async () => {
    let store: QMDStore | undefined;
    try {
      const { createStore } = await import("@unblocklabs/qmd");
      store = await createStore({ dbPath: task.dbPath });
      port.postMessage({ outcome: runMaintenance(store, task) } satisfies PurgeReply);
    } catch (error) {
      port.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies PurgeReply);
    } finally {
      await store?.close().catch(() => undefined);
    }
  })();
}
