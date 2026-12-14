import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import { type ChoiceAnswer, type ChoiceQuestion } from "@unblocklabs/decisions";
import type { ChatType, UnblockMemoryConfig } from "./config.js";
import { type HostDecisionCredential } from "./decision-client.js";
import { type DeterministicSyncResult, type Expectation, type ExpectationChatType, type ExpectationKind, type ResolvedExpectationStatus } from "./expectations-store.js";
import { type StewardRunner, type StewardUsage } from "./steward-runner.js";
import { type PartialMessage, type StewardExcerptInput, type TranscriptRole } from "./steward-transcript.js";
import type { WorkStore } from "./work-store.js";
import type { SyntheticInputFilterConfig } from "./synthetic-input.js";
/**
 * Steward Expectations pass: a fenced `WorkStore` run (`kind='expectations'`, `scope=agentId`).
 *
 * 1. Always mirrors Captain's Log blockers and people todos into `expectations` (zero model cost), committed under the
 *    fence before any model call so a provider outage never delays them.
 * 2. With a `runner` + `databasePath`: extracts explicit commitments, predictions, blockers and decision-outcome
 *    hypotheses from unseen eligible sessions, one model call per audience — each channel/group conversation
 *    (`channel|group:<provider>:<accountId>:<nativeChannelId>`) and each DM (`direct:<provider>:<accountId>:<senderId>`)
 *    is its own audience; nothing is pooled into `workspace`. Only items grounded in opaque `s1..sN` refs are kept.
 * 3. With a `runner`: sweeps open overdue / due-soon / aging expectations — and any open item whose own conversation
 *    audience has new activity in this pass — against evidence from THEIR OWN audience
 *    (workspace items: channel conversations only) recorded since the item opened or was last swept, judging
 *    `still_open | kept | broken | right | wrong | expired` with a surprise score.
 * 4. Each successful extraction commits with its audience's cursors; a failed audience cannot replay other audiences.
 *    Sweep verdicts and their checkpoints publish together after the evidence boundary is verified.
 *
 * Separately, `resolveExpectationsFromCaptainsLog` closes workspace/channel expectations right after a Captain's Log
 * append, with one batched d1.2 `choice` call over the freshly distilled entries.
 */
export declare const EXPECTATIONS_KIND = "expectations";
declare const EXPECTATION_EXTRACTION_SCHEMA: Type.TObject<{
    expectations: Type.TArray<Type.TObject<{
        kind: Type.TUnion<[Type.TLiteral<"commitment">, Type.TLiteral<"prediction">, Type.TLiteral<"blocker">, Type.TLiteral<"decision_outcome">]>;
        summary: Type.TString;
        expectedState: Type.TString;
        dueAt: Type.TOptional<Type.TString>;
        subjectLabel: Type.TOptional<Type.TString>;
        keywords: Type.TOptional<Type.TArray<Type.TString>>;
        sessionRefs: Type.TArray<Type.TString>;
        /** Exact "at" of a cited message stating this occurrence, required to reopen a resolved item. */
        evidenceTimestamp: Type.TOptional<Type.TString>;
    }>>;
    skipReason: Type.TOptional<Type.TString>;
}>;
export type ExpectationExtraction = Static<typeof EXPECTATION_EXTRACTION_SCHEMA>;
declare const EXPECTATION_SWEEP_SCHEMA: Type.TObject<{
    judgments: Type.TArray<Type.TObject<{
        ref: Type.TString;
        verdict: Type.TUnion<[Type.TLiteral<"no_evidence">, Type.TLiteral<"still_open">, Type.TLiteral<"kept">, Type.TLiteral<"broken">, Type.TLiteral<"right">, Type.TLiteral<"wrong">, Type.TLiteral<"expired">]>;
        surpriseScore: Type.TNumber;
        resolutionNote: Type.TString;
        sessionRefs: Type.TArray<Type.TString>;
        /** The ISO "at" of the latest message supporting the verdict. */
        evidenceTimestamp: Type.TOptional<Type.TString>;
    }>>;
}>;
export type ExpectationSweep = Static<typeof EXPECTATION_SWEEP_SCHEMA>;
export type ExpectationsPassOptions = {
    agentId: string;
    /** WorkStore on the plugin memory database (`unblock-memory.sqlite`) that also holds Captain's Log and people tables. */
    workStore: WorkStore;
    owner: string;
    /** Optional: without it the pass is deterministic-only (no model cost). */
    runner?: Pick<StewardRunner, "complete">;
    /** The live OpenClaw agent database (`openclaw-agent.sqlite`). Required for session extraction and sweeps. */
    databasePath?: string;
    transcriptSource?: StewardExcerptInput["transcriptSource"];
    ignoreDueAt?: boolean;
    timezone?: string;
    intervalMinutes?: number;
    /** Session window per pass; `0` = all history. */
    lookbackMinutes?: number;
    /** Sweep open expectations due within this many minutes (overdue ones always qualify). */
    dueLeadMinutes?: number;
    /** Sweep open expectations older than this, due date or not. */
    sweepAfterMinutes?: number;
    /** Extraction sessions read per pass (`0` = unlimited). A capped pass resumes the unread rest next time. */
    maxSessionsPerRun?: number;
    /** Auto-expire mirrored Captain's Log blockers not re-captured within this many minutes (default 4320; `0` = never). */
    blockerAutoExpireMinutes?: number;
    /** Text character budget per session; `0` = unlimited. */
    maxCharsPerSession?: number;
    /** Open expectations judged per pass; `0` = unlimited. */
    maxSweepItems?: number;
    /** Open expectations judged per sweep model call (default 25; `0` = unlimited). */
    sweepBatchSize?: number;
    /** Character budget of session evidence per sweep model call (default 100000; `0` = unlimited). */
    maxSweepEvidenceChars?: number;
    /** Per model call; `0` = unlimited. */
    timeoutMs?: number;
    /** Defaults to `["direct"]`. Opting DMs in keeps each DM in its own strict `direct:<provider>:<accountId>:<senderId>` audience. */
    excludeChatTypes?: readonly ChatType[];
    /**
     * Session chat types whose conversations count as evidence when sweeping `workspace`-audience expectations (default
     * `["channel"]`, the safe multi-user choice; a 1:1 assistant can add `"group"` / `"direct"`; `[]` = none). Sessions
     * must also be read at all, i.e. not listed in `excludeChatTypes`.
     */
    workspaceSweepChatTypes?: readonly ChatType[];
    /** Disable either model stage (both default on when a runner is present). */
    extract?: boolean;
    sweep?: boolean;
    signal?: AbortSignal;
    leaseMs?: number;
    heartbeatMs?: number;
    syntheticInput?: SyntheticInputFilterConfig;
    /** Sweep evidence re-verification rounds before holding changed audiences (default 3; `0` = until stable). */
    maxVerifyAttempts?: number;
    /**
     * Mirror the agent's own work (Captain's Log `[BLOCKED]` rows, its own commitments) into expectations (default `true`).
     * Off under OODA, where `objectives` own it; world predictions and other people's commitments stay.
     */
    mirrorSelfWork?: boolean;
    onResolved?: OnExpectationsResolved;
    now?: () => number;
};
type PassOutcome = {
    status: "not_due" | "already_running" | "aborted";
} | {
    status: "deterministic_only" | "empty" | "completed";
} | {
    status: "failed";
    reason: string;
};
export type ExpectationsPassResult = PassOutcome & {
    sessions: number;
    deterministic?: DeterministicSyncResult;
    extracted: number;
    swept: number;
    resolved: number;
    nextDueAt?: number;
    usage?: StewardUsage;
};
type Message = {
    role: TranscriptRole;
    text: string;
    atMs: number;
};
type SessionExcerpt = {
    sessionId: string;
    chatType: ChatType;
    audienceKey: string;
    channel?: string;
    nativeChannelId?: string;
    senderId?: string;
    maxSeq: number;
    messages: Message[];
    /** The last message was only partly emitted; resume it here next pass. */
    partial?: PartialMessage;
};
export type ExpectationExcerptRead = {
    excerpts: SessionExcerpt[];
    /** Messages still owed by a character or session budget: the earliest one's time, which capture must not pass. */
    resumeAtMs?: number;
    /** Sessions of a known audience that could not be read (stale, cold, unreadable): their earliest in-window time. */
    unread?: {
        audienceKey: string;
        chatType: ChatType;
        atMs: number;
    }[];
    /** A character budget left messages unread: re-reading from `consumed` (and each excerpt's `partial`) continues it. */
    more?: true;
    /**
     * A conversation with owed in-window activity had no resolvable audience (e.g. its native channel id is not assigned
     * yet): left unconsumed, and its evidence may belong to any audience, so a sweep holds every due verdict and mark.
     */
    unattributedUnread?: true;
    /** Per session read, the sequence it is consumed through (its whole window unless the budget stopped it). */
    consumed?: Record<string, number>;
    /** The configured transcript database does not exist: nothing was read, so nothing may be certified as checked. */
    sourceUnavailable?: true;
    /**
     * With `watchGenerations`: the rewrite generation of each watched or consumed session that still exists, plus its
     * audience when this read computed one. A paged sweep compares them across pages to detect mid-sweep rewrites.
     */
    generations?: Record<string, {
        generation: string;
        audienceKey?: string;
        chatType?: ChatType;
    }>;
};
/**
 * Eligible messages, redacted, per session, each in its own strict audience. A session whose audience identity is
 * incomplete (no provider, account, or native channel / sender id) is skipped, never pooled, and left unconsumed
 * (`unattributedUnread`). `resumeAtMs` is set when `maxSessions` stopped the read before every session in the window
 * was considered, or a character budget left messages unread. Pure and structured-cloneable: runs on the steward
 * transcript worker (see `runStewardExcerptRead`).
 */
export declare function readExpectationExcerpts(input: StewardExcerptInput, ooda?: import("./ooda-transcript-reader.js").OodaTranscriptSource): ExpectationExcerptRead;
/** Scheduled Expectations pass. Only a live WorkStore attempt may write expectations or move the watermark. */
export declare function runExpectationsPass(options: ExpectationsPassOptions): Promise<ExpectationsPassResult>;
/** A just-appended Captain's Log entry (`id` is its `captains_log_entries` row). */
export type CaptainsLogResolveEntry = {
    id: string;
    topic: string;
    summary: string;
    blocked: boolean;
    channels: readonly string[];
    nativeChannels?: readonly string[];
    audienceKey: string;
    /** When the entry was captured; defaults to `nowMs`. Expectations opened after the newest capture are never judged. */
    capturedAtMs?: number;
};
declare const CAPTAINS_LOG_VERDICTS: {
    readonly still_open: {
        readonly definition: "The entries do not mention this expectation, leave it unverified, describe it only as discussed, planned, in progress or pending, or say it remains open or blocked.";
    };
    readonly resolved: {
        readonly definition: "The entries explicitly state that this obligation, blocker or action was completed, approved, fixed or satisfied (for a prediction or decision outcome: that it came true).";
    };
    readonly broken: {
        readonly definition: "The entries explicitly show that this commitment or prediction failed, was cancelled or rejected, or proved false.";
    };
};
type CaptainsLogVerdict = Extract<keyof typeof CAPTAINS_LOG_VERDICTS, string>;
type CaptainsLogQuestions = Record<string, ChoiceQuestion<CaptainsLogVerdict>>;
export type CaptainsLogDecisionState = {
    newCaptainsLogEntries: {
        topic: string;
        summary: string;
        blocked: boolean;
        channels: string[];
    }[];
    openExpectations: OpenExpectations;
};
type OpenExpectations = Record<string, {
    kind: ExpectationKind;
    channel?: string;
    summary: string;
    expectedState: string;
}>;
/** Seam for a batched d1.2 verdict call (defaults to `@unblocklabs/decisions` via `decideWithModel`). */
export type ExpectationDecide<S> = (state: S, questions: CaptainsLogQuestions, options: {
    timeoutMs: number;
    signal?: AbortSignal;
}) => Promise<{
    answers: Record<string, ChoiceAnswer<CaptainsLogVerdict> | undefined>;
}>;
export type CaptainsLogDecide = ExpectationDecide<CaptainsLogDecisionState>;
/** A committed model resolution (reported after its write), e.g. for the OODA Signal Bus. */
export type ResolvedExpectation = {
    item: Expectation;
    status: ResolvedExpectationStatus;
    surprise: number;
};
export type OnExpectationsResolved = (resolved: readonly ResolvedExpectation[]) => void;
export type ResolveFromCaptainsLogOptions = {
    /** The plugin memory database holding `expectations` and `captains_log_entries`. */
    db: DatabaseSync;
    agentId: string;
    newEntries: readonly CaptainsLogResolveEntry[];
    decisionModel: Pick<UnblockMemoryConfig["decisionModel"], "enabled" | "endpoint" | "model" | "apiKey" | "apiKeyFile">;
    /** Minimum probability of the chosen `resolved` / `broken` option before it is applied (default 0.85). */
    minConfidence?: number;
    /** d1.2 request deadline in ms (default 15000). `0` = no plugin-side limit; the decisions SDK still caps one request at 60 s. */
    timeoutMs?: number;
    /** Expectation chat types eligible for post-Captain's-Log d1.2 resolution (default `["workspace", "channel"]`). */
    chatTypes?: readonly ExpectationChatType[];
    /** Capture chat types allowed to supply evidence for workspace expectations (default channels only). */
    workspaceSweepChatTypes?: readonly ChatType[];
    /** Maximum open expectations judged per pass (default `0` = unlimited). */
    maxCandidates?: number;
    /** Open expectations per d1.2 call (default 24; `0` = all in one call). */
    batchSize?: number;
    signal?: AbortSignal;
    nowMs?: number;
    decide?: CaptainsLogDecide;
    /** OODA host provider key lookup for the default `decide` (after explicit config and the ambient Codex key). */
    hostCredential?: HostDecisionCredential;
    /** Fence paid dispatch and publication when processing a claimed outbox. */
    withFence?: (write: () => void) => void;
    onResolved?: OnExpectationsResolved;
};
export type ResolveFromCaptainsLogResult = {
    checked: number;
    resolved: number;
    skipped?: "disabled" | "no_credential";
};
/** `hostCredential` (OODA) is consulted only after explicit config and the ambient Codex key; never for a set `apiKeyFile`. */
export declare function defaultExpectationDecide<S>(model: ResolveFromCaptainsLogOptions["decisionModel"], hostCredential?: HostDecisionCredential): Promise<ExpectationDecide<S> | undefined>;
export type ExpectationVerdictOptions<S> = {
    db: DatabaseSync;
    agentId: string;
    candidates: readonly Expectation[];
    /** The fresh evidence, keyed by its state name (the question asks whether `evidenceKey` resolves each item). */
    evidenceKey: string;
    state(openExpectations: OpenExpectations): S;
    decide: ExpectationDecide<S>;
    minConfidence: number;
    timeoutMs: number;
    batchSize: number;
    nowMs: number;
    /** Resolution note label and `resolutionEvidence` (merged with `{ verdict, probability }`). */
    label: string;
    evidence: Record<string, unknown>;
    signal?: AbortSignal;
    withFence?: (write: () => void) => void;
    onResolved?: OnExpectationsResolved;
};
/**
 * Batched d1.2 `still_open | resolved | broken` over `candidates`, applying only `resolved` / `broken` answers at
 * `>= minConfidence` with calibrated surprise. Returns the number of rows committed.
 */
export declare function resolveExpectationVerdicts<S>(options: ExpectationVerdictOptions<S>): Promise<number>;
/**
 * Right after a Captain's Log append: one batched d1.2 `choice` per open expectation in the entries' audience,
 * closing only explicit `resolved` / `broken` outcomes at `>= minConfidence`. A mirrored blocker whose topic was re-captured as
 * still `blocked`, or that the new entries themselves created, is never judged. No entries or no candidates → no call.
 */
export declare function resolveExpectationsFromCaptainsLog(options: ResolveFromCaptainsLogOptions): Promise<ResolveFromCaptainsLogResult>;
export {};
