import { randomUUID } from "node:crypto";
import { hasInactiveDocuments, hasPendingPurgeRows, purgeQmdStore } from "./qmd-purge-worker.js";
/** The pre-per-token singleton row (`unblock_memory_maintenance`), migrated into one token row on first use. */
const LEGACY_PURGE_DEBT_KEY = "qmd_purge_debt";
/**
 * This process's debt owner (`pid:boot`). A `pending` row is an in-flight mutation: only a verified purge that ran after
 * its writer settled (`ready`) or died (an owner from a dead process) may certify it.
 */
const stateKey = Symbol.for("unblock-memory.qmd-purge-debt-state");
const processGlobal = globalThis;
const { owner: PURGE_DEBT_OWNER, liveMutations } = processGlobal[stateKey] ??= {
    owner: `${process.pid}:${randomUUID()}`, liveMutations: new Set(),
};
const maintenanceReady = new WeakSet();
export function ensureMaintenanceTable(db) {
    if (maintenanceReady.has(db))
        return;
    db.exec(`CREATE TABLE IF NOT EXISTS unblock_memory_purge_debt (token TEXT PRIMARY KEY, mode TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'ready', owner TEXT, compacted INTEGER NOT NULL DEFAULT 0)`);
    const columns = new Set(db.prepare("PRAGMA table_info(unblock_memory_purge_debt)").all()
        .map(column => column.name));
    // Pre-state rows were all recorded by settled (or dead) writers: they migrate as `ready`.
    if (!columns.has("state"))
        db.exec("ALTER TABLE unblock_memory_purge_debt ADD COLUMN state TEXT NOT NULL DEFAULT 'ready'");
    if (!columns.has("owner"))
        db.exec("ALTER TABLE unblock_memory_purge_debt ADD COLUMN owner TEXT");
    // Pre-existing rows never recorded a compaction: they owe one more (the next purge compacts them once).
    if (!columns.has("compacted"))
        db.exec("ALTER TABLE unblock_memory_purge_debt ADD COLUMN compacted INTEGER NOT NULL DEFAULT 0");
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'unblock_memory_maintenance'").get()) {
        const legacy = db.prepare("SELECT value FROM unblock_memory_maintenance WHERE key = ?").get(LEGACY_PURGE_DEBT_KEY);
        if (legacy !== undefined) {
            const value = String(legacy.value);
            let parsed = {};
            try {
                parsed = JSON.parse(value);
            }
            catch { /* Unrecognized legacy debt is still `removed` debt. */ }
            // Idempotent: a crash between these two statements re-imports the same token next time.
            db.prepare("INSERT OR IGNORE INTO unblock_memory_purge_debt(token, mode) VALUES(?, ?)")
                .run(typeof parsed.token === "string" ? parsed.token : value, parsed.mode === "superseded" ? "superseded" : "removed");
            db.prepare("DELETE FROM unblock_memory_maintenance WHERE key = ?").run(LEGACY_PURGE_DEBT_KEY);
        }
    }
    maintenanceReady.add(db);
}
function purgeDebtRows(db) {
    ensureMaintenanceTable(db);
    return db.prepare("SELECT token, mode, state, owner, compacted FROM unblock_memory_purge_debt ORDER BY token")
        .all();
}
/** Whether a foreign `pending` row's writer may still be mutating. */
function pendingOwnerAlive(owner) {
    const pid = Number(owner?.split(":", 1)[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    if (pid === process.pid)
        return false; // Same PID, but a previous process incarnation.
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code !== "ESRCH";
    }
}
/** Persisted purge debt in the QMD index itself, so it survives crashes, aborts and restarts between mutation and purge. */
export function readPurgeDebt(db) {
    return aggregatePurgeDebt(purgeDebtRows(db));
}
/** An unrecognized mode is still debt: the strongest purge certifies it. */
const strongestMode = (modes) => modes.every(mode => mode === "superseded") ? "superseded" : "removed";
function aggregatePurgeDebt(rows) {
    if (rows.length === 0)
        return undefined;
    return { mode: strongestMode(rows.map(row => row.mode)), tokens: rows.map(row => row.token) };
}
/**
 * Records settled purge debt (`ready`) as a fresh token row and returns the token: for a mutation that already
 * committed, or one in the same transaction. Concurrent writers never share a row, so no writer can release another's.
 */
export function recordPurgeDebt(db, mode) {
    ensureMaintenanceTable(db);
    const token = randomUUID();
    db.prepare("INSERT INTO unblock_memory_purge_debt(token, mode) VALUES(?, ?)").run(token, mode);
    return token;
}
/** Deletes exactly the given tokens: a writer's own no-op debt, or the snapshot a verified purge certified. */
function releasePurgeDebt(db, tokens) {
    if (!tokens.length)
        return;
    db.prepare("DELETE FROM unblock_memory_purge_debt WHERE token IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(tokens));
}
/**
 * Runs one mutation under its own `pending` debt token, recorded BEFORE the mutation can rewrite or delete indexed
 * plaintext. A concurrent purge never certifies a pending token (it may predate the commit), so a writer that commits
 * after a purge snapshot and then dies still leaves debt. Once the mutation settles the token flips to `ready`; a
 * mutation that changed nothing releases only its own token. A failed mutation may have partially committed: `ready`.
 */
export async function mutateOwingPurge(db, mode, mutate, changed) {
    if (!db)
        return mutate();
    ensureMaintenanceTable(db);
    const token = randomUUID();
    db.prepare("INSERT INTO unblock_memory_purge_debt(token, mode, state, owner) VALUES(?, ?, 'pending', ?)")
        .run(token, mode, PURGE_DEBT_OWNER);
    liveMutations.add(token);
    let debt = true;
    try {
        const result = await mutate();
        debt = changed(result);
        return result;
    }
    finally {
        // Even if SQLite cannot settle the row, this process can now certify it on retry.
        liveMutations.delete(token);
        if (!debt)
            releasePurgeDebt(db, [token]);
        else
            db.prepare("UPDATE unblock_memory_purge_debt SET state = 'ready', mode = ? WHERE token = ?")
                .run(debt === true ? mode : debt, token);
    }
}
/**
 * File updates owe full erasure until QMD reports whether any paths were removed. A completed in-place edit can
 * safely downgrade to superseded cleanup; crashes and partial failures keep the stronger obligation.
 */
export function updateOwingPurge(db, update) {
    return mutateOwingPurge(db, "removed", update, result => result.removed > 0 ? "removed" : result.updated > 0 ? "superseded" : false);
}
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
export async function purgeWithDebt(store, mode, changedDocuments = 0, pending = changedDocuments > 0) {
    const { db } = store.internal;
    const rows = purgeDebtRows(db);
    const settled = rows.filter(row => row.state !== "pending" ||
        !(row.owner === PURGE_DEBT_OWNER ? liveMutations.has(row.token) : pendingOwnerAlive(row.owner)));
    const snapshot = aggregatePurgeDebt(rows);
    if (!pending && !snapshot && !hasPendingPurgeRows(db))
        return 0;
    if (hasInactiveDocuments(db))
        mode = "removed";
    // An in-flight writer's `pending` token may commit after this snapshot: only its writer (or recovery) settles it.
    const tokens = settled.map(row => row.token);
    const owed = rows.filter(row => !row.compacted).map(row => row.mode);
    if (!snapshot || pending || (mode === "removed" && snapshot.mode !== "removed"))
        tokens.push(recordPurgeDebt(db, mode));
    if (pending)
        owed.push(mode);
    const compaction = owed.length > 0 && strongestMode(owed);
    // The purge marks `tokens` compacted if it cannot certify: never a live `pending` token, whose writer may commit later.
    const outcome = await purgeQmdStore(store, snapshot?.mode === "removed" ? "removed" : mode, changedDocuments, compaction, tokens);
    if (!outcome.completed) {
        throw new Error(`QMD purge incomplete (${outcome.reason ?? "unknown"}): purge debt retained for retry`);
    }
    releasePurgeDebt(db, tokens);
    return outcome.cleaned;
}
export function projectionFootprint(db) {
    const count = (sql) => Number(db.prepare(sql).get().n);
    return { inactive: count("SELECT COUNT(*) AS n FROM documents WHERE active = 0"),
        documents: count("SELECT COUNT(*) AS n FROM documents"), content: count("SELECT COUNT(*) AS n FROM content") };
}
/**
 * Whether the mutating connection zeroes freed pages (`secure_delete` = 1). `FAST` (2) and `OFF` leave a rewrite's freed
 * FTS pages, plaintext included, in the freelist, which only a VACUUM erases.
 */
function secureDeleteEnabled(db) {
    return Number(db.prepare("PRAGMA secure_delete").get()?.secure_delete) === 1;
}
/**
 * Settles a projection mutation's conservatively recorded `removed` debt to what it actually did. `removed` (full
 * erasure, VACUUM) for a genuine withdrawal: a reported retraction or, given a full replace's `footprint`, a new
 * tombstone, a hard-deleted document, or a cleanup that may have hard-deleted tombstones a prior sync left (any inactive
 * document before it). An ordinary upsert or in-place rewrite, which only supersedes content, owes `superseded`, but
 * only when the mutating connection runs `secure_delete` (otherwise still `removed`); a mutation that changed nothing
 * owes nothing. Incremental upserts and retractions report every change, so they pass no footprint.
 */
export function projectionPurgeMode(db, { written, withdrawn }, footprint) {
    const { before, after } = footprint ?? {};
    if (withdrawn > 0 || (before && after &&
        (before.inactive > 0 || after.inactive > before.inactive || after.documents < before.documents))) {
        return "removed";
    }
    const rewrote = written > 0 || (before && after && (after.documents !== before.documents || after.content !== before.content));
    if (!rewrote)
        return false;
    return secureDeleteEnabled(db) ? "superseded" : "removed";
}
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
export async function syncProjectedOwingPurge(store, ...[collection, documents, options]) {
    const db = store.internal?.db;
    if (!db || typeof db.prepare !== "function") {
        throw new Error(`Projected collection '${collection}' requires a purge-capable QMD store (internal.db): refusing to sync without a verified purge`);
    }
    const before = projectionFootprint(db);
    let settled = false;
    const result = await mutateOwingPurge(db, "removed", () => store.syncProjectedCollection(collection, documents, options), result => (settled = projectionPurgeMode(db, { written: result.upserted, withdrawn: result.retracted }, { before, after: projectionFootprint(db) })));
    // The settled token is already durable debt; the purge certifies it (or the leftovers a clean sync still finds).
    await purgeWithDebt(store, settled || "superseded", result.retracted, false);
    return result;
}
