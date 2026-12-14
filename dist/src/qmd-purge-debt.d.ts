import type { QMDStore } from "@unblocklabs/qmd";
import { type QmdPurgeMode } from "./qmd-purge-worker.js";
export type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
/** Aggregate durable purge debt: one row per mutation `token`; `removed` dominates `superseded`. */
type PurgeDebt = {
    mode: QmdPurgeMode;
    tokens: string[];
};
export declare function ensureMaintenanceTable(db: MaintenanceDb): void;
/** Persisted purge debt in the QMD index itself, so it survives crashes, aborts and restarts between mutation and purge. */
export declare function readPurgeDebt(db: MaintenanceDb): PurgeDebt | undefined;
/**
 * Records settled purge debt (`ready`) as a fresh token row and returns the token: for a mutation that already
 * committed, or one in the same transaction. Concurrent writers never share a row, so no writer can release another's.
 */
export declare function recordPurgeDebt(db: MaintenanceDb, mode: QmdPurgeMode): string;
/**
 * Runs one mutation under its own `pending` debt token, recorded BEFORE the mutation can rewrite or delete indexed
 * plaintext. A concurrent purge never certifies a pending token (it may predate the commit), so a writer that commits
 * after a purge snapshot and then dies still leaves debt. Once the mutation settles the token flips to `ready`; a
 * mutation that changed nothing releases only its own token. A failed mutation may have partially committed: `ready`.
 */
export declare function mutateOwingPurge<T>(db: MaintenanceDb | undefined, mode: QmdPurgeMode, mutate: () => Promise<T>, changed: (result: T) => boolean | QmdPurgeMode): Promise<T>;
/**
 * File updates owe full erasure until QMD reports whether any paths were removed. A completed in-place edit can
 * safely downgrade to superseded cleanup; crashes and partial failures keep the stronger obligation.
 */
export declare function updateOwingPurge<T extends {
    updated: number;
    removed: number;
}>(db: MaintenanceDb | undefined, update: () => Promise<T>): Promise<T>;
/**
 * Runs a verified purge and clears durable debt only once the worker certified physical erasure (no orphan vector left,
 * WAL fully checkpointed and truncated). `pending` marks debt this caller just created. A clean store (no pending work,
 * no persisted debt, no leftover tombstones/orphans) never spawns the worker. Any inactive tombstone escalates to the
 * `removed` purge, whose verification refuses to certify while one remains. Debt no purge has compacted yet (including
 * an in-flight writer's) owes compaction even when this attempt deletes nothing, since an interrupted earlier purge may
 * have deleted rows without compacting; the VACUUM is owed only by `removed` debt. Only the settled tokens snapshotted
 * before the purge started are cleared, so debt a concurrent mutation records meanwhile, or an in-flight (`pending`)
 * mutation still owes, stays for the next purge. An incomplete purge throws, keeping the debt, so the sync fails closed
 * instead of certifying an index whose WAL may still hold erased plaintext; the purge marks its settled tokens
 * compacted first, so the retry re-verifies and truncates the WAL without rewriting the whole database again.
 */
export declare function purgeWithDebt(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments?: number, pending?: boolean): Promise<number>;
type ProjectedSyncStore = Pick<QMDStore, "syncProjectedCollection"> & MaintenanceStore;
type ProjectedSyncArgs = Parameters<QMDStore["syncProjectedCollection"]>;
export type ProjectionFootprint = {
    inactive: number;
    documents: number;
    content: number;
};
export declare function projectionFootprint(db: MaintenanceDb): ProjectionFootprint;
/**
 * Settles a projection mutation's conservatively recorded `removed` debt to what it actually did. `removed` (full
 * erasure, VACUUM) for a genuine withdrawal: a reported retraction or, given a full replace's `footprint`, a new
 * tombstone, a hard-deleted document, or a cleanup that may have hard-deleted tombstones a prior sync left (any inactive
 * document before it). An ordinary upsert or in-place rewrite, which only supersedes content, owes `superseded`, but
 * only when the mutating connection runs `secure_delete` (otherwise still `removed`); a mutation that changed nothing
 * owes nothing. Incremental upserts and retractions report every change, so they pass no footprint.
 */
export declare function projectionPurgeMode(db: MaintenanceDb, { written, withdrawn }: {
    written: number;
    withdrawn: number;
}, footprint?: {
    before: ProjectionFootprint;
    after: ProjectionFootprint;
}): QmdPurgeMode | false;
/**
 * QMD's projected-collection replace owing the `removed` purge BEFORE it can retract or rewrite indexed plaintext, then a
 * verified purge before the caller acknowledges the withdrawal: QMD's own `cleanup` drops the rows but leaves the
 * withdrawn tokens in FTS segment blocks, which only the debt-driven FTS optimize + VACUUM erase. A crash in between
 * leaves retried `removed` debt. Once the sync returns, its debt settles to what it actually did (see
 * {@link projectionPurgeMode}): an upsert-only sync owes the `superseded` purge (FTS optimize, no VACUUM) and a sync that
 * changed nothing releases its own token (a clean store never spawns the worker).
 *
 * "Changed" is not just `upserted + retracted`: `cleanup` also deletes tombstones a prior sync left inactive (and their
 * orphaned content) while reporting neither, so any inactive document before the sync, or any change in the document or
 * content row count across it, keeps the debt and runs the purge. A store without purge capability (`internal.db`) is
 * rejected BEFORE the projection is touched: a withdrawal must never be acknowledged without its verified purge.
 */
export declare function syncProjectedOwingPurge(store: ProjectedSyncStore, ...[collection, documents, options]: ProjectedSyncArgs): ReturnType<QMDStore["syncProjectedCollection"]>;
export {};
