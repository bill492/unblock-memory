# Runtime Performance Audit & Verified Fix Scopes (2026-12-15)

## Summary

Following a full-codebase audit of `@unblocklabs/unblock-memory` (`v0.31.12`) and its local indexing/retrieval backend `@unblocklabs/qmd` (`v3.4.0`), five independent Claude Opus 5.5 (`high` effort, read-only) verification passes audited every claimed bottleneck against existing privacy, durability, determinism, eval, and test contracts.

Every accepted fix below preserves existing security/privacy guarantees, respects the no-hardcoded-caps rule (all new concurrency/batch/page knobs are configurable via `defaults.json` + config, supporting `0` = unlimited where appropriate), and keeps default behavior backward-compatible unless the speedup is strictly behavior-preserving.

---

## Part 1 — `@unblocklabs/qmd` (`v3.4.0` → `v3.4.1`)

Source repo: `/Users/bek/Desktop/openclaw-plugins/qmd`

| ID | Area | Opus Verdict | Real Impact | Lean Fix Scope |
|---|---|---|---|---|
| **QMD-1** | `scanVectorMatches` body hydration (`src/store.ts`) | **VALID (high — bigger than claimed)** | Eliminates ~200 MB of discarded `content.doc` string allocations on K=4096 retry passes with long transcripts | Hydrate chunk metadata/paths **without** `content.doc` during the retry loop; fetch `content.doc` once for the final `<= requestedLimit` winning docs inside the read transaction (same pattern as `searchRankedFTS`). |
| **QMD-2** | `knnVecScan` `IN (SELECT DISTINCT ...)` (`src/store.ts`) | **VALID (medium/high on large unscoped indexes)** | ~3× faster vector KNN on large/mostly-unscoped indexes; drops `TEMP B-TREE FOR DISTINCT` | When `allowedPaths` is unset and requested collections hold ≥50% of active docs, run plain unfiltered `MATCH k=?` (hydration already re-applies all filters); if `candidateK` hits 4096 without enough results, fall back to one scoped pass so small-collection starvation (#791/#803) cannot return. Separately, rewrite `JOIN ... DISTINCT` to `EXISTS` to eliminate the temp B-tree. |
| **QMD-3** | `selectLexicalChunk` O(C×R) scan (`src/query.ts`) | **PARTIAL** | Low on small docs; up to ~26× faster on large transcripts with common terms | Exact two-pointer scan over sorted highlight ranges + zero-allocation non-whitespace loop + single-pass best-chunk selection preserving exact tie-breaking. Do **not** build a prefix array over `body` (`chunkDocumentAsync` chunks are not guaranteed to equal `body.slice(pos, pos+len)`). Add randomized old-vs-new equivalence test. |
| **QMD-4** | `insertEmbedding` & `reindexCollection` transactions (`src/store.ts`) | **PARTIAL** | Eliminates 32 commits/batch during embedding and 3×N commits on first-time indexing | Add batched `insertEmbeddings` (single immediate transaction, statements prepared once, cached active-doc check, keeping `DELETE FROM vectors_vec` for #598 idempotency) for the batch-success path while retaining single-row `insertEmbedding` for fallback/rollback tests. In `reindexCollection`, read/hash groups of 8 files outside DB and commit each group in one synchronous transaction before yielding. |

**Skipped in QMD:** `getContextForFile` N+1 (<1 ms at normal limits; `context` is asserted by public tests), default mtime/size skip in `reindexCollection` (breaks `cp -p` / `rsync -t`).

---

## Part 2 — `@unblocklabs/unblock-memory` (`v0.31.12` → `v0.31.13`)

### Batch A — Live Per-Turn & OODA Hot Path

| ID | Area | Opus Verdict | Real Impact | Lean Fix Scope |
|---|---|---|---|---|
| **UM-1** | OODA commit sync colliding with live recall (`src/ooda-plugin.ts`) | **VALID (high)** | Eliminates background sync/purge/embed contention right on top of live turn recall | Track active retrieval wakes in `contribute()` (decrement on settle or `deadlineMs`); defer commit-triggered `beginSessionSync` while active wakes > 0 and re-queue when count hits 0. Preserves privacy (read-time session re-check) and retry/backoff tests. |
| **UM-2** | OODA turn-1 cold stalls (`src/ooda-plugin.ts`) | **VALID** | Eliminates ~330 ms blocking `o200k` tokenizer build + turn-1 store open/sync stall | In OODA `start()`: register `scheduleO200kWarmup()` (matching `plugin.ts`) and kick off eager warmup `void track(runtime.getMemorySearchManager(i)).catch(warn)`. |
| **UM-3** | `#sync` purge holding `#operationChain` & cold vector worker respawn (`src/manager.ts`, `src/vector-read-worker.ts`) | **PARTIAL** | Prevents file-watch purges from blocking foreground searches and eliminates ~100–150 ms cold `vector-read-worker` respawn on next turn | Move `purgeWithDebt` in `#sync` out of `#enqueue` while keeping it inside `#serializeIndexWrites` + `finally` (matching `syncSessions`). In `withVectorReadFence`, if a warm reader was open before the fence, pre-start a fresh background reader after `fn()` completes (preserving reader-closed-during-WAL-truncate invariant). Keep FTS `optimize` intact. |
| **UM-4** | Serial lex → embed → vec per topic (`src/manager.ts`, `src/memory-candidates.ts`) | **PARTIAL** | ~15–120 ms saved per 3-topic turn by overlapping query embedding with synchronous BM25 | Start topic query embedding before synchronous BM25 (`lex`), then await embedding and run `scanVectorInWorker`; merge `lex` before `vec` to preserve exact RRF scores/tie order and ensure `vectorOtherMs >= 0`. |
| **UM-5** | `memory_search` judge concurrency fixed at 8 (`src/memory-tools.ts`, `src/memory-whisperer.ts`, `src/config.ts`, `defaults.json`) | **VALID (high)** | Cuts `memory_search` from 3 serial waves (20 candidates ÷ 8) to 1 wave (~1.5–3 s saved per search when configured) | Expose `retrieval.maxConcurrentJudgments` and `memoryWhisperer.maxConcurrentJudgments` (default `8` for backward compatibility, `0` = unlimited) and wire through `memory-tools.ts` / `memory-whisperer.ts`. Also run credential + manager lookup in parallel in `memory-tools.ts`. |
| **UM-6** | Unindexed Brightness expectations query (`src/expectations-store.ts`) | **PARTIAL (low, zero-risk)** | Direct index lookup when expectations table grows large (4.5 ms at 20k → <0.2 ms) | Add additive partial index `idx_expectations_agent_resolved_source` on `expectations(agent_id, json_extract(evidence_json, '$.sourcePath')) WHERE status != 'open'`. |

### Batch B — O(N²), Write-Lock & Main-Thread Stalls

| ID | Area | Opus Verdict | Real Impact | Lean Fix Scope |
|---|---|---|---|---|
| **UM-7** | `peopleSourceRevision` full audit-log scan inside `BEGIN IMMEDIATE` (`src/people-learning-store.ts`) | **VALID (high)** | 100×–1000× faster revision check; eliminates unbounded write-lock blocking on `unblock-memory.sqlite` | Keep row-hashing the 4 mutable tables; for append-only `person_dossier_changes`, hash `COUNT(*)` and `MAX(rowid)` instead of `SELECT *` + `JSON.stringify` + SHA-256 of full before/after dossier blobs. Preserves `people-learning.test.ts:386` exact semantics. |
| **UM-8** | `intensityReader` O(N²) SQL aggregate (`src/emotion-baselines.ts`, `src/emotional-salience.ts`) | **VALID (high)** | 10k grades: ~50M index-row visits (seconds) → milliseconds | Extract shared O(N log N) Fenwick-tree stats helper (tracking count + running sum for mean) and use it in `intensityReader`, preserving `rubric =`/`model =` SQL `NULL` semantics (`=` rather than `IS`). |
| **UM-9** | `memory_events_search` sync gateway blocking + per-row scratch FTS (`src/events-reader.ts`, `src/events-tools.ts`, `src/openclaw-events-tools.ts`) | **VALID (high)** | Unblocks gateway event loop + enables abort cancellation + ~2–3× faster FTS matching on OODA/fallback scans | Make `searchEventTranscripts` async, propagate `signal`, yield via `setImmediate` every configurable `eventsTools.yieldEveryRows` rows (`default: 200`, `0` = no yield). Batch scratch-SQLite FTS5 matching by configurable `eventsTools.matchBatchRows` (`default: 64`, `0` = full page) preserving exact FTS5 `remove_diacritics` semantics. |

### Batch C — Steward & Background Pipeline Wins

| ID | Area | Opus Verdict | Real Impact | Lean Fix Scope |
|---|---|---|---|---|
| **UM-10** | Steward Crystals 12-row worker churn + unindexed duplicate scan (`src/steward-crystals.ts`, `src/steward-config.ts`, `src/analysis.ts`, `defaults.json`) | **PARTIAL (medium)** | ~4× fewer cold worker spawns per cluster read + indexed duplicate lookup | Add configurable `steward.crystals.readPageSize` (default `50`, `0` = whole cluster in one page); stop deriving page size from `maxMembersPerCluster=12`. Keep second hydration privacy re-check and `duplicateGroups` curation tasks. Add index on `memory_analysis_duplicate_occurrences(run_id, canonical_hash, canonical_seq)`. |
| **UM-11** | Response Audit full parse on unchanged sessions + serial episode judging (`src/response-episodes.ts`, `src/response-audit.ts`, `src/response-store.ts`, `src/response-config.ts`, `defaults.json`) | **PARTIAL** | ~2–4× less CPU per unchanged tracked session; up to N× throughput on backlogs when configured | Two-phase `#read` when `previousRevision` is set & `admitSince === undefined`: Phase 1 streams into `streamingRowsHash` only (no `JSON.parse`/extractor) and returns `unchanged` on match (exact same hash, preserves in-place SQL edit detection). Add per-episode in-flight key tracking in `ResponseAuditStore` + configurable `responseAudit.episodeConcurrency` (default `1`, `0` = unlimited). |
| **UM-12** | Extraction fsync per unchanged session + serial validation packs (`src/extraction-worker.ts`, `src/extraction-store.ts`, `src/extraction-model.ts`, `src/extraction-config.ts`, `defaults.json`) | **PARTIAL** | Eliminates 1 write lock + fsync per unchanged session on hourly ticks; up to 5× faster chunk validation | Add read-only unchanged-session precheck before `store.checkpoint()` (requiring matching `complete_revision`, `policy_fingerprint`, `since >= extract_since`, unchanged metadata; keeping `verifyAnchors` privacy check). Add configurable `extraction.validatorConcurrency` (default `1`, `0` = unlimited) with sibling abort on first failure. |
| **UM-13** | Inside Out serial grading + People Shadow export I/O & unbatched enqueues (`src/inside-out.ts`, `src/inside-out-config.ts`, `src/steward-people-shadow.ts`, `defaults.json`) | **PARTIAL** | Configurable N× Inside Out backfill speedup; eliminates repeated disk read/parse/hash + autocommit fsyncs in People Shadow | Add configurable `insideOut.gradeConcurrency` (default `1`, `0` = unlimited), counting `maxInteractions` at dispatch and keeping purged/retryable rechecks before each call. In `steward-people-shadow.ts`, cache `readApprovedExport` per pass by hash/path and wrap `workStore.enqueue` loop in one `inTransaction`. |

---

## Explicitly Rejected / Skipped (Verified by Opus)

1. **Batching `judgeMemoryPassage` (`src/decision-ranking.ts`):** Violates documented/tested blind-judging contract (`docs/retrieval.md:394-400`, `tests/memory-search.test.ts:191`, `eval/memory-ranking/README.md:132`). Memory Whisperer already finishes 6 candidates in 1 round at concurrency 8.
2. **Merging Phase-1 `recallGate` / `safety` / `myTurn` (`src/whisperer-prompt.ts`):** Already run in parallel; different data, deadlines, and admission rules.
3. **Starting manager lookup during `planQueriesV2` (`src/memory-whisperer.ts`):** Breaks `tests/memory-whisperer.test.ts:1307` (no manager lookup when gate skips); warm lookup is microseconds, and eager startup warmup (`UM-2`) solves turn 1 cleanly.
4. **`llm.embedBatch` for 3 topic queries (`src/manager.ts`):** Allocates and trims extra embedding contexts in `qmd/dist/llm.js:1189-1243`, risking slower latency and breaking per-topic isolation/deadline cutoff.
5. **`PRAGMA data_version` caching on shared `unblock-memory.sqlite` (`extraction-store.ts`, `deep-thought-store.ts`):** Shared DB receives writes almost every turn (recall ledger, people, session sync), so cache hit rate is near zero; `extraction_fact_set.revision` only tracks `chatType` metadata edits.
6. **Skipping FTS5 `optimize` or keeping `vector-read-worker` open across purge:** Violates certified physical erasure tests (`qmd-purge-worker.test.ts`, `qmd-purge-debt.test.ts`, `vector-read-worker.test.ts:74`).
7. **Watermark-only skip in Response Audit (`src/response-episodes.ts`):** Breaks in-place SQL edit tests (`tests/response-audit.test.ts:494-542`).
8. **Parallelizing People Shadow / Overnight / Skills LLM loops:** Breaks `maxItems` budget enforcement, `"stop"` early exit, dossier dependencies, and privacy pause tests (`steward-people-shadow.test.ts:1404`).
9. **Replacing `tsc` with `tsgo` (`typescript-fast`) in `build`/`typecheck` (`package.json`):** `tsgo` is already used in `scripts/ci-test-shard.mjs:56`; `check-dist-parity.mjs` requires byte-identical TypeScript 5 output and `.d.ts` authority.
10. **Pushing `since`/`until` into SQL in `events-reader.ts`:** Event timestamp prefers JSON payload timestamp over `created_at`, so SQL filtering on `created_at` would alter results (`sessionId` is already pushed into SQL).
11. **Session sync partial reconcile batching (`src/session-sync.ts`):** Only runs on forced/upgraded reconciles; `syncProjectedCollection` deactivates absent paths (cannot preserve cold/failed docs), and outer transaction would contend with 250 ms hot-path writers.

---

## Verification & Release Plan

1. Implement **QMD-1..4** in `@unblocklabs/qmd`, run full test/lint/typecheck + Opus `claude-review`, release `v3.4.1` via GitHub Release → npm OIDC.
2. Implement **UM-1..13** in `@unblocklabs/unblock-memory`, bump `@unblocklabs/qmd` to `3.4.1`, run full `npm run preflight` + Opus `claude-review`, release `v0.31.13` via GitHub Release → npm OIDC.
3. Deploy `v0.31.13` (with `qmd@3.4.1`) to Bill (`billsmacmini`) and verify live health + benchmark timings against Bill's 124 MB QMD index.
