/** LoopForge MCP — Round lifecycle.
 *
 * The round state machine split out of SessionManager: crash recovery,
 * transaction execution, disposition result building, and the advance
 * pipeline. SessionManager owns "who may touch a session" (registry, queue,
 * leases); this class owns "what happens to a session" (state machine,
 * recovery, result building).
 *
 * The lifecycle depends on a narrow registry and explicit stores/providers;
 * session ownership, queues, and leases remain in SessionManager.
 */
import { LoopForgeEngine } from "../engine.js";
import type { CheckpointRef, EvidencePosture, LoopCompileRequest, DreamDelivery, LoopCompileResponse, LoopMemoryPatch, OperatorAcceptance, PromptArtifact, PromptContextMode, PromptContextReason, RecoveryRequest, RoundOutcome, SelfEvaluation, SubmissionDiagnostic, SubmissionHandle, SubmissionReceipt, LoopTerminalSink, StopReason } from "../protocol.js";
import type { PendingOperatorRequestView } from "../operator-assistance.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";
import { FileWorkspaceCheckpointStore } from "../workspace-checkpoint.js";
import { type CommittedHistory } from "../history.js";
import { type HistoryContext } from "../history-context.js";
import { type LoopMemoryEffect } from "../loop-memory.js";
import type { LoopStore, VaultEntry } from "../loop-store.js";
import type { SessionSaveOptions, SessionStateStore } from "../storage.js";
import { type OperationHooks } from "../operation.js";
/** Parse the session's operator-acceptance cursor leniently. A corrupt copy
 *  degrades to the committed root transaction; it never invents criteria.
 *  Exported for `doctor`, which resolves a loop's acceptance the same way. */
export declare function parseOperatorAcceptance(value: unknown): OperatorAcceptance | undefined;
export interface McpSession {
    /** v4.0.4: a LIVE key inside this process. It is persisted and rebuilt by
     *  `loopforge_resume`/`autoResumeAll`, but it is not the durable identity:
     *  relationships and recovery use `loopId`. */
    sessionId: string;
    /** The one durable loop identity. */
    loopId: string;
    /** The compile-time task text; the immutable operator objective is a
     *  separate committed fact (`OperatorAcceptance`). */
    task: string;
    engine: LoopForgeEngine;
    currentRound: number;
    maxRounds: number;
    status: "running" | "stopped" | "stalled" | "paused";
    createdAt: number;
    /** v4.1.5: why the session is paused. Absent on a running/stopped session;
     *  `manual` is the ordinary loopforge_pause. An operator-assistance pause
     *  also names the pending request below. */
    pauseReason?: "manual" | "operator_assistance";
    /** v4.1.5: the open operator request this paused session is waiting on. A
     *  reference only; the assistance record owns the question/response. */
    pendingOperatorRequestId?: string;
    /** v3.8.3: the trusted round-start fingerprint of every enabled command's
     *  entrypoint files, captured when the CURRENT in-flight round was prepared.
     *
     *  In-flight only: it never enters committed round history. It exists so the
     *  entrypoint check can be absolute (current content vs round-start content)
     *  rather than relative to a git delta that a gitignored entrypoint never
     *  appears in and a re-derived baseline could launder. Absent means the
     *  round runs without that arm — never a lost round. */
    entrypointTrust?: Record<string, string>;
    /** v3.9.7: operator-owned immutable acceptance, carried as a session cursor
     *  so a recovery that clears the held snapshot cannot lose it. The root
     *  committed round-1 transaction remains the authority. */
    operatorAcceptance?: OperatorAcceptance;
    /** Schema-versioned transaction for the prompt currently held by the agent. */
    roundSnapshot?: RoundTransactionSnapshot;
    /** The owner+epoch this live session may use to mutate the Vault. Absent
     *  only for custom stores without lease support. */
    leaseToken?: import("../lease.js").LeaseToken;
    /** v4.1.0: process-local control fact. Set synchronously by the control
     *  lane; never persisted and never read as history. */
    pendingControl?: "pause" | "stop" | "lease_lost";
    /** v4.1.0: once-guard for terminal sink notifications. A stop race must not
     *  notify the same terminal decision twice. */
    terminalNotified?: boolean;
}
/** v4.1.0: one in-flight mutation's control surface. The scheduling state
 *  lives in SessionManager; the lifecycle only reads and guards with it. */
export interface OperationContext extends OperationHooks {
    readonly operationId: string;
    /** The persisted session status when this operation started. Saves pass it
     *  to the durable control fence. */
    readonly expectedStatus?: McpSession["status"];
    /** The session-aware arm of `guard`: registry identity, status and lease. */
    guardSession(session: McpSession): void;
    /** Marks executeRestore's destructive region: the control lane may request
     *  a stop, but must let the bounded restore finish first. */
    beginCriticalSection(): void;
    endCriticalSection(): void;
    /** The control intent that superseded this generation, if any. */
    controlIntent(): "pause" | "stop" | "lease_lost" | null;
}
export interface McpSessionSummary {
    sessionId: string;
    loopId: string;
    round: number;
    status: "running" | "stopped" | "stalled" | "paused";
}
export interface StartInput {
    task: string;
    loopId?: string;
    maxRounds?: number;
    constraints?: string[];
    /** v3.9.4: initial local requirements, each becoming a stable `cr-*` anchor
     *  in the objective. Omit to keep the default criterion. */
    criteria?: string[];
    /** v4.1.1: the Operator's optional machine checks for criteria. Immutable
     *  for the loop; validated against the success criteria and configured
     *  after-capable commands at start. */
    criterionBindings?: Array<{
        criterion: string;
        verifyWith: string[];
    }>;
}
/** v4.0.5: the host's invocation-level input. It is carried into ONE prompt
 *  compilation/artifact and never stored as loop task, acceptance or history.
 *  The host owns cross-process persistence. */
export interface InvocationInputs {
    /** Trimmed, non-empty. An empty/whitespace value is `invalid_argument`. */
    currentUserInstruction?: string;
}
/** v4.0.5: resume/unpause transport input. `invocationLost` is the host's
 *  declaration that the original in-context retry invocation is gone; it is
 *  never persisted and only changes the context reason of the SAME attempt. */
export interface ResumeInputs extends InvocationInputs {
    invocationLost?: boolean;
}
/** v4.0.5: a structural defect in invocation input. The MCP handlers map this
 *  to `invalid_argument`; it is never a policy or round defect. */
export declare class InvocationInputError extends Error {
    readonly code = "invalid_argument";
}
/** v4.0.5: normalize the invocation instruction at the transport boundary.
 *  `undefined`/absent stays absent ("not provided"); non-string or
 *  empty/whitespace is a structural defect. The trimmed text is stored
 *  verbatim — no case folding, no internal-whitespace folding. */
export declare function normalizeCurrentUserInstruction(raw: unknown): string | undefined;
/** v4.0.5: normalize a whole transport input bundle before any state is read
 *  or mutated. */
export declare function normalizeInvocationInputs<T extends InvocationInputs>(inputs?: T): T | undefined;
/** v3.9.4: a structural defect in the start criteria argument. The MCP
 *  handler maps this to `invalid_argument`; it is never a policy defect. */
export declare class StartCriteriaError extends Error {
    details?: Record<string, unknown>;
    readonly code = "invalid_argument";
}
/** v3.9.4: normalize initial criteria at the start boundary.
 *
 *  - a non-array / non-string element is a structural defect (throws);
 *  - empty text is dropped with a warning;
 *  - duplicate normalized-exact text keeps the first spelling, with a
 *    warning (the stable id derivation would otherwise produce two entries
 *    with one `cr-*` id);
 *  - over `policy.evolution.max_start_criteria` is rejected before start;
 *  - an empty result is the caller's signal to keep the default criterion. */
export declare function normalizeStartCriteria(raw: unknown): {
    criteria: string[];
    warnings: string[];
};
/** v4.0.4: the terminal reason a manual `loopforge_stop` reports to the
 *  terminal sink and in its response. It is never persisted as a committed
 *  round fact, so status/resume after a restart still report "no committed
 *  terminal reason". One constant keeps the response and the sink aligned. */
export declare const MANUAL_STOP_REASON: "cancelled";
/** v4.1.4: the dream block on a dream response. The three legal outcomes
 *  (applied, no_effect, refused) are distinguishable without inspecting the
 *  error envelope: `applied` plus `reason`. */
export interface DreamOutcome {
    applied: boolean;
    reason: string;
    memory: LoopMemoryEffect | null;
    dreams_this_round: number;
    /** v4.1.7: the response mode actually used. Only an explicit `effect`
     *  request whose five safety conditions hold returns "effect". */
    delivery?: DreamDelivery;
    /** Why a requested `effect` was delivered as `full`. */
    delivery_fallback?: "held_prompt_changed" | "action_surface_changed" | "state_file_unavailable" | "operator_assistance_reference";
    /** The full state hash of the prompt this response describes. */
    stateHash?: string;
    /** The held attempt the dream belongs to. */
    attempt?: number;
}
/** v4.1.4: a dream that passed every read-only check and will change Loop
 *  Memory: the normalized patch and its effect on the held round's baseline. */
export interface DreamPlan {
    kind: "apply";
    patch: LoopMemoryPatch;
    effect: LoopMemoryEffect;
}
export interface AdvanceResult {
    sessionId: string;
    /** Durable loop identity, returned with the held prompt so a restarted
     *  agent can call `loopforge_resume` without reconstructing IDs. Absent on
     *  results that have no session (for example a missing-handle refusal). */
    loopId?: string;
    /** On a continue result this is the NEXT round being prepared; the
     *  `agentOutcome` field and the receipt describe the round that was just
     *  submitted. Use `submission_receipt.round_id` as the authoritative
     *  identity of the submitted round. */
    round: number;
    /** v4.0.0: the ONE transport anchor for the held attempt. Derived from the
     *  persisted snapshot; never persisted itself. Absent on terminal results. */
    submissionHandle?: SubmissionHandle;
    /** v3.9.7: the held transaction's before-image + mid savepoints. */
    checkpoints?: CheckpointRef[];
    /** v3.9.7: explicit fact when the automatic before-image failed. */
    beforeCheckpointError?: {
        code: string;
        detail: string;
    };
    prompt: string | null;
    /** v4.0.4: LoopForge's terminal reason. ONLY a `StopReason` — session
     *  state, handle/payload/session errors are reported through
     *  `sessionStatus`/`submissionError` and never masquerade as a stop reason. */
    stopReason?: StopReason;
    /** v4.0.4: the live session's status when the result is not a loop terminal
     *  reason. `paused`/`stopped`/`stalled` describe the SESSION, not a
     *  `StopReason`; `running` is present only where the caller needs the
     *  distinction. */
    sessionStatus?: "running" | "stopped" | "paused" | "stalled";
    /** v4.1.5: why a paused session is paused. */
    pauseReason?: "manual" | "operator_assistance";
    /** v4.1.5: the open operator request a paused session is waiting on. */
    pendingOperatorRequest?: PendingOperatorRequestView;
    /** v2.0.1: Human-readable context for why the loop stopped.
     *  Provides facts the agent can use to decide its next action,
     *  without LoopForge prescribing a specific behavior. */
    stopDetail?: string;
    level?: string;
    /** v4.0.2: the context boundary of the delivered prompt. Projected from the
     *  PromptArtifact, never re-derived by the lifecycle. Absent when this
     *  result carries no prompt. */
    contextMode?: PromptContextMode;
    contextReason?: PromptContextReason;
    /** The field-meaning table id this prompt was built against. */
    guidanceId?: string;
    /** v4.0.6: the Agent-declared outcome of the round this result is about. */
    agentOutcome?: RoundOutcome | null;
    /** v4.0.4: the Agent's declared should_continue of the same round. */
    agentShouldContinue?: boolean;
    warnings?: string[];
    /** v1.13: Enforcement action for this round. accept/reject/recovery.
     *  When "reject", the prompt contains a rejection notice and the agent
     *  must redo the same round. Round counter does NOT increment. */
    enforcementAction?: "accept" | "reject" | "recovery";
    /** v4.0.3: the ONE evidence posture of the round this result is about.
     *  Accepted rounds carry the persisted posture; a rejection carries its
     *  transient copy. Never a verdict about the agent's work quality. */
    evidencePosture?: EvidencePosture;
    /** v1.13: When enforcementAction is "reject", the reason why the round was
     *  rejected. */
    enforcementReason?: string;
    /** v3.9.7: the committed rollback directive facts and the verified restore
     *  that produced the redo prompt. The Agent does not restore the workspace;
     *  LoopForge already did. */
    recovery?: {
        backup?: import("../protocol.js").RecoveryBackupRef;
        transaction_id?: string;
        reason: string;
        target_checkpoint_id: string;
        redo_round: number;
        restore: {
            status: "verified";
            head?: string;
            previous_head?: string;
            safety_ref?: string;
            files_written: number;
            files_deleted: number;
            verified_at: number;
        };
    };
    /** v4.1.4: dreams the held round had recorded when a recovery abandoned it.
     *  A recovery patch is upsert-only, so those operations cannot be carried
     *  into the rollback document; this is the honest count. */
    discardedDreams?: number;
    /** v4.1.4: the outcome of one `loopforge_dream` call. `applied` is true only
     *  when the held snapshot was recompiled, saved and a new handle returned. */
    dream?: DreamOutcome;
    /** v3.8.1: set when the RUNTIME refused the submission before touching any
     *  state — the same `ToolErrorCode` as `stopReason`, plus the structured
     *  details a transport maps onto its error envelope. Produced by
     *  `validateSubmission` in submission-boundary.ts, which SessionManager
     *  runs before its queue and lease heartbeat. */
    submissionError?: {
        code: "evaluation_invalid" | "invalid_argument" | "session_not_found" | "submission_handle_required" | "submission_handle_mismatch" | "recovery_invalid" | "recovery_disabled" | "recovery_unavailable" | "checkpoint_invalid" | "checkpoint_unavailable" | "checkpoint_failed" | "checkpoint_limit" | "restore_failed" | "restore_pending" | "assistance_invalid" | "assistance_pending" | "assistance_request_mismatch" | "assistance_not_pending" | "assistance_already_answered" | "assistance_response_conflict" | "assistance_limit" | "assistance_unavailable"
        /** v4.0.4: another live process owns the session lease; this is a
         *  session error, not a loop terminal reason. */
         | "lease_conflict"
        /** v4.0.9: the committed governance projection cannot be read safely. */
         | "projection_incomplete" | "governance_write_failed" | "governance_attempt_already_decided" | "loop_already_terminal"
        /** v4.1.4: a dream's patch, cap, compile or save refused it. */
         | "dream_invalid"
        /** The held round already committed; resume reconciles. */
         | "round_already_committed";
        details: Record<string, unknown>;
    };
    /** v3.9.4: a prompt-projection code defect. This is NOT a submission
     *  refusal (the round may already be committed); the next prompt was not
     *  delivered and the session is stalled. The MCP envelope maps it to the
     *  `projection_incomplete` error code. */
    projectionError?: {
        code: "projection_incomplete";
        details: Record<string, unknown>;
    };
    /** v3.9.1: what this submission actually did. Returned by loopforge_next
     *  only; rebuilt from the transaction on a lost-response replay. */
    submission_receipt?: SubmissionReceipt;
}
/** v4.1.7: the facts a prepared prompt must carry so its derived state file
 *  can be published after the authoritative save (and replaced inline when
 *  publication fails). */
export interface StateFilePrepared {
    prompt: string;
    level: string;
    snapshot: RoundTransactionSnapshot;
    warnings: string[];
    stateFileContent?: string;
    entrypointTrust?: Record<string, string>;
    compileResponse?: LoopCompileResponse | null;
    artifact?: PromptArtifact;
}
/** Narrow view of the session registry the lifecycle may touch. The owning
 *  SessionManager implements this over its private Map, so the lifecycle
 *  never holds or mutates registry state directly. */
export interface SessionRegistry {
    get(sessionId: string): McpSession | undefined;
    values(): Iterable<McpSession>;
    upsert(session: McpSession): void;
    /** v4.1.0: finish a manual stop that was deferred until a destructive
     *  restore settled. The owner (SessionManager) owns lease claims, the
     *  cancelled governance event and registry removal. */
    finalizeDeferredStop(session: McpSession): boolean;
}
export interface RoundLifecycleDeps {
    store: LoopStore;
    sessionStore: SessionStateStore | undefined;
    registry: SessionRegistry;
    terminalSinks: Set<LoopTerminalSink>;
    /** Stable process-local owner token used for cross-process session leases. */
    ownerId: string;
    /** Session lease duration; stamped into saved session entries. */
    leaseMs: number;
    /** v3.9.7: per-loop checkpoint store. Absent disables automatic
     *  before-images (the round still runs with an explicit error fact). */
    checkpointStoreFor?: (loopId: string) => FileWorkspaceCheckpointStore | undefined;
}
export declare function buildLoopRequest(session: McpSession,
/** v4.0.5: the host's explicit invocation input for THIS compile. */
inputs?: InvocationInputs,
/** v4.1.0: compile for a round the session has not published yet. The
 *  caller publishes the cursor and snapshot atomically after the compile. */
roundOverride?: number): LoopCompileRequest;
export declare class RoundLifecycle {
    private readonly store;
    private readonly sessionStore;
    private readonly registry;
    private readonly terminalSinks;
    private readonly ownerId;
    private readonly leaseMs;
    private readonly checkpointStoreFor;
    /** v4.1.0: terminal notifications still in flight, flushed by shutdown. */
    private readonly pendingTerminalNotifications;
    constructor(deps: RoundLifecycleDeps);
    /** v3.9.7: the one RoundDriver construction site. Every prepare must carry
     *  the per-loop checkpoint store, or no round can produce a before-image. */
    private driver;
    /** The ONE runtime governance writer. The event store owns idempotency and
     *  terminal exclusivity; this method only supplies the session fence. */
    private appendGovernance;
    private requireLease;
    private governanceFindingIds;
    /** Read-only governance gate for resume/unpause. An unsupported document or
     *  a self-contradictory event log must never be resumed silently. */
    private governanceGuard;
    /** v3.9.1: the before facts of the round being submitted, from the SAME
     *  history window the compile uses. Works on a replay too: rounds below the
     *  logical round exclude the round itself. */
    private beforeFactsFor;
    /** v3.9.1: derive this submission's receipt from the transaction and the
     *  shared read model. Never writes and never invents an applied effect. */
    private buildReceipt;
    /** Persist session state to vault for cross-process recovery.
     *  The filtered vault and replacement entry are written once under the
     *  backend lock, so recovery never observes the old two-write gap. */
    save(session: McpSession, options?: Partial<SessionSaveOptions>): void;
    /** v4.1.0: a mutation save carries the operation's durable control fence.
     *  Callers that have no operation (startup/offline repair) keep the plain
     *  save contract. */
    private saveWithOperation;
    /** Reconstruct a McpSession from a vault session_state entry.
     *  Returns null if the entry is not "running" status.
     *  Shared by resume() and autoResumeAll(). */
    reconstructSession(entry: VaultEntry, allowPaused?: boolean,
    /** v4.1.0: the resume request's ONE history snapshot. */
    context?: HistoryContext): McpSession | null;
    /** Apply a prepared round to the session, persist, and build the result.
     *  Shared by reconcileCommittedRound, resume, and unpause — the three
     *  compile-then-persist tails were previously copy-pasted. */
    /** v3.8.3: capture the trusted entrypoint baseline for the round about to be
     *  prepared.
     *
     *  Called wherever a NEW round is installed and NEVER for a same-round
     *  retry: a retry must keep measuring against the state the round started
     *  in, or the first rejection would silently re-baseline itself. What is
     *  captured here is therefore the round's own start, taken before the agent
     *  receives the prompt.
     *
     *  Best-effort: an unreadable policy or an unresolvable command must leave
     *  the round without the absolute arm, not fail the preparation. */
    /** v4.0.3: seed the round-start entrypoint baseline. Public so the start
     *  path can seed BEFORE the first prompt is delivered; a missing baseline
     *  must never be re-derived from an already-modified workspace. */
    seedEntrypointTrust(session: McpSession): void;
    /** v4.0.3: warnings for a resumed round whose trusted baseline is absent.
     *  The workspace may already have been modified; re-capturing it would
     *  launder the change, so the round runs with the Git-delta arm only. */
    private resumeWarnings;
    /** v3.9.7: operator acceptance and branch identity travel with the session
     *  cursor (not only the held snapshot). Every prepare carries them forward;
     *  a recovery that clears the held snapshot must not reset the branch to
     *  root or lose the operator's acceptance surface. */
    private prepareOptions;
    /** Project a driver-prepared round onto the publication facts. */
    private stateFileFacts;
    /** v4.1.7: publish the derived state file AFTER the authoritative session
     *  save. A publication failure never rolls back that save: LoopForge
     *  recompiles the SAME held prompt as `state_file_unavailable` (its own
     *  fact, never Agent input), saves the inline replacement and delivers it
     *  with a warning. Never deliver a dangling reference or an unsaved
     *  replacement if this second step also fails. */
    publishPreparedStateFile(session: McpSession, prepared: StateFilePrepared, operation?: OperationContext, history?: CommittedHistory): Promise<{
        prepared: StateFilePrepared;
        warning?: string;
    }>;
    private persistPrepared;
    /** v4.0.2: the context boundary carried by a prompt-bearing result. It is
     *  a PROJECTION of the artifact that produced the prompt — never a second
     *  derivation from live session state. */
    private contextFacts;
    /** v3.9.7: execution metadata attached to every held/prepared prompt. These
     *  are transport facts, never prompt governance content. v4.0.0: the anchor
     *  itself is the separate `submissionHandle`; this bundle owns only the
     *  checkpoint facts. */
    private transactionFacts;
    /** v4.0.0: the transport handle for the current held snapshot, or absent. */
    private heldHandle;
    /** v4.0.0: return the exact stored prompt plus the CURRENT handle. This is
     *  the ONE path that re-delivers a prompt without compiling. It fails closed
     *  unless the full held predicate holds (phase, round, attempt, rendered
     *  prompt), so a committed/terminated/retrying snapshot can never masquerade
     *  as held. The warning is appended without mutating the artifact. Public so
     *  SessionManager can use it on its pre-queue stale-handle path. */
    heldPromptResult(session: McpSession, warning?: string,
    /** v4.1.0: when absent (the pre-queue stale-handle path), the redelivery
     *  carries the prompt/handle only — no history read, no receipt. */
    context?: HistoryContext): AdvanceResult | null;
    /** Reconcile the crash window where feedback committed but session_state
     *  still points at the old prompt. Returns null when no commit is pending.
     *  v3.7: async — the continue-after-crash branch compiles through
     *  RoundDriver.prepare (the sync prepareSync fallback was removed). */
    private reconcileCommittedRound;
    /** v3.9.7: a committed directive with no verified redo snapshot must be
     *  completed BEFORE any ordinary compile/held-prompt path. The restore and
     *  redo prepare are idempotent; a verified held redo prompt is returned
     *  without re-checking the workspace (the Agent may already have worked). */
    private completePendingRecovery;
    /** v4.0.5: the zero-side-effect refusal for a cold handoff whose held retry
     *  facts are missing or inconsistent. Nothing is saved, compiled or
     *  advanced; the held snapshot and handle are unchanged. */
    private invocationRecoveryUnavailable;
    /** v4.0.5: map a compile failure onto the existing stalled/coverage result.
     *  Returns null for an unexpected error so the caller can rethrow it. */
    private compileStalledResult;
    /** Inline prompts have no reference to repair. Only reproduce the held
     *  compilation if the expected path or exact file bytes changed. A match
     *  repairs just the derived file and never saves or rotates the handle. */
    private ensureHeldStateFile;
    private heldPromptWithInputs;
    /** v4.0.5: the public `loopforge_next` instruction-recompile entry. It only
     *  recompiles the held prompt for a new invocation instruction: no
     *  submission, no round/attempt change, no evidence collection. The handle
     *  was validated by SessionManager before its queue and lease heartbeat. */
    recompileHeldWithInstruction(session: McpSession, instruction: string, operation?: OperationContext, context?: HistoryContext): Promise<AdvanceResult>;
    /** v4.1.5: publish an operator answer into the SAME held round/attempt. The
     *  response record is already written; this compiles the same prompt with
     *  the new exchange and returns the new handle. A compile failure keeps the
     *  session paused (the caller restores it) so the fact can be retried. */
    recompileHeldForOperatorResponse(session: McpSession, held: RoundTransactionSnapshot, requestId: string, operation: OperationContext, context: HistoryContext): Promise<AdvanceResult>;
    /** The committed view of a held round on its own branch. A
     *  held prompt whose round already committed is a STALE view: a crash
     *  landed between the Vault commit and the session save, and
     *  `autoResumeAll` restored the OLD held snapshot. */
    private committedHeldView;
    /** Refuse to act on a stale held prompt. Re-keying it (dream,
     *  instruction recompile) would bypass the transactionId replay check, so
     *  the next submission would overwrite the committed evaluation; a recovery
     *  from it would abandon a committed round the Agent has not seen. Resume
     *  reconciles the commit instead. SessionManager runs it for a recovery
     *  BEFORE the target lookup, so a stale view never reaches target checks,
     *  a lease renewal or a directive. */
    committedHeldGuard(session: McpSession, held: RoundTransactionSnapshot, history: CommittedHistory): AdvanceResult | null;
    private committedHeldResult;
    /** v4.0.5: compile a held prompt again without collecting evidence, writing
     *  the Vault, changing attempt/round or touching retry counters. */
    private recompileHeldPrompt;
    /** The guards every path that replaces a held prompt shares —
     *  `loopforge_dream` and every held recompile (instruction-only next, a new
     *  resume/unpause instruction, a lost invocation). Escalation comes from the
     *  held retry context, not a counter: after a restart the same snapshot must
     *  still compile with the same boundary. So: re-sync it, refuse a held round that already
     *  committed, and refuse an attempt whose rejection is already decided.
     *  ONE history read is supplied by the caller. */
    heldRecompileGuard(session: McpSession, held: RoundTransactionSnapshot, history: CommittedHistory): AdvanceResult | null;
    /** v4.1.4: the committed rejection that already decided the held attempt
     *  while the session has not moved to its retry, or null. A crash between
     *  the governance event and the retry snapshot's save leaves exactly this
     *  state. */
    private decidedRejection;
    /** v4.1.4: refuse a submission for a decided attempt. SessionManager runs it
     *  before the lease heartbeat too, so the refusal writes nothing and a
     *  stalled session gets this answer rather than a lease conflict. */
    decidedAttemptGuard(session: McpSession, history: CommittedHistory): AdvanceResult | null;
    /** v4.1.4: the ONE refusal for a held attempt whose rejection is committed
     *  but whose retry state was never saved (a crash between the governance
     *  event and the session save). The attempt cannot be resubmitted, and
     *  resume fails closed rather than fabricate the rejected attempt's findings
     *  or posture — so the refusal names the exits that work. */
    private decidedAttemptResult;
    /** v4.1.4: resume/unpause fail closed on a committed rejection without its
     *  retry state. The held handle rides the stalled result, because a
     *  recovery directive is one of the two exits that still work. */
    private governanceRecoveryIncompleteResult;
    /** v4.1.4 (plan §二.2 step 1): the structural half of a dream's validation
     *  — shape and the DREAM operation ceiling. It needs no history, so
     *  SessionManager runs it before the queue and the lease heartbeat: a
     *  malformed patch has zero side effects and the same handle stays valid. */
    dreamStructureRefusal(session: McpSession, held: RoundTransactionSnapshot, rawPatch: unknown): AdvanceResult | null;
    /** v4.1.4: every dream decision that only READS — the per-round cap, the
     *  patch against the held round's dream-aware baseline, and no_effect.
     *  SessionManager runs it inside the queue but BEFORE the lease heartbeat,
     *  so a refused or no-effect dream writes nothing at all (not even the
     *  lease renewal). ONE history read is supplied by the caller. */
    planDream(session: McpSession, held: RoundTransactionSnapshot, rawPatch: unknown, context?: HistoryContext): {
        kind: "result";
        result: AdvanceResult;
    } | DreamPlan;
    /** v4.1.4: apply ONE planned dream to the held round. It never advances the
     *  round, collects evidence, writes a Vault round or runs a command. The
     *  candidate snapshot (held + this dream) is compiled first and installed
     *  only after the compile and the session save succeed; a failure reverts
     *  everything and never stalls the session (P6). */
    applyDream(session: McpSession, held: RoundTransactionSnapshot, plan: DreamPlan, operation?: OperationContext, context?: HistoryContext, delivery?: DreamDelivery): Promise<AdvanceResult>;
    /** v4.1.7: decide whether a requested `effect` delivery is safe. The rules
     *  compare only structural fields, stable identities and hashes — never the
     *  meaning of memory text. */
    private dreamDeliveryFacts;
    private dreamInvalid;
    /** v4.0.5: compile the retry prompt for a rejected attempt that has no held
     *  prompt (its retry compile failed before). This is the one path that
     *  creates the next attempt for such a session. */
    private prepareRetryWithInputs;
    /** v4.1.1: recompile the held prompt in cold context when the host declared
     *  the original invocation lost. A held fresh prompt is already clean
     *  context (idempotent no-op). A held `same_invocation` prompt is attempt 1
     *  of a continuing conversation, so there is no retry context to validate:
     *  it is recompiled directly as `fresh_invocation / invocation_recovery`.
     *  A held `same_round_retry` keeps its retry-context checks. A rejected
     *  attempt whose retry prompt never compiled is compiled for real.
     *  Instruction-only recompiles are handled by the unified held-prompt entry.
     *  One history read: the caller's request snapshot is reused. */
    private recompileForLostInvocation;
    /** A rejected round still owns its original before-image. Recover its next
     *  attempt through the same retry preparation used by a live rejection;
     *  ordinary prepare would recapture evidence and reset snapshot.attempt.
     *  v4.0.5: the instruction travels with the compile and is inherited from
     *  the rejected prompt within the same logical round. */
    private prepareMissingPrompt;
    /** Resume tail: the session has been reconstructed and registered. Reconcile
     *  a committed-but-undelivered round, restore the held prompt, or recover a
     *  missing prompt from current round state. v3.7: async — compilation runs
     *  through RoundDriver.prepare like unpause (the prepareSync fallback was
     *  removed); a failed compile now degrades to the same stalled terminal
     *  result unpause returns instead of persisting a null prompt.
     *  v4.0.5: an `invocationLost` retry is recompiled as a cold-context prompt
     *  for the SAME logical round/attempt, before the ordinary held-prompt path. */
    /** v4.1.5: publish a recorded operator answer after a restart or a failed
     *  compile. It only runs for a session that names a pending request; a
     *  paused session with no answer is returned as pending by the manager
     *  BEFORE this path. A missing/unreadable request fails closed. */
    private completeOperatorResponseRecovery;
    resume(session: McpSession, inputs?: ResumeInputs, operation?: OperationContext, context?: HistoryContext): Promise<AdvanceResult>;
    /** Unpause tail: the session has been reconstructed and registered with
     *  status "running". Reconcile a committed round, restore the held prompt,
     *  or compile the next prompt from the committed window. v4.0.5: the same
     *  invocation inputs and cold-handoff recompile apply here. */
    unpause(session: McpSession, inputs?: ResumeInputs, operation?: OperationContext, context?: HistoryContext): Promise<AdvanceResult>;
    /** The boundary supplies the typed evaluation. Free-text parsing is
     *  deliberately not part of the round state machine. */
    private extractEvaluation;
    /** Execute the round transaction and apply its held-snapshot result.
     *  MUTATES: session.roundSnapshot */
    private executeRoundTransaction;
    /** Build a rejection result: compile a retry prompt, persist, return.
     *  MUTATES: session.roundSnapshot, session.currentPrompt, session.currentLevel */
    private buildRejectionResult;
    /** v3.9.7: the workspace/state-dir facts shared by restore preflight and
     *  execution. The state directory is never part of the restored boundary. */
    private restoreContext;
    /** Execute the committed directive's restore, verify it, then compile the
     *  redo from the SAME baseline. The directive is never rewritten. */
    private runRestoreAndPrepare;
    /** Failed restore: the directive remains pending, no prompt exists, and the
     *  session is resumable. */
    private restoreFailedResult;
    /** v2.10: Build a recovery result. The directive is already committed;
     *  LoopForge executes and verifies the restore, then compiles the redo from
     *  the verified baseline. A failed restore leaves the directive pending and
     *  the session stalled — no redo prompt is ever issued unverified. */
    private buildRecoveryResult;
    /** v4.1.0: the result of a mutation superseded by the control lane. Nothing
     *  was committed by this operation; the session state is the authority. */
    private interruptedResult;
    /** v4.1.0: workspace-mutating phases run under the process-wide mutex. */
    private runWorkspace;
    /** v4.0.4: the ONE terminal stop-detail formatter. Live stop, termination,
     *  crash-recovered stop and resume-of-stopped read the same three fact
     *  blocks; a committed fact is described identically on every path. */
    private terminalFacts;
    /** v4.0.4: the terminal result of an already-stopped loop, built from
     *  committed history. This is the ONE read path for `resume` of a stopped
     *  loop: it reports the committed `StopReason` and renders the same three
     *  fact blocks as a live stop. A loop with no committed stop round reports
     *  the session status and says so instead of inventing a reason. */
    stoppedLoopResult(loopId: string, currentRound: number, context?: HistoryContext): AdvanceResult;
    /** Build a stop result: persist stopped/stalled status, notify sinks.
     *  MUTATES: session.status, session.currentPrompt */
    private buildStopResult;
    /** Compile the next round's prompt and advance the session.
     *  Includes the commit fence (pause/delete race guard) and context provider.
     *  MUTATES: session.currentRound, session.currentPrompt, session.currentLevel,
     *           session.evidenceBaseline, session.roundSnapshot */
    private advanceToNextRound;
    /** M4: mark a session stalled after its round committed but the next
     *  prompt could not be prepared/persisted. v4.0.0: the committed snapshot is
     *  NOT a held prompt, so this result carries no handle; the Agent must call
     *  `loopforge_resume`, which reconciles the commit and compiles the next
     *  prompt. Re-submitting an old handle can never resurrect the old round. */
    /** v4.1.5: a fail-closed operator-assistance state. The session stalls and
     *  the caller gets the stable assistance code instead of a projection code. */
    private stalledForAssistance;
    private stalledAfterCommit;
    private advanceUnlocked;
    /** v3.9.6: Agent-initiated recovery. The Agent selects the target; this
     *  method only validates it against committed facts, records the rollback
     *  directive and compiles the redo. It never runs ordinary verification or
     *  enforcement on the abandoned work. */
    recover(sessionId: string, recovery: RecoveryRequest, inputs?: InvocationInputs, operation?: OperationContext, context?: HistoryContext): Promise<AdvanceResult>;
    /** Execute the committed directive's restore and return the redo prompt. */
    private restoreAndPrepareRedo;
    /** Core cycle entry used by SessionManager.advance after the queue + lease
     *  dance: validate → extract → execute transaction → route disposition
     *  → advance to next round (continue) or return terminal result.
     *  v4.0.0: the submission identity (the exact held transaction) is validated
     *  by SessionManager before its queue and lease heartbeat. This entry point
     *  owns the round state machine and does not re-check anchors. */
    advance(sessionId: string, output: string, preExtractedEval?: SelfEvaluation, normalizationDiagnostics?: SubmissionDiagnostic[], submittedFields?: string[],
    /** v4.0.5: invocation input for the prompt compiled after this submission. */
    inputs?: InvocationInputs, operation?: OperationContext, context?: HistoryContext): Promise<AdvanceResult>;
    /** v4.1.0: terminal sinks run at most once per live session. A stop race
     *  (manual stop vs enforcement termination) must not deliver two terminal
     *  events for one loop. */
    notifyTerminalOnce(session: McpSession, stopReason: string): Promise<void>;
    /** Shutdown drain: wait for terminal notifications already handed to sinks. */
    flushTerminalNotifications(): Promise<void>;
    /** Write back loop knowledge to long-term memory.
     *  Uses shared base builder from policy.ts. Called when a loop terminates. */
    notifyTerminal(session: McpSession, stopReason: string): Promise<void>;
}
//# sourceMappingURL=round-lifecycle.d.ts.map