/** LoopForge MCP — Session manager.
 *
 * Each McpSession = one complete multi-round loop.
 * SessionManager holds Map<sessionId, McpSession> and drives
 * the advance() cycle: extract → feedback → check stop → compile next.
 *
 * Since v2.14 the round state machine lives in RoundLifecycle
 * (round-lifecycle.ts). SessionManager owns "who may touch a session":
 * the in-memory registry, per-session serialization queue, and cross-process
 * lease fencing. RoundLifecycle owns "what happens to a session": crash
 * recovery, transaction execution, disposition result building, and the
 * advance pipeline. All round processing still goes through the
 * SessionManager → RoundDriver → RoundCoordinator path.
 */
import type { HostControl } from "../protocol.js";
import { type HostTransition } from "./host-control.js";
import { type SourceQuery, type SourceView } from "../source-views.js";
import { WorkContinuity } from "./continuity.js";
import { type TrustedInput, type ToolObservation } from "../protocol.js";
import type { DreamDelivery, LoopTerminalSink, SubmissionHandle, SubmissionReceipt } from "../protocol.js";
import { type HistoryPageQuery } from "../history-page.js";
import type { ReplayPage, ReplayWindowOptions } from "../replay.js";
import type { LoopStore } from "../loop-store.js";
import { FileWorkspaceCheckpointStore } from "../workspace-checkpoint.js";
import type { PolicyMetricsSnapshot } from "../policy-metrics.js";
import type { SessionStateStore } from "../storage.js";
import type { McpSession, McpSessionSummary, StartInput, AdvanceResult, InvocationInputs, ResumeInputs, SessionRegistry } from "./round-lifecycle.js";
import { type HistoryContext } from "../history-context.js";
import type { HeldHandleState } from "./submission-handle.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";
import { type OperatorAssistanceDiagnostic, type OperatorAssistanceFact, type PendingOperatorRequestView } from "../operator-assistance.js";
export type { McpSession, McpSessionSummary, StartInput, AdvanceResult, DreamOutcome, } from "./round-lifecycle.js";
/** Thrown when the server is shutting down and a request tries to register
 *  new work. The connection is closing, so this is never persisted. */
export declare class SessionClosedError extends Error {
    readonly code = "session_closed";
    constructor();
}
export declare class SessionManager implements SessionRegistry {
    private readonly maxToolResultBytes?;
    readonly continuity: WorkContinuity;
    private sessions;
    /** v4.1.0: one FIFO tail per durable loop identity. A restart may change the
     *  sessionId, so sessionId is not a safe serialization key. */
    private loopQueues;
    /** Control generation per loop. Only the synchronous control lane and lease
     *  loss bump it; ordinary queued mutations never invalidate each other. */
    private generations;
    /** Currently executing operations per loop. */
    private activeOperations;
    /** The control intent that invalidated the current generation (pause/stop/
     *  lease_lost). Read by a critical restore after its destructive region. */
    private controlIntents;
    /** One workspace (`process.cwd()`): evidence, checkpoint capture and restore
     *  are serialized across every loop. */
    private readonly workspaceMutex;
    private closing;
    private readonly loopStore;
    private sessionStore;
    private readonly ownerId;
    private readonly leaseMs;
    private readonly leaseRenewIntervalMs;
    private leaseTimer;
    private readonly lifecycle;
    private readonly terminalSinks;
    private readonly checkpointStoreFor;
    constructor(store?: LoopStore, sessionStore?: SessionStateStore, checkpointStoreFor?: (loopId: string) => FileWorkspaceCheckpointStore | undefined, maxToolResultBytes?: number | undefined);
    /** Stable process-local owner token used for cross-process session leases. */
    getOwnerId(): string;
    addTerminalSink(sink: LoopTerminalSink): () => void;
    /** Release owned sessions and stop lease maintenance. Idempotent. */
    close(): void;
    /** v4.1.0: bounded server shutdown. New work is refused, in-flight
     *  operations are aborted, every loop queue settles, and pending terminal
     *  notifications are flushed. `close()` remains the lease-releasing step.
     */
    shutdown(options?: {
        timeoutMs?: number;
    }): Promise<void>;
    /** Wait until the loop's in-flight operations have settled. A stop that was
     *  deferred by a critical restore uses this before reporting terminal facts;
     *  the wait is bounded so a misbehaving provider cannot hang the control
     *  lane. */
    waitForControl(loopId: string, timeoutMs?: number): Promise<void>;
    values(): Iterable<McpSession>;
    /** Register (or replace) a session in the in-memory registry. */
    upsert(session: McpSession): void;
    private findSessionEntry;
    /** Pair a history read (or startup scan) with the exact session it observed.
     *  Keep history verification outside the write lock. A heartbeat alone
     *  changes neither the owner nor the transaction. */
    private claimObservedSession;
    private claimSessionEntry;
    private requireSessionLease;
    /** Only the same uninterrupted lease can reuse a live object. A checkpoint
     *  can change the durable snapshot without rotating the submission handle. */
    private adoptSession;
    /** A stop, answer or recovery was prepared against an unleased session.
     *  Compare its full held transaction under the claim lock. If it changed,
     *  only resume may adopt the newer document and deliver its prompt. */
    private reclaimSession;
    private renewSessionLease;
    private renewOwnedLeases;
    private governanceInvalidResult;
    private leaseConflictResult;
    /** The persisted status is the durable control fence's expected value. It
     *  is read once when an operation starts, inside its queue. */
    private persistedStatus;
    private activeOpsFor;
    /** Synchronous control fence. Bumps the loop's control generation, records
     *  the intent, and aborts every operation that is not inside a destructive
     *  workspace region. No await: a control decision cannot interleave with a
     *  synchronous commit. */
    private invalidateLoop;
    /** The synchronous guard every write path runs. Cheap: registry identity,
     *  status, generation, lease presence and shutdown. Governance history is
     *  checked at the request's pre-write read; a control decision after that
     *  read always bumps the generation before it can write a terminal event. */
    private assertOperationCurrent;
    /** Run one mutation under its loop's FIFO. The queue is keyed by loopId so
     *  a restart that changes sessionId still serializes the same durable loop.
     *  Control paths never delete a queue entry; each operation removes only its
     *  own tail. */
    private runLoopMutation;
    create(input: StartInput, first?: TrustedInput): Promise<AdvanceResult>;
    private createLocked;
    /** v4.1.7: the ONE deliverability projection for a held prompt. Status'
     *  session and handle views both read it, so the same held transaction can
     *  never be described as usable by one and stale by the other. */
    getHeldHandleState(session: McpSession, context?: HistoryContext): HeldHandleState;
    /** v4.0.0: the current held handle, derived on demand. A read-only
     *  projection; never persisted. */
    getSubmissionHandle(sessionId: string, context?: HistoryContext): SubmissionHandle | null;
    /** v3.9.1: the most recent committed round's receipt for a loop, rebuilt
     *  from committed history. Rejected/terminated attempts are not history;
     *  their receipt exists only on their own response. This intentionally takes
     *  a known successor artifact only to report its actual preparation. */
    getLastSubmissionReceiptByLoopId(loopId: string, context?: HistoryContext, held?: RoundTransactionSnapshot | null): SubmissionReceipt | null;
    /** v4.1.0: ONE request-phase history snapshot for a read-only projection
     *  composed from several views (status, replay, stop). */
    historyContext(loopId: string): HistoryContext;
    get(sessionId: string): McpSession | undefined;
    /** Resolve a live session by its durable loop identity. `create` rejects a
     *  second live session for the same loop, so the scan is unambiguous. A
     *  persisted-only loop has no live session: call `resume` to rebuild it. */
    getByLoopId(loopId: string): McpSession | undefined;
    /** The pending request a paused session is waiting on. Read-only; used by
     *  status and by the operation refusals. A missing/unreadable record is
     *  reported as `unavailable`, never as an empty projection. */
    getPendingOperatorRequest(session: McpSession, context?: HistoryContext): PendingOperatorRequestView | null;
    /** The current held round's answered exchanges, full facts. This is the
     *  recovery view when the derived state file is missing or stale; the
     *  Vault record remains the authority. Read-only. */
    getOperatorAssistance(session: McpSession, context?: HistoryContext): OperatorAssistanceFact[];
    /** Read-only diagnostics for held assistance references that could not be
     *  paired into a complete request/response fact. Empty means there were no
     *  referenced exchanges, not that an unreadable record was silently dropped. */
    getOperatorAssistanceDiagnostics(session: McpSession, context?: HistoryContext): OperatorAssistanceDiagnostic[];
    getOperatorAssistanceStatus(session: McpSession, context?: HistoryContext): {
        operatorAssistance: OperatorAssistanceFact[] | null;
        operatorAssistanceDiagnostics: OperatorAssistanceDiagnostic[];
    };
    private projectOperatorAssistance;
    private operatorPendingView;
    private operatorPendingAdvanceResult;
    private operatorPendingResult;
    private assistanceRefusal;
    assistanceFailureRecord(result: AdvanceResult, session?: McpSession | undefined): Record<string, unknown>;
    /** Like next, check identity before interpreting the payload. Assistance
     *  also accepts a waiting session, and never treats a mismatch as a reply. */
    preflightAssistance(handle: unknown): {
        session: McpSession;
        handle: SubmissionHandle;
    } | {
        refusal: AdvanceResult;
    };
    /** A failed save or answer write must not leave a waiting loop leased. */
    private releaseWaitingLease;
    /** v4.1.5: open a durable operator question for the current held round.
     *
     *  The request entry and the paused session are two documents. The entry is
     *  written first; a crash before the session save is repaired by resume or
     *  by a retried request (same requestId). The session then holds no lease
     *  while it waits. */
    requestOperatorAssistance(handle: unknown, payload: {
        question: string;
        blocker: string;
        context?: string;
        attempted?: string[];
    }): Promise<Record<string, unknown>>;
    /** v4.1.5: deliver the operator's answer for a pending request. Writes the
     *  response entry, recompiles the SAME held round/attempt with the
     *  exchange, and returns the new prompt/handle. The response record is
     *  durable before the compile; a compile failure keeps the session paused so
     *  the same compile can be retried. */
    respondToOperatorAssistance(handle: unknown, requestId: string, response: string): Promise<AdvanceResult>;
    private assistanceAdvanceFailure;
    /** v4.1.5: a running session whose held attempt has an OPEN request is the
     *  request-first crash window. A write path must refuse with zero side
     *  effects; resume repairs the pause and returns the pending question. */
    private assistancePendingGuardResult;
    getLeaseStatus(loopId: string): Record<string, unknown> | null;
    /** v4.1.0: manual stop is a synchronous control decision.
     *
     *  - The control generation is bumped first, so no in-flight operation that
     *    has not passed its commit guard can write.
     *  - During a committed directive's destructive restore the stop is
     *    deferred: the restore is allowed to finish (a half-restored workspace
     *    cannot be retried by a stopped loop), then a success applies the stop.
     *    A failed restore instead leaves the loop stalled and resumable.
     *  - The loop queue entry is never deleted by a control path.
     */
    delete(sessionId: string, context?: HistoryContext): boolean;
    /** Finish a stop whose critical restore has settled. Called by
     *  RoundLifecycle after the destructive region. Returns false when another
     *  terminal decision (or a failed restore) owns the loop. */
    finalizeDeferredStop(session: McpSession): boolean;
    /** The ONE manual-cancel terminal writer. Everything after the synchronous
     *  intent bump is the durable stop decision. */
    private applyStop;
    /** Withdraw a failed delivery only while this process still owns exactly
     *  that idle prompt. No await between validation and the fenced save.
     *  In particular a delayed host error must not cancel a concurrent advance. */
    pauseIfHeld(sessionId: string, handle: unknown): ReturnType<SessionManager["pause"]> | null;
    /** v1.18: Pause a running session. The session state is persisted to
     *  vault so it survives process restarts. Returns the session status.
     *  Paused sessions cannot be advanced — they must be resumed first.
     *
     *  v4.1.0: the intent bump is synchronous and precedes the write. An
     *  in-flight operation sees the new generation at its next guard and cannot
     *  commit feedback/checkpoint/round after the pause. */
    pause(sessionId: string): {
        sessionId: string;
        round: number;
        status: string;
    };
    /** Persist session state to vault for cross-process recovery. Delegates to
     *  the round lifecycle, which owns the durable session document shape. */
    save(session: McpSession): void;
    /** Resume a loop from vault state.
     *  Reconstructs the session and compiles the prompt for the next round
     *  (async — compilation collects evidence through RoundDriver.prepare).
     *  Returns null if no session_state entry exists for this loopId. */
    resume(loopId: string, inputs?: ResumeInputs): Promise<AdvanceResult | null>;
    /** v1.18: Resume a paused session. Reconstructs from vault state and
     *  compiles the next prompt. Returns null if no paused session exists
     *  for this loopId. */
    unpause(loopId: string, inputs?: ResumeInputs): Promise<AdvanceResult | null>;
    /** Auto-resume all "running" sessions from vault on server startup.
     *  Scans vault for session_state entries, reconstructs each as an in-memory
     *  McpSession (without compiling — the next loopforge_next will do that).
     *  Returns the number of sessions resumed. */
    autoResumeAll(): number;
    list(): McpSessionSummary[];
    /** Loop directories this runtime reports but never reads or migrates. */
    listUnreadableLoops(): import("../loop-store.js").UnreadableLoop[];
    /** The compile context for this round.
     *
     *  v3.8.1: delegates to the SHARED implementation in round-lifecycle.ts —
     *  the runtime's submission boundary reads the same context (the
     *  criterion/constraint reference space is exactly the compiled set the
     *  prompt carried), and two copies would let the projection and the
     *  boundary disagree about it. */
    /** v4.0.4: read-only terminal summary of a persisted STOPPED loop.
     *
     *  Returns null unless the persisted session status is exactly "stopped":
     *  a running/paused/stalled loop without a live session must still go
     *  through `loopforge_resume`, so "no live session" is never mistaken for
     *  "already stopped". It never claims a lease, saves a session or writes
     *  history; the committed view supplies every field. */
    getStoppedLoopSummary(loopId: string, context?: HistoryContext): AdvanceResult | null;
    /** The persisted generation is independent of the held prompt. A tool
     * handle can be recovered by reading status, but cannot mint an executor. */
    hostState(loopId: string): HostControl | undefined;
    /** Private, read-only. Use the same visible inputs, recovery directives
     * and held position as an opening. The host cannot supply an identity. */
    hostRequestScope(loopId: string, handle: unknown): {
        source: string;
        requestId: string;
    } | null;
    transitionHost(loopId: string, handle: unknown, command: HostTransition): Promise<{
        control: HostControl;
        replay: boolean;
        submissionHandle: SubmissionHandle | null;
        work?: undefined;
    } | {
        control: HostControl;
        work: AdvanceResult | null;
        replay?: undefined;
        submissionHandle?: undefined;
    } | {
        control: HostControl;
        replay?: undefined;
        submissionHandle?: undefined;
        work?: undefined;
    } | {
        control: HostControl;
        submissionHandle: SubmissionHandle | null;
        replay?: undefined;
        work?: undefined;
    }>;
    getHistoryPage(loopId: string, query: HistoryPageQuery): Record<string, unknown>;
    getSourceView(loopId: string, view: SourceView, query?: SourceQuery): Record<string, unknown>;
    /** v3.8: Read-only per-round "why" view over committed facts. Never
     *  rebuilds history and never writes. */
    getExplain(loopId: string, round?: number, filter?: import("../protocol.js").HistoryFilter): Record<string, unknown>;
    /** Read-only end-of-loop audit (verification view). Never writes. */
    getAudit(loopId: string): Record<string, unknown> | null;
    /** v2.12: Policy metrics that survive restarts — vault-derived round
     *  statistics (A4 port) folded with this process's live observations.
     *  Non-durable fields (evidence, vault errors) come from live only. */
    getPolicyMetrics(loopId: string, context?: HistoryContext): PolicyMetricsSnapshot;
    getProjectedSessionStatus(loopId: string, fallback: McpSession["status"], context?: HistoryContext): McpSession["status"];
    private governanceMutationGuard;
    private isLeaseConflict;
    /** Get machine facts about a loop (in-memory or vault).
     *
     *  v3.8.1: this view used to report `goal_alignment`, `drift_detected`,
     *  `strategy_stability` and `task_continuity`. Every one was a
     *  text-similarity verdict rather than a fact, and two were degenerate in
     *  THIS method specifically: `task_continuity` was pinned to 1.0 because the
     *  request was built with `round: 1`, so `getPreviousRound(loopId, 0)`
     *  returned null and the code took its hardcoded `?? 1` branch; and
     *  `strategy_stability` was a literal `true`. What remains is counted
     *  directly from committed round flags. */
    getHealth(loopId: string, context?: HistoryContext): Record<string, unknown> | null;
    /** v4.0.0: the stable result for a missing/malformed handle. */
    private handleRequiredResult;
    private sessionNotFoundResult;
    private sessionStateResult;
    /** v4.1.4: a stalled session holds no lease (its stalled save released
     *  it), and loopforge_resume is how it continues. A write on it is refused
     *  with that fact, never reported as another owner's lease. Recovery and
     *  stop re-claim the lease themselves. */
    private stalledWithoutLease;
    /** v4.0.0: one stored-prompt re-delivery for next/recover. A held prompt is
     *  returned with the current handle and a warning; without one, the stable
     *  mismatch error carries the current handle when it exists. */
    private handleMismatchResult;
    private handleMismatchFailure;
    /** v4.0.0: the checkpoint variant: never re-deliver a prompt, never create a
     *  checkpoint. The current handle rides the error for re-anchoring. */
    private checkpointMismatchResult;
    /** v3.9.7: a pending rollback directive whose restore is not yet verified.
     *  Read-only; used before the queue/lease so a stale handle cannot mask the
     *  "call resume" recovery UX. */
    private restorePendingResult;
    /** Identity only, including when next has conflicting actions. No history,
     *  queue or lease access. Mutations must recheck the handle inside the queue. */
    preflightNext(handle: unknown, redeliver?: boolean): {
        session: McpSession;
        handle: SubmissionHandle;
    } | {
        refusal: AdvanceResult;
    };
    /** Core cycle: extract self-eval → record feedback → check stop → compile next.
     *
     *  v4.0.0: the caller supplies the ONE `submissionHandle`; identity is
     *  checked before the payload boundary and before the queue/lease heartbeat.
     *  `submission` is the RAW evaluation payload. The whole payload boundary
     *  still runs here, so every public caller gets the same strictness. */
    advance(handle: unknown, output: string, submission?: unknown, inputs?: InvocationInputs): Promise<AdvanceResult>;
    /** v4.0.5: recompile the held prompt for a new host-provided instruction.
     *  This does NOT submit an evaluation or advance the round: the exact held
     *  handle is required, and the same round/attempt/context boundary is
     *  preserved. The handle is re-checked inside the queue before the lease is
     *  renewed, so a stale handle has zero side effects. */
    recompileHeld(handle: unknown, instruction: string): Promise<AdvanceResult>;
    /** Trusted local interface. Never dispatch the caller's source identity via MCP. */
    receiveInput(handle: unknown, input: TrustedInput, mode?: "append" | "initialize"): Promise<AdvanceResult>;
    /** Private local provider API. A caller passes only an explicitly approved
     * result, never an Agent-supplied reference or an arbitrary transcript. */
    recordToolObservation(handle: unknown, record: ToolObservation): Promise<AdvanceResult>;
    /** Trusted host boundary. Never expose acknowledgement as an Agent tool. */
    confirmOpening(handle: unknown, deliveryRef: string, instanceId: string): Promise<AdvanceResult>;
    private receiveHeld;
    /** v4.1.4: rewrite the held round's Loop Memory without ending the round.
     *
     *  The handle is the only anchor (stale → `submission_handle_mismatch`
     *  without re-delivering a prompt). The patch's structure is checked before
     *  the queue; inside it, one history read feeds the held-prompt guards, the
     *  restore/governance guards, the dream validation (all before the lease
     *  heartbeat) and the recompile. A dream writes only the session's held
     *  snapshot: no Vault round, evidence, checkpoint, governance event or
     *  round/attempt change. */
    dream(handle: unknown, memoryPatch: unknown, delivery?: DreamDelivery): Promise<AdvanceResult>;
    /** v4.1.4: a dream refusal never re-delivers a prompt; the current handle
     *  rides the result so the caller can re-anchor. */
    private dreamMismatchResult;
    /** v4.1.4: stamp the dream block on a refusal so applied / no_effect /
     *  refused are distinguishable without inspecting the error envelope. */
    private dreamRefusal;
    /** v3.9.7: submit an Agent-initiated recovery. v4.0.0: the handle is the
     *  only anchor; shape and target visibility are checked before the
     *  queue/lease, and the exact handle is re-checked before lease renewal. */
    recover(handle: unknown, recovery: unknown, inputs?: InvocationInputs): Promise<AdvanceResult>;
    private recoveryDisabledResult;
    /** v3.9.7: Agent-created mid-round savepoint. v4.0.0: handle identity is
     *  checked before the queue and again before lease renewal; capture/save
     *  happen only after both. A checkpoint never changes the handle. */
    checkpoint(handle: unknown): Promise<Record<string, unknown>>;
    /** Replay timeline for a session — creates ReplayBackend from the stored backend. */
    replayTimeline(sessionId: string, context?: HistoryContext): Record<string, unknown>[] | null;
    /** v3.3.1: Replay a loop straight from the vault — no in-memory session
     *  needed. Time travel over committed rounds is a property of the store
     *  (ReplayBackend reads round documents), so a process restart must not
     *  revoke it: the session registry was an artificial prerequisite that
     *  made every vault loop unreplayable after restart.
     *  Returns null when the loop has no committed rounds. */
    replayByLoop(loopId: string, context?: HistoryContext): Record<string, unknown>[] | null;
    /** v4.0.2: a bounded replay page with its window metadata. `null` only when
     *  the session does not exist; an empty loop returns an empty page. */
    replayPage(sessionId: string, opts?: ReplayWindowOptions, context?: HistoryContext): ReplayPage | null;
    replayPageByLoop(loopId: string, opts?: ReplayWindowOptions, context?: HistoryContext): ReplayPage;
    /** v3.9.6: committed rollback directives for the replay view. They are
     *  events, not normal rounds; the timeline stays a normal-round projection. */
    replayRollbacks(loopId: string, context?: HistoryContext): Record<string, unknown>[];
}
//# sourceMappingURL=session.d.ts.map