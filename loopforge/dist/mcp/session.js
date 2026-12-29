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
import { parseHostControl } from "./host-control.js";
import { compactNotice } from "../current-work.js";
import { isHeldUpdate, verifiedDelivery } from "../context-delivery.js";
import { readSourceView } from "../source-views.js";
import { requestSelectionIssue, priorInput, validTrustedInput, visibleInputs } from "../round-sources.js";
import { WorkContinuity } from "./continuity.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { encodeRoundTransactionSnapshot } from "../boundary-codec.js";
import { workspaceBoundaryHash } from "../workspace-boundary.js";
import { LoopForgeEngine } from "../engine.js";
import { priorTool, toolRef, validObservation } from "../tool-observations.js";
import { makeLoopObjective } from "../protocol.js";
import { governanceRejectionAtOrAfterAttempt, loadCommittedHistory, resolveTerminalCause, } from "../history.js";
import { GovernanceWriteError } from "../errors.js";
import { buildAudit } from "../audit.js";
import { buildExplain } from "../explain.js";
import { deriveCommittedSubmissionView } from "../submission-receipt.js";
import { getPolicy, validateLoopId } from "../policy.js";
import { validateCriterionBindings } from "../acceptance.js";
import { memoryFrame, loopMemoryStructureIssues, normalizeLoopMemoryPatch, validateLoopMemoryPatch, } from "../loop-memory.js";
import { isRecord, unique } from "../token-utils.js";
import { historyPage } from "../history-page.js";
import { ReplayBackend, replayDirectives } from "../replay.js";
import { FileLoopStore } from "../loop-store.js";
import { MAX_MID_CHECKPOINTS_PER_TRANSACTION, rootBranchId, } from "../round-transaction.js";
import { buildCancelledEvent } from "../governance-events.js";
import { DEFAULT_DREAM_DELIVERY, GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import { findCheckpointRef } from "../recovery.js";
import { buildCheckpointRef, CheckpointError, FileWorkspaceCheckpointStore, } from "../workspace-checkpoint.js";
import { resolveStateDirectory, runtimeWorkspacePaths } from "../policy.js";
import { needsRestore } from "./recovery-decision.js";
import { RoundDriver } from "../round-driver.js";
import { logEvent } from "../observability.js";
import { CompileFailureError, LegacyHistoryError, LoopExistsError, OperatorAcceptanceConflictError, StartFailureError, } from "../errors.js";
import { policyMetrics, derivePolicyMetrics, mergePolicyMetrics, } from "../policy-metrics.js";
import { SessionLeaseConflictError, VaultSessionStateStore, } from "../storage.js";
import { leaseTokenOf } from "../lease.js";
import { LegacyStoreError, StorageCorruptionError } from "../loop-store.js";
import { LOST_HANDLE_ROUTING } from "../recovery-guidance.js";
import { MANUAL_STOP_REASON, RoundLifecycle, StartCriteriaError, buildLoopRequest, InvocationInputError, withInputReceipt, normalizeInvocationInputs, normalizeStartCriteria, } from "./round-lifecycle.js";
import { loadHistoryContext, } from "../history-context.js";
import { OperationInterruptedError, WorkspaceMutex, } from "../operation.js";
import { validateSubmission } from "./submission-boundary.js";
import { heldHandleState, heldPromptSnapshot, makeSubmissionHandle, parseSubmissionHandle, validateSubmissionHandle, } from "./submission-handle.js";
import { buildOperatorAssistanceRequestEntry, buildOperatorAssistanceResponseEntry, deriveOperatorAssistanceRequestId, findOpenOperatorRequest, findOperatorRequestById, loadOperatorAssistance, OPERATOR_ASSISTANCE_LIMITS, } from "../operator-assistance.js";
/** Thrown when the server is shutting down and a request tries to register
 *  new work. The connection is closing, so this is never persisted. */
export class SessionClosedError extends Error {
    code = "session_closed";
    constructor() {
        super("The LoopForge server is shutting down.");
        this.name = "SessionClosedError";
    }
}
const SESSION_STATUSES = new Set(["running", "stopped", "stalled", "paused"]);
/** Compare the JSON representation of an encoded snapshot. In memory an
 *  optional property can still be present with value undefined. */
function snapshotDocument(encoded) {
    return encoded == null ? null : JSON.parse(JSON.stringify(encoded));
}
/** v4.1.4: the stable reason a dream guard refused a call. */
function dreamRefusalReason(result) {
    const reason = result.submissionError?.details.reason_code;
    if (typeof reason === "string" && reason.length > 0)
        return reason;
    return result.submissionError?.code ?? "refused";
}
// ── SessionManager ─────────────────────────────────────────────────────────
export class SessionManager {
    maxToolResultBytes;
    continuity = new WorkContinuity();
    sessions = new Map();
    /** v4.1.0: one FIFO tail per durable loop identity. A restart may change the
     *  sessionId, so sessionId is not a safe serialization key. */
    loopQueues = new Map();
    /** Control generation per loop. Only the synchronous control lane and lease
     *  loss bump it; ordinary queued mutations never invalidate each other. */
    generations = new Map();
    /** Currently executing operations per loop. */
    activeOperations = new Map();
    /** The control intent that invalidated the current generation (pause/stop/
     *  lease_lost). Read by a critical restore after its destructive region. */
    controlIntents = new Map();
    /** One workspace (`process.cwd()`): evidence, checkpoint capture and restore
     *  are serialized across every loop. */
    workspaceMutex;
    closing = false;
    loopStore;
    sessionStore;
    ownerId = `${process.pid}:${randomUUID()}`;
    leaseMs;
    leaseRenewIntervalMs;
    leaseTimer = null;
    lifecycle;
    terminalSinks = new Set();
    checkpointStoreFor;
    constructor(store, sessionStore, checkpointStoreFor, maxToolResultBytes) {
        this.maxToolResultBytes = maxToolResultBytes;
        this.loopStore = store ?? new FileLoopStore(getPolicy().backend.root_dir);
        const fileStore = this.loopStore instanceof FileLoopStore ? this.loopStore : undefined;
        let stateDir;
        if (fileStore) {
            try {
                stateDir = resolveStateDirectory(process.cwd(), getPolicy().backend.root_dir);
            }
            catch {
                // The normal lifecycle will report an invalid state directory. Keep
                // construction usable for read-only diagnostics and unit fixtures.
            }
        }
        this.workspaceMutex = stateDir ? WorkspaceMutex.forStateDirectory(stateDir) : new WorkspaceMutex();
        this.sessionStore = sessionStore ?? new VaultSessionStateStore(this.loopStore);
        const stores = new Map();
        this.checkpointStoreFor = checkpointStoreFor ?? (fileStore
            ? (loopId) => {
                let storeForLoop = stores.get(loopId);
                if (!storeForLoop) {
                    storeForLoop = new FileWorkspaceCheckpointStore(fileStore.loopDir(loopId), loopId);
                    stores.set(loopId, storeForLoop);
                }
                return storeForLoop;
            }
            : undefined);
        const mcpPolicy = getPolicy().mcp;
        this.leaseMs = Math.max(1, mcpPolicy.session_lease_ms);
        this.leaseRenewIntervalMs = Math.max(1, Math.min(mcpPolicy.session_lease_renew_interval_ms, this.leaseMs));
        this.lifecycle = new RoundLifecycle({
            store: this.loopStore,
            sessionStore: this.sessionStore,
            registry: this,
            terminalSinks: this.terminalSinks,
            ownerId: this.ownerId,
            leaseMs: this.leaseMs,
            ...(this.checkpointStoreFor
                ? { checkpointStoreFor: this.checkpointStoreFor }
                : {}),
        });
        if (this.sessionStore?.renewLease) {
            this.leaseTimer = setInterval(() => this.renewOwnedLeases(), this.leaseRenewIntervalMs);
            this.leaseTimer.unref?.();
        }
    }
    /** Stable process-local owner token used for cross-process session leases. */
    getOwnerId() {
        return this.ownerId;
    }
    addTerminalSink(sink) {
        this.terminalSinks.add(sink);
        return () => this.terminalSinks.delete(sink);
    }
    /** Release owned sessions and stop lease maintenance. Idempotent. */
    close() {
        if ([...this.activeOperations.values()].some((operations) => [...operations].some((operation) => operation.critical))) {
            // A destructive restore still owns the workspace and its lease. The
            // normal server shutdown waits for it; a direct close must not release
            // the lease underneath it.
            return;
        }
        if (this.leaseTimer)
            clearInterval(this.leaseTimer);
        this.leaseTimer = null;
        for (const session of this.sessions.values()) {
            if (session.leaseToken) {
                this.sessionStore?.releaseLease?.(session.loopId, session.leaseToken);
            }
        }
    }
    /** v4.1.0: bounded server shutdown. New work is refused, in-flight
     *  operations are aborted, every loop queue settles, and pending terminal
     *  notifications are flushed. `close()` remains the lease-releasing step.
     */
    async shutdown(options = {}) {
        this.closing = true;
        for (const operations of this.activeOperations.values()) {
            for (const operation of operations) {
                if (operation.critical)
                    continue;
                operation.controller.abort(new OperationInterruptedError("closing", "The LoopForge server is shutting down."));
            }
        }
        const timeoutMs = Math.max(1, options.timeoutMs ?? 5_000);
        const tails = [...this.loopQueues.values()];
        const critical = [...this.activeOperations.values()]
            .flatMap((operations) => [...operations])
            .filter((operation) => operation.critical)
            .map((operation) => operation.settled);
        let timer;
        try {
            await Promise.race([
                Promise.allSettled(tails),
                new Promise((resolveTimeout) => {
                    timer = setTimeout(resolveTimeout, timeoutMs);
                    timer.unref?.();
                }),
            ]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
        // A critical restore is deliberately non-abortable. Its lease must remain
        // held until the destructive workspace operation has fully settled, even
        // when the ordinary shutdown budget elapsed first.
        if (critical.length > 0)
            await Promise.allSettled(critical);
        await this.lifecycle.flushTerminalNotifications();
    }
    /** Wait until the loop's in-flight operations have settled. A stop that was
     *  deferred by a critical restore uses this before reporting terminal facts;
     *  the wait is bounded so a misbehaving provider cannot hang the control
     *  lane. */
    async waitForControl(loopId, timeoutMs = 10_000) {
        const deadline = Date.now() + Math.max(1, timeoutMs);
        while ((this.activeOperations.get(loopId)?.size ?? 0) > 0 &&
            Date.now() < deadline && !this.closing) {
            await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
    }
    // ── SessionRegistry (view for RoundLifecycle) ────────────────────────────
    values() {
        return this.sessions.values();
    }
    /** Register (or replace) a session in the in-memory registry. */
    upsert(session) {
        this.sessions.set(session.sessionId, session);
    }
    // ── Lease helpers ────────────────────────────────────────────────────────
    findSessionEntry(loopId) {
        return this.sessionStore?.load(loopId);
    }
    /** Pair a history read (or startup scan) with the exact session it observed.
     *  Keep history verification outside the write lock. A heartbeat alone
     *  changes neither the owner nor the transaction. */
    claimObservedSession(loopId, observed) {
        return this.loopStore.withLock(() => {
            const current = this.findSessionEntry(loopId)?.loop_lineage;
            const expected = observed.loop_lineage;
            if (!current || !expected || !isDeepStrictEqual({ ...current, lease_expires_at: undefined }, { ...expected, lease_expires_at: undefined }))
                return undefined;
            return this.claimSessionEntry(loopId);
        });
    }
    claimSessionEntry(loopId) {
        if (this.sessionStore?.acquireLease) {
            const entry = this.sessionStore.acquireLease(loopId, this.ownerId, this.leaseMs);
            if (!entry)
                return undefined;
            return { entry, token: leaseTokenOf(entry.loop_lineage) };
        }
        const entry = this.findSessionEntry(loopId);
        return entry ? { entry, token: null } : undefined;
    }
    requireSessionLease(session) {
        if (!session.leaseToken) {
            throw new GovernanceWriteError("governance_write_failed", "The session has no active lease; resume it before committing a decision.");
        }
        return session.leaseToken;
    }
    /** Only the same uninterrupted lease can reuse a live object. A checkpoint
     *  can change the durable snapshot without rotating the submission handle. */
    adoptSession(restored) {
        const live = this.sessions.get(restored.sessionId);
        const token = restored.leaseToken;
        if (live && live.loopId === restored.loopId && live.status === restored.status &&
            token && live.leaseToken?.ownerId === token.ownerId &&
            live.leaseToken.leaseEpoch === token.leaseEpoch) {
            return live;
        }
        this.sessions.set(restored.sessionId, restored);
        return restored;
    }
    /** A stop, answer or recovery was prepared against an unleased session.
     *  Compare its full held transaction under the claim lock. If it changed,
     *  only resume may adopt the newer document and deliver its prompt. */
    reclaimSession(session) {
        const snapshot = session.roundSnapshot
            ? snapshotDocument(encodeRoundTransactionSnapshot(session.roundSnapshot, workspaceBoundaryHash))
            : null;
        return this.loopStore.withLock(() => {
            const lineage = this.findSessionEntry(session.loopId)?.loop_lineage;
            if (!lineage || lineage.session_id !== session.sessionId ||
                lineage.current_round !== session.currentRound ||
                lineage.status !== session.status ||
                lineage.pause_reason !== (session.pauseReason ?? null) ||
                lineage.pending_operator_request !== (session.pendingOperatorRequestId ?? null) ||
                !isDeepStrictEqual(snapshot, snapshotDocument(lineage.round_snapshot))) {
                return undefined;
            }
            return this.claimSessionEntry(session.loopId)?.token ?? undefined;
        });
    }
    renewSessionLease(loopId, token) {
        if (!this.sessionStore?.renewLease)
            return true;
        try {
            return this.sessionStore.renewLease(loopId, token, this.leaseMs);
        }
        catch {
            return false;
        }
    }
    renewOwnedLeases() {
        for (const session of this.sessions.values()) {
            if (session.status !== "running" || !session.leaseToken)
                continue;
            if (!this.renewSessionLease(session.loopId, session.leaseToken)) {
                // The lease was lost or taken over. Drop write authority now AND
                // invalidate every in-flight operation for the loop: clearing only
                // the token would let an operation that already passed its guard
                // commit with a stale token after the evidence await.
                session.leaseToken = undefined;
                this.invalidateLoop(session.loopId, "lease_lost");
            }
        }
    }
    governanceInvalidResult(history) {
        const round = history.rounds.at(-1)?.round ?? 1;
        const detail = history.governance.invalidReason ?? "unsupported governance state";
        return {
            sessionId: "",
            round,
            prompt: null,
            sessionStatus: "stalled",
            stopDetail: `The governance projection is incomplete: ${detail}.`,
            submissionError: {
                code: "projection_incomplete",
                details: {
                    reason_code: "governance_projection_incomplete",
                    detail,
                },
            },
        };
    }
    leaseConflictResult(loopId, entry) {
        const lineage = (entry?.loop_lineage ?? {});
        const owner = entry?.loop_lineage
            ? entry.loop_lineage.lease_owner ?? "unknown"
            : "unknown";
        return {
            sessionId: "",
            round: typeof lineage.current_round === "number" ? lineage.current_round : 0,
            prompt: null,
            // v4.1.4: a released lease has no owner to wait for; resume re-claims it.
            stopDetail: owner === ""
                ? `No process holds the lease for loop "${loopId}" (it was released). ` +
                    "Call loopforge_resume to re-claim it."
                : `Another process (PID ${String(owner)}) holds the lease for loop ` +
                    `"${loopId}". Wait for the lease to expire or stop the other process.`,
            submissionError: {
                code: "lease_conflict",
                details: { loopId, owner: String(owner) },
            },
        };
    }
    // ── Per-loop mutation scheduler ──────────────────────────────────────────
    /** The persisted status is the durable control fence's expected value. It
     *  is read once when an operation starts, inside its queue. */
    persistedStatus(loopId) {
        const lineage = this.findSessionEntry(loopId)?.loop_lineage;
        const status = isRecord(lineage) ? lineage.status : undefined;
        return typeof status === "string" &&
            SESSION_STATUSES.has(status)
            ? status
            : undefined;
    }
    activeOpsFor(loopId) {
        let operations = this.activeOperations.get(loopId);
        if (!operations) {
            operations = new Set();
            this.activeOperations.set(loopId, operations);
        }
        return operations;
    }
    /** Synchronous control fence. Bumps the loop's control generation, records
     *  the intent, and aborts every operation that is not inside a destructive
     *  workspace region. No await: a control decision cannot interleave with a
     *  synchronous commit. */
    invalidateLoop(loopId, intent) {
        this.generations.set(loopId, (this.generations.get(loopId) ?? 0) + 1);
        this.controlIntents.set(loopId, intent);
        for (const operation of this.activeOperations.get(loopId) ?? []) {
            if (operation.critical)
                continue;
            operation.controller.abort(new OperationInterruptedError("superseded", `The operation was superseded by ${intent}.`));
        }
        for (const session of this.sessions.values()) {
            if (session.loopId === loopId)
                session.pendingControl = intent;
        }
    }
    /** The synchronous guard every write path runs. Cheap: registry identity,
     *  status, generation, lease presence and shutdown. Governance history is
     *  checked at the request's pre-write read; a control decision after that
     *  read always bumps the generation before it can write a terminal event. */
    assertOperationCurrent(operation, session) {
        if (this.closing) {
            throw new OperationInterruptedError("closing", "The LoopForge server is shutting down.");
        }
        if (operation.controller.signal.aborted) {
            throw new OperationInterruptedError("aborted", "The operation was aborted.");
        }
        if ((this.generations.get(operation.loopId) ?? 0) !== operation.generation) {
            throw new OperationInterruptedError("superseded", "The operation was superseded by a pause, stop, lease loss or shutdown.");
        }
        if (!session)
            return;
        if (this.sessions.get(session.sessionId) !== session) {
            throw new OperationInterruptedError("registry", "The session is no longer the live session for this request.");
        }
        if (session.status !== "running" && session.status !== "stalled") {
            throw new OperationInterruptedError("status", `The session is ${session.status}.`);
        }
        if (this.sessionStore?.renewLease && !session.leaseToken) {
            throw new OperationInterruptedError("lease", "The session lease was lost; the operation cannot write.");
        }
    }
    /** Run one mutation under its loop's FIFO. The queue is keyed by loopId so
     *  a restart that changes sessionId still serializes the same durable loop.
     *  Control paths never delete a queue entry; each operation removes only its
     *  own tail. */
    async runLoopMutation(loopId, kind, work) {
        if (this.closing)
            throw new SessionClosedError();
        const previous = this.loopQueues.get(loopId) ?? Promise.resolve();
        let release;
        const gate = new Promise((resolveGate) => {
            release = resolveGate;
        });
        const tail = previous.then(() => gate);
        this.loopQueues.set(loopId, tail);
        await previous;
        if (this.closing) {
            release();
            if (this.loopQueues.get(loopId) === tail) {
                this.loopQueues.delete(loopId);
            }
            throw new SessionClosedError();
        }
        let settleOperation;
        const settled = new Promise((resolveSettled) => {
            settleOperation = resolveSettled;
        });
        const operation = {
            operationId: randomUUID(),
            loopId,
            kind,
            generation: this.generations.get(loopId) ?? 0,
            controller: new AbortController(),
            critical: false,
            settled,
            settle: settleOperation,
        };
        const active = this.activeOpsFor(loopId);
        active.add(operation);
        try {
            // An unreadable or legacy session can throw before the first mutation.
            // The operation must still settle and unblock the next caller.
            const persistedStatus = this.persistedStatus(loopId);
            const context = {
                operationId: operation.operationId,
                signal: operation.controller.signal,
                // The durable fence is written for ordinary running mutations. A
                // resume/unpause starts from stalled/paused and legitimately writes
                // `running` itself, so those operations rely on the synchronous guard
                // plus the lease (which still fence a cross-process takeover).
                expectedStatus: persistedStatus === "running" ? "running" : undefined,
                guard: () => this.assertOperationCurrent(operation),
                guardSession: (session) => this.assertOperationCurrent(operation, session),
                withWorkspace: async (fn) => this.workspaceMutex.run(async () => {
                    if (operation.controller.signal.aborted) {
                        throw new OperationInterruptedError("aborted", "The operation was aborted while waiting for the workspace.");
                    }
                    return fn();
                }, operation.controller.signal),
                beginCriticalSection: () => {
                    operation.critical = true;
                },
                endCriticalSection: () => {
                    operation.critical = false;
                },
                controlIntent: () => this.controlIntents.get(loopId) ?? null,
            };
            this.assertOperationCurrent(operation);
            return await work(context);
        }
        finally {
            active.delete(operation);
            if (active.size === 0)
                this.activeOperations.delete(loopId);
            release();
            if (this.loopQueues.get(loopId) === tail) {
                this.loopQueues.delete(loopId);
            }
            operation.settle();
        }
    }
    // ── Lifecycle entry points ───────────────────────────────────────────────
    async create(input, first) {
        // The separate argument is available only to the private host or a local caller.
        if (first !== undefined && (!validTrustedInput(first) || first.relation.kind !== "new" ||
            requestSelectionIssue([], first))) {
            throw new StartCriteriaError("Invalid initial trusted request or request selection");
        }
        if (typeof input.task !== "string" || !input.task.trim() ||
            (input.loopId !== undefined && typeof input.loopId !== "string") ||
            (input.constraints !== undefined && (!Array.isArray(input.constraints) ||
                input.constraints.some(text => typeof text !== "string" || !text.trim()))) ||
            (input.criterionBindings !== undefined && !Array.isArray(input.criterionBindings))) {
            throw new StartCriteriaError("Invalid task, loopId, constraints or criterionBindings");
        }
        const loopId = input.loopId ?? randomUUID();
        try {
            validateLoopId(loopId);
        }
        catch (error) {
            throw new StartCriteriaError(String(error));
        }
        const initial = first && structuredClone(first);
        const start = structuredClone(input);
        return this.runLoopMutation(loopId, "start", operation => this.createLocked(start, loopId, operation, initial));
    }
    async createLocked(input, loopId, operation, first) {
        operation.guard();
        const sessionId = randomUUID();
        // v2.14: same-process duplicate guard. Cross-process duplicates are
        // fenced by the lease (SessionLeaseConflictError on save); within one
        // process the lease owner is identical, so a second create for the
        // same loopId would silently overwrite the first session's persisted
        // state and leave two in-memory sessions pointing at one loop.
        const existing = [...this.sessions.values()].find((s) => s.loopId === loopId);
        if (existing) {
            throw new LoopExistsError(loopId, "active");
        }
        // v3.2.1: pre-flight the cross-process lease BEFORE compiling. A compile
        // no longer writes round history, but it still writes the derived state
        // file and would waste evidence work against another process's loop.
        // The save below remains the atomic final gate.
        const persistedSession = this.sessionStore?.load(loopId);
        const persistedLineage = persistedSession?.loop_lineage;
        const persistedOwner = persistedLineage && typeof persistedLineage === "object" && !Array.isArray(persistedLineage)
            ? persistedLineage.lease_owner
            : "";
        if (typeof persistedOwner === "string" && persistedOwner && persistedOwner !== this.ownerId) {
            throw new SessionLeaseConflictError(loopId);
        }
        // A persisted session in ANY status, or any committed round document,
        // means this loopId already names durable history. Starting a new round 1
        // would overwrite it. The atomic `expectAbsent` save below is the final
        // gate; this preflight avoids compiling and collecting evidence first.
        if (persistedSession) {
            const persistedStatus = isRecord(persistedLineage)
                ? persistedLineage.status
                : undefined;
            throw new LoopExistsError(loopId, persistedStatus === "stopped" ? "stopped" : "session");
        }
        // ONE request-phase snapshot covers the round/legacy/terminal existence
        // checks, the round-1 compile and the final guidance projection.
        const context = loadHistoryContext(this.loopStore, loopId);
        if (context.history.rounds.length > 0 ||
            context.history.directives.length > 0 ||
            context.history.legacyRounds.length > 0) {
            throw new LoopExistsError(loopId, "rounds");
        }
        if (context.history.governance.terminal) {
            throw new LoopExistsError(loopId, "stopped");
        }
        // v4.1.0: an unreadable governance projection is not a fresh loop. Falling
        // through here would register a session that every later mutation guard
        // refuses (governance_projection_incomplete), so fail closed BEFORE any
        // compile or evidence collection.
        if (!context.history.governance.valid) {
            throw new LoopExistsError(loopId, "governance");
        }
        // v3.9.4: normalize initial criteria before any runtime object is created.
        // A structural defect throws StartCriteriaError (mapped to
        // invalid_argument); empty/duplicate entries produce warnings.
        const startCriteria = normalizeStartCriteria(input.criteria);
        const successCriteria = startCriteria.criteria.length > 0
            ? [...startCriteria.criteria]
            : ["Task goal achieved with verifiable evidence"];
        // v4.1.1: the Operator's criterion bindings are validated and frozen once,
        // at loop start. A defect is start input, never a policy defect.
        const bindingValidation = validateCriterionBindings(input.criterionBindings, successCriteria, getPolicy());
        if (bindingValidation.issues.length > 0) {
            throw new StartCriteriaError("criterionBindings is invalid: " + bindingValidation.issues
                .map((issue) => `${issue.field} ${issue.detail}`)
                .join("; "));
        }
        const criterionBindings = bindingValidation.bindings ?? [];
        const engine = new LoopForgeEngine(this.loopStore);
        const operatorAcceptance = {
            task: input.task,
            success_criteria: successCriteria,
            hard_constraints: unique(input.constraints ?? []),
            ...(criterionBindings.length > 0
                ? { criterion_bindings: criterionBindings }
                : {}),
        };
        // Populate the typed request for the first round. The operator surface is
        // the one acceptance object; the objective is derived from it.
        const request = buildLoopRequest({
            sessionId, loopId, task: input.task, engine, currentRound: 1,
            status: "running", createdAt: Date.now(),
        });
        // Hard constraints already belong to acceptance. Copying them into the
        // plan would fabricate a second origin on every held recompile.
        // A trusted first request is distinct from acceptance. Never manufacture
        // a second relay or allow it to replace the durable objective.
        if (!first)
            request.current_user_instruction = input.task;
        request.loop_objective = makeLoopObjective({
            objective: operatorAcceptance.task,
            success_criteria: [...operatorAcceptance.success_criteria],
            hard_constraints: [...operatorAcceptance.hard_constraints],
            ...(operatorAcceptance.criterion_bindings
                ? {
                    criterion_bindings: structuredClone(operatorAcceptance.criterion_bindings),
                }
                : {}),
            created_at_round: 1,
            loop_id: loopId,
        });
        let prepared;
        try {
            prepared = await new RoundDriver(engine, this.loopStore, this.checkpointStoreFor?.(loopId)).prepare(request, loopId, 1, { operatorAcceptance, operation, history: context.history, first });
        }
        catch (error) {
            if (error instanceof CompileFailureError) {
                throw new StartFailureError(error.message);
            }
            throw error;
        }
        const session = {
            sessionId, loopId, task: input.task, engine,
            currentRound: 1,
            status: "running", createdAt: Date.now(),
            operatorAcceptance,
            roundSnapshot: prepared.snapshot,
            leaseToken: { ownerId: this.ownerId, leaseEpoch: 0 },
        };
        // A stop/lease loss/shutdown while prepare was awaited must not register
        // a session or write its document.
        operation.guard();
        // The driver captured this baseline in the same workspace critical
        // section as before evidence. Keep the fallback for direct test/runtime
        // callers that construct a prepared round without that projection.
        if (prepared.entrypointTrust) {
            session.entrypointTrust = prepared.entrypointTrust;
        }
        else {
            this.lifecycle.seedEntrypointTrust(session);
        }
        this.sessions.set(sessionId, session);
        // Persist to vault for cross-process recovery. The save is the atomic
        // lease/existence gate — a TOCTOU window between the pre-flight checks
        // above and this write can still lose the race to another process.
        try {
            this.lifecycle.save(session, { expectAbsent: true });
        }
        catch (error) {
            // Roll back the in-memory registration: a registered-but-unsaved
            // session would make every later create for this loopId fail until
            // this process restarts.
            this.sessions.delete(sessionId);
            throw error;
        }
        // v4.1.7: publish the derived state file only after the authoritative
        // save. A publication failure replaces the prompt inline and saves that
        // replacement; the committed session is never rolled back.
        const publication = await this.lifecycle.publishPreparedStateFile(session, {
            prompt: prepared.prompt,
            level: prepared.level,
            snapshot: prepared.snapshot,
            warnings: [...(prepared.warnings ?? [])],
            ...(prepared.stateFileContent !== undefined
                ? { stateFileContent: prepared.stateFileContent }
                : {}),
            ...(prepared.entrypointTrust
                ? { entrypointTrust: prepared.entrypointTrust }
                : {}),
            ...(prepared.compileResponse
                ? { compileResponse: prepared.compileResponse }
                : {}),
            ...(prepared.artifact ? { artifact: prepared.artifact } : {}),
        }, operation, context.history);
        const effectivePrompt = publication.prepared.prompt;
        const effectiveLevel = publication.prepared.level;
        policyMetrics.recordStrategy(loopId, effectiveLevel);
        logEvent("session_start", {
            sessionId,
            loopId,
            task: input.task.slice(0, 80),
        });
        const snapshot = session.roundSnapshot;
        const handle = makeSubmissionHandle(session);
        return {
            sessionId,
            loopId,
            round: 1,
            ...(snapshot?.sources.inputs[0] ? {
                incoming: { status: "stored", localRef: snapshot.sources.inputs[0].localRef },
                inputDelivery: "prepared",
            } : {}),
            ...(handle ? { submissionHandle: handle } : {}),
            // v4.0.2: start is a prompt-bearing result like next/resume; the
            // boundary is projected from the same compiled artifact.
            ...(snapshot?.promptArtifact
                ? {
                    contextMode: snapshot.promptArtifact.contextMode,
                    contextReason: snapshot.promptArtifact.contextReason,
                    guidanceId: snapshot.promptArtifact.guidanceId,
                    deliveryRef: snapshot.promptArtifact.delivery?.deliveryRef,
                }
                : {}),
            ...(snapshot?.beforeCheckpoint
                ? { checkpoints: [snapshot.beforeCheckpoint] }
                : {}),
            ...(snapshot?.beforeCheckpointError
                ? {
                    beforeCheckpointError: {
                        code: snapshot.beforeCheckpointError.code,
                        detail: snapshot.beforeCheckpointError.detail,
                    },
                }
                : {}),
            prompt: effectivePrompt,
            level: effectiveLevel,
            agentDecision: null,
            warnings: [
                ...startCriteria.warnings,
                ...(publication.prepared.warnings ?? []),
                ...(publication.warning ? [publication.warning] : []),
            ],
        };
    }
    /** v4.1.7: the ONE deliverability projection for a held prompt. Status'
     *  session and handle views both read it, so the same held transaction can
     *  never be described as usable by one and stale by the other. */
    getHeldHandleState(session, context) {
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, session.loopId);
        const held = heldPromptSnapshot(session);
        const handle = makeSubmissionHandle(session);
        let attemptDecided = false;
        let roundCommitted = false;
        if (held) {
            const decided = governanceRejectionAtOrAfterAttempt(history, held.branchId, held.round, held.attempt);
            attemptDecided = Boolean(decided && held.retryContext?.rejectedAttempt !== decided.attempt);
            // A rollback also closes the held transaction. Its redo is on a
            // different branch, even when it reuses the same logical round.
            roundCommitted = history.views.some((view) => view.round === held.round &&
                (view.branchId ?? rootBranchId(held.loopId)) === held.branchId);
        }
        let leaseLost = false;
        if (session.status === "running") {
            const token = session.leaseToken;
            const persisted = this.getLeaseStatus(session.loopId);
            leaseLost = !token || !persisted ||
                persisted.ownedByThisProcess !== true ||
                persisted.epoch !== token.leaseEpoch ||
                typeof persisted.expiresAt !== "string" ||
                !(Date.parse(persisted.expiresAt) > Date.now());
        }
        return heldHandleState({
            status: session.status,
            ...(session.pauseReason ? { pauseReason: session.pauseReason } : {}),
            handle,
            governanceValid: history.governance.valid,
            governanceTerminal: history.governance.terminal !== null,
            attemptDecided,
            roundCommitted,
            leaseLost,
        });
    }
    /** v4.0.0: the current held handle, derived on demand. A read-only
     *  projection; never persisted. */
    getSubmissionHandle(sessionId, context) {
        const session = this.sessions.get(sessionId);
        const handle = makeSubmissionHandle(session);
        if (!session || !handle)
            return handle;
        const held = session.roundSnapshot;
        if (!held)
            return handle;
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, session.loopId);
        if (!history.governance.valid || history.governance.terminal)
            return null;
        const decided = governanceRejectionAtOrAfterAttempt(history, held.branchId, held.round, held.attempt);
        if (decided && held.retryContext?.rejectedAttempt !== decided.attempt) {
            return null;
        }
        return handle;
    }
    /** v3.9.1: the most recent committed round's receipt for a loop, rebuilt
     *  from committed history. Rejected/terminated attempts are not history;
     *  their receipt exists only on their own response. This intentionally takes
     *  a known successor artifact only to report its actual preparation. */
    getLastSubmissionReceiptByLoopId(loopId, context, held) {
        if (!loopId)
            return null;
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, loopId);
        const views = history.rounds;
        const rollbacks = history.directives;
        const latestRound = views[views.length - 1];
        const latestRollback = rollbacks[rollbacks.length - 1];
        if (latestRollback &&
            (!latestRound || latestRollback.round > latestRound.round)) {
            return deriveCommittedSubmissionView(latestRollback, views, rollbacks);
        }
        return latestRound
            ? deriveCommittedSubmissionView(latestRound, views, rollbacks, {
                successor: held?.loopId === loopId && held.round === latestRound.round + 1 &&
                    held.branchId === latestRound.branchId ? held.promptArtifact : undefined,
            })
            : null;
    }
    /** v4.1.0: ONE request-phase history snapshot for a read-only projection
     *  composed from several views (status, replay, stop). */
    historyContext(loopId) {
        return loadHistoryContext(this.loopStore, loopId);
    }
    get(sessionId) {
        return this.sessions.get(sessionId);
    }
    /** Resolve a live session by its durable loop identity. `create` rejects a
     *  second live session for the same loop, so the scan is unambiguous. A
     *  persisted-only loop has no live session: call `resume` to rebuild it. */
    getByLoopId(loopId) {
        if (!loopId)
            return undefined;
        for (const session of this.sessions.values()) {
            if (session.loopId === loopId)
                return session;
        }
        return undefined;
    }
    // ── v4.1.5: Operator Assistance ────────────────────────────────────────
    /** The pending request a paused session is waiting on. Read-only; used by
     *  status and by the operation refusals. A missing/unreadable record is
     *  reported as `unavailable`, never as an empty projection. */
    getPendingOperatorRequest(session, context) {
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, session.loopId);
        let requestId = session.pendingOperatorRequestId;
        // A running session with an open request is the request-first crash
        // window; status still names the question so the operator can answer.
        if (!requestId) {
            const held = heldPromptSnapshot(session);
            if (held) {
                const open = findOpenOperatorRequest(history.entries, {
                    loopId: session.loopId,
                    round: held.round,
                    attempt: held.attempt,
                    branchId: held.branchId,
                    transactionId: held.transactionId,
                });
                requestId = open?.requestId;
            }
        }
        if (!requestId)
            return null;
        const found = findOperatorRequestById(history.entries, session.loopId, requestId);
        return this.operatorPendingView(requestId, found.request, found.response, found.detail);
    }
    /** The current held round's answered exchanges, full facts. This is the
     *  recovery view when the derived state file is missing or stale; the
     *  Vault record remains the authority. Read-only. */
    getOperatorAssistance(session, context) {
        return this.projectOperatorAssistance(session, context).facts;
    }
    /** Read-only diagnostics for held assistance references that could not be
     *  paired into a complete request/response fact. Empty means there were no
     *  referenced exchanges, not that an unreadable record was silently dropped. */
    getOperatorAssistanceDiagnostics(session, context) {
        return this.projectOperatorAssistance(session, context).diagnostics;
    }
    getOperatorAssistanceStatus(session, context) {
        const projection = this.projectOperatorAssistance(session, context);
        return {
            operatorAssistance: projection.diagnostics.length > 0
                ? null
                : projection.facts,
            operatorAssistanceDiagnostics: projection.diagnostics,
        };
    }
    projectOperatorAssistance(session, context) {
        const held = heldPromptSnapshot(session);
        const requestIds = held?.operatorAssistanceRequestIds ?? [];
        if (requestIds.length === 0)
            return { facts: [], diagnostics: [] };
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, session.loopId);
        const facts = [];
        const diagnostics = [];
        for (const requestId of requestIds) {
            const found = findOperatorRequestById(history.entries, session.loopId, requestId);
            if (!found.request || !found.response) {
                diagnostics.push({
                    requestId,
                    status: "unavailable",
                    detail: found.detail ??
                        "operator-assistance request or response is missing",
                });
                continue;
            }
            const request = found.request;
            const response = found.response;
            facts.push({
                requestId,
                round: request.round,
                requestedAttempt: request.attempt,
                requestedAt: request.requestedAt,
                question: request.question,
                blocker: request.blocker,
                context: request.context,
                attempted: [...request.attempted],
                response: response.response,
                respondedAt: response.respondedAt,
            });
        }
        return { facts, diagnostics };
    }
    operatorPendingView(requestId, request, response, detail) {
        if (!request) {
            return {
                requestId,
                round: 0,
                attempt: 0,
                question: null,
                blocker: null,
                status: "unavailable",
                ...(detail ? { detail } : {}),
            };
        }
        return {
            requestId,
            round: request.round,
            attempt: request.attempt,
            question: request.question,
            blocker: request.blocker,
            status: response ? "answered_prompt_pending" : "awaiting_operator",
        };
    }
    operatorPendingAdvanceResult(session, request, response) {
        const handle = makeSubmissionHandle(session);
        return {
            sessionId: session.sessionId,
            loopId: session.loopId,
            round: request.round,
            prompt: null,
            sessionStatus: "paused",
            pauseReason: "operator_assistance",
            ...(handle ? { submissionHandle: handle } : {}),
            pendingOperatorRequest: this.operatorPendingView(request.requestId, request, response, null),
            stopDetail: response
                ? "The operator answered; call loopforge_resume to publish the answer " +
                    "into this held round."
                : "Ask the operator this question in conversation now. After they reply, " +
                    "call loopforge_operator_assist(operation=\"respond\", submissionHandle, " +
                    "requestId, response) with their actual answer.",
        };
    }
    operatorPendingResult(session, request, response) {
        return {
            ...this.operatorPendingAdvanceResult(session, request, response),
            requestId: request.requestId,
            attempt: request.attempt,
        };
    }
    assistanceRefusal(code, message, session, details) {
        const handle = session ? makeSubmissionHandle(session) : null;
        return {
            error: code,
            errorMessage: message,
            ...(session ? { sessionId: session.sessionId, loopId: session.loopId } : {}),
            ...(handle ? { submissionHandle: handle } : {}),
            ...(details ? { details } : {}),
        };
    }
    assistanceFailureRecord(result, session = this.sessions.get(result.sessionId)) {
        return {
            error: result.submissionError?.code ?? "assistance_invalid",
            errorMessage: result.stopDetail ??
                result.enforcementReason ??
                "the operator assistance call was refused",
            ...(result.sessionId ? { sessionId: result.sessionId } : {}),
            ...(session ? { loopId: session.loopId } : {}),
            ...(result.pendingOperatorRequest ? { pendingOperatorRequest: result.pendingOperatorRequest } : {}),
            ...(result.submissionHandle
                ? { submissionHandle: result.submissionHandle }
                : {}),
            ...(result.submissionError?.details
                ? { details: result.submissionError.details }
                : {}),
        };
    }
    /** Like next, check identity before interpreting the payload. Assistance
     *  also accepts a waiting session, and never treats a mismatch as a reply. */
    preflightAssistance(handle) {
        const parsed = parseSubmissionHandle(handle);
        if (!parsed)
            return { refusal: this.handleRequiredResult() };
        const session = this.sessions.get(parsed.sessionId);
        if (!session)
            return { refusal: this.sessionNotFoundResult(parsed.sessionId) };
        const check = validateSubmissionHandle(parsed, session);
        if (!check.ok)
            return { refusal: this.handleMismatchFailure(check, session) };
        return { session, handle: check.handle };
    }
    /** A failed save or answer write must not leave a waiting loop leased. */
    releaseWaitingLease(session) {
        const token = session.leaseToken;
        if (!token || session.status !== "paused" || session.pauseReason !== "operator_assistance")
            return;
        session.leaseToken = undefined;
        this.sessionStore?.releaseLease?.(session.loopId, token);
    }
    /** v4.1.5: open a durable operator question for the current held round.
     *
     *  The request entry and the paused session are two documents. The entry is
     *  written first; a crash before the session save is repaired by resume or
     *  by a retried request (same requestId). The session then holds no lease
     *  while it waits. */
    async requestOperatorAssistance(handle, payload) {
        const preflight = this.preflightAssistance(handle);
        if ("refusal" in preflight)
            return this.assistanceFailureRecord(preflight.refusal);
        const { session, handle: parsed } = preflight;
        const assistancePaused = session.status === "paused" && session.pauseReason === "operator_assistance";
        if (session.status !== "running" && !assistancePaused) {
            return this.assistanceRefusal("assistance_invalid", `Session is ${session.status}; an operator request requires a running ` +
                "held evaluation. Call loopforge_resume for the current state.", session, { reason_code: "session_not_running" });
        }
        return this.runLoopMutation(session.loopId, "assist", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current) {
                return this.assistanceRefusal("session_not_found", `session not found: ${session.sessionId}. Call loopforge_status.`);
            }
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.checkpointMismatchResult(inside, current);
            const held = inside.snapshot;
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const governance = this.governanceMutationGuard(current, context);
            if (governance) {
                return this.assistanceFailureRecord(governance, current);
            }
            const restorePending = this.restorePendingResult(current, context.history);
            if (restorePending) {
                return this.assistanceFailureRecord(restorePending, current);
            }
            const heldGuard = this.lifecycle.heldRecompileGuard(current, held, context.history);
            if (heldGuard) {
                return this.assistanceFailureRecord(heldGuard, current);
            }
            const requestId = deriveOperatorAssistanceRequestId({
                loopId: current.loopId,
                branchId: held.branchId,
                round: held.round,
                attempt: held.attempt,
                transactionId: held.transactionId,
            });
            const index = loadOperatorAssistance(context.history.entries);
            const existingRequest = index.requestsById.get(requestId) ?? null;
            const existingResponse = index.responsesById.get(requestId) ?? null;
            // Reject a new exchange before its request record is written. The
            // projection limit includes the pending exchange, so allowing a ninth
            // request would persist an unpublishable state and strand the round.
            const carriedRequestIds = held.operatorAssistanceRequestIds ?? [];
            if (!existingRequest &&
                carriedRequestIds.length >= OPERATOR_ASSISTANCE_LIMITS.maxExchangesPerRound) {
                return this.assistanceRefusal("assistance_limit", `This round already carries the maximum of ` +
                    `${OPERATOR_ASSISTANCE_LIMITS.maxExchangesPerRound} operator exchanges. ` +
                    "Continue the round or use a later round for another question.", current, {
                    requestId,
                    reason_code: "assistance_limit",
                    max_exchanges: OPERATOR_ASSISTANCE_LIMITS.maxExchangesPerRound,
                });
            }
            if (existingResponse) {
                return this.assistanceRefusal("assistance_already_answered", `Operator request ${requestId} already has a recorded response. ` +
                    "Call loopforge_resume to publish it into this held round.", current, { requestId, next: "loopforge_resume" });
            }
            // Request identity is derived from the held transaction. A different
            // question on the same handle is not an idempotent retry.
            if (existingRequest && (existingRequest.question !== payload.question ||
                existingRequest.blocker !== payload.blocker ||
                existingRequest.context !== (payload.context ?? null) ||
                existingRequest.attempted.length !== (payload.attempted?.length ?? 0) ||
                existingRequest.attempted.some((item, i) => item !== payload.attempted?.[i]))) {
                return this.assistanceRefusal("assistance_pending", "A different question is already pending. Call loopforge_resume to retrieve it.", current, { requestId, next: "loopforge_resume" });
            }
            if (current.status === "paused") {
                if (current.pauseReason !== "operator_assistance") {
                    return this.assistanceRefusal("assistance_invalid", "Session is paused manually; there is no held evaluation to ask " +
                        "about. Call loopforge_resume first.", current, { reason_code: "session_paused" });
                }
                if (!existingRequest) {
                    return this.assistanceRefusal("assistance_unavailable", `The session is paused for operator assistance but request ` +
                        `${requestId} is missing or unreadable. Call loopforge_resume to ` +
                        "repair the state, or loopforge_stop to end the loop.", current, { requestId, next: "loopforge_resume" });
                }
                if (current.pendingOperatorRequestId !== requestId) {
                    return this.assistanceRefusal("assistance_pending", `A different operator request is already pending: ` +
                        `${current.pendingOperatorRequestId ?? "unknown"}. ` +
                        "Deliver its answer, or call loopforge_resume.", current, { requestId: current.pendingOperatorRequestId });
                }
                return this.operatorPendingResult(current, existingRequest, null);
            }
            if (current.status !== "running") {
                return this.assistanceRefusal("assistance_invalid", `Session is ${current.status}; an operator request requires a running ` +
                    "held evaluation.", current, { reason_code: "session_not_running" });
            }
            if (!current.leaseToken ||
                !this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                return this.assistanceRefusal("lease_conflict", "Another process owns this loop; the operator request was not recorded.", current, { reason_code: "lease_conflict" });
            }
            try {
                operation.guardSession(current);
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    return this.assistanceRefusal("assistance_unavailable", "The operator request was superseded by a control decision. Call " +
                        "loopforge_resume for the current state.", current, { reason_code: "operation_interrupted" });
                }
                throw error;
            }
            if (!existingRequest) {
                const entry = buildOperatorAssistanceRequestEntry({
                    loopId: current.loopId,
                    round: held.round,
                    attempt: held.attempt,
                    branchId: held.branchId,
                    transactionId: held.transactionId,
                    sessionId: current.sessionId,
                    question: payload.question,
                    blocker: payload.blocker,
                    ...(payload.context !== undefined ? { context: payload.context } : {}),
                    ...(payload.attempted !== undefined
                        ? { attempted: [...payload.attempted] }
                        : {}),
                });
                try {
                    this.loopStore.appendEntry(entry, {
                        fence: current.leaseToken,
                    });
                }
                catch (error) {
                    if (this.isLeaseConflict(error)) {
                        return this.assistanceRefusal("lease_conflict", "Another process owns this loop; the operator request was not recorded.", current, { reason_code: "lease_conflict" });
                    }
                    return this.assistanceRefusal("assistance_unavailable", `The operator request could not be recorded: ` +
                        `${String(error).slice(0, 300)}. Nothing was paused; retry the same call.`, current, { reason_code: "assistance_write_failed" });
                }
            }
            // Pause the session and release the lease. The request entry (new or
            // from a crash window) is already durable.
            const request = existingRequest ?? index.requestsById.get(requestId) ?? null;
            const recorded = request ?? {
                requestId,
                loopId: current.loopId,
                round: held.round,
                attempt: held.attempt,
                branchId: held.branchId,
                transactionId: held.transactionId,
                sessionId: current.sessionId,
                question: payload.question,
                blocker: payload.blocker,
                context: payload.context ?? null,
                attempted: [...(payload.attempted ?? [])],
                requestedAt: new Date().toISOString(),
                schemaVersion: 1,
            };
            current.status = "paused";
            current.pauseReason = "operator_assistance";
            current.pendingOperatorRequestId = requestId;
            try {
                this.lifecycle.save(current, {
                    expectedStatus: "running",
                    releaseLease: true,
                });
            }
            catch (error) {
                // The request entry is the durable fact. Keep the in-memory pause so
                // this process refuses to advance; a later resume repairs the
                // persisted status. Never silently continue running.
                this.releaseWaitingLease(current);
                logEvent("session_pause_failed", {
                    sessionId: current.sessionId,
                    loopId: current.loopId,
                    error: String(error),
                });
                return this.assistanceRefusal("assistance_unavailable", `Operator request ${requestId} was recorded, but the session pause ` +
                    `could not be saved: ${String(error).slice(0, 300)}. Call ` +
                    "loopforge_resume to repair the state.", current, { requestId, next: "loopforge_resume" });
            }
            logEvent("session_operator_assistance", {
                sessionId: current.sessionId,
                loopId: current.loopId,
                round: held.round,
                attempt: held.attempt,
                requestId,
            });
            return this.operatorPendingResult(current, recorded, null);
        });
    }
    /** v4.1.5: deliver the operator's answer for a pending request. Writes the
     *  response entry, recompiles the SAME held round/attempt with the
     *  exchange, and returns the new prompt/handle. The response record is
     *  durable before the compile; a compile failure keeps the session paused so
     *  the same compile can be retried. */
    async respondToOperatorAssistance(handle, requestId, response) {
        const preflight = this.preflightAssistance(handle);
        if ("refusal" in preflight)
            return preflight.refusal;
        const { session, handle: parsed } = preflight;
        if (session.status === "stopped")
            return this.sessionStateResult(session);
        if (session.status === "stalled") {
            return this.assistanceAdvanceFailure("assistance_unavailable", "Session is stalled. Call loopforge_resume to recover it before " +
                "delivering an operator answer.", session, { requestId, next: "loopforge_resume" });
        }
        if (session.status === "paused" &&
            session.pauseReason !== "operator_assistance") {
            return this.assistanceAdvanceFailure("assistance_not_pending", "Session is paused manually; there is no operator request to answer. " +
                "Call loopforge_resume first.", session, { requestId, next: "loopforge_resume" });
        }
        if (session.status === "paused" &&
            session.pendingOperatorRequestId !== requestId) {
            return this.assistanceAdvanceFailure("assistance_request_mismatch", `The pending operator request is ` +
                `${session.pendingOperatorRequestId ?? "unknown"}, not ${requestId}.`, session, { requestId, pendingRequestId: session.pendingOperatorRequestId ?? null });
        }
        if (session.status === "running") {
            // Normal completed state: the prompt already carries this exchange and
            // the same answer needs only a receipt. A RUNNING session with an
            // OPEN request is the request-first crash window; it falls through to
            // the queue, where the response is written and the held round is
            // recompiled.
            const context = loadHistoryContext(this.loopStore, session.loopId);
            const found = findOperatorRequestById(context.history.entries, session.loopId, requestId);
            if (!found.request) {
                return this.assistanceAdvanceFailure("assistance_not_pending", "No matching operator request is pending.", session, { requestId });
            }
            if (found.response) {
                // A published answer belongs to the held prompt by reference. An
                // earlier round's answer must never acknowledge the current call.
                if (!session.roundSnapshot?.operatorAssistanceRequestIds?.includes(requestId)) {
                    return this.assistanceAdvanceFailure("assistance_request_mismatch", "This answer is not in the held prompt. Call loopforge_resume to reconcile pending input.", session, { requestId, next: "loopforge_resume" });
                }
                const stale = this.lifecycle.committedHeldGuard(session, session.roundSnapshot, context.history);
                if (stale)
                    return stale;
                if (found.response.response !== response) {
                    return this.assistanceAdvanceFailure("assistance_response_conflict", `Operator request ${requestId} already recorded a different response.`, session, { requestId });
                }
                // Do not replay the prompt or attach an earlier round's receipt.
                // Both can misidentify this acknowledgement as another boundary.
                return { sessionId: session.sessionId, round: session.currentRound,
                    submissionHandle: parsed, prompt: null, answeredRequestId: requestId };
            }
        }
        return this.runLoopMutation(session.loopId, "assist", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current)
                return this.sessionNotFoundResult(session.sessionId);
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.handleMismatchFailure(inside, current);
            const held = inside.snapshot;
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const governance = this.governanceMutationGuard(current, context);
            if (governance)
                return governance;
            const restorePending = this.restorePendingResult(current, context.history);
            if (restorePending)
                return restorePending;
            const heldGuard = this.lifecycle.heldRecompileGuard(current, held, context.history);
            if (heldGuard)
                return heldGuard;
            const found = findOperatorRequestById(context.history.entries, current.loopId, requestId);
            if (!found.request) {
                if (current.status !== "paused" || current.pauseReason !== "operator_assistance" ||
                    current.pendingOperatorRequestId !== requestId) {
                    return this.assistanceAdvanceFailure("assistance_not_pending", "No matching operator request is pending.", current, { requestId });
                }
                // A paused assistance session whose request cannot be read must not
                // continue. Save the honest stalled state; the loop stays resumable.
                const expected = this.persistedStatus(current.loopId) ?? "paused";
                current.status = "stalled";
                try {
                    this.lifecycle.save(current, { expectedStatus: expected });
                }
                catch {
                    // The in-memory guard still refuses progression.
                }
                return this.assistanceAdvanceFailure("assistance_unavailable", `Operator request ${requestId} is missing or unreadable` +
                    (found.detail ? `: ${found.detail}` : "") +
                    ". The session is stalled; call loopforge_resume to repair it, or " +
                    "loopforge_stop to end the loop.", current, { requestId, next: "loopforge_resume" });
            }
            // The request must belong to THIS held prompt. A request made on a
            // different attempt/transaction is never answered here.
            if (found.request.transactionId !== held.transactionId ||
                found.request.round !== held.round ||
                found.request.attempt !== held.attempt ||
                found.request.branchId !== held.branchId ||
                found.request.loopId !== current.loopId) {
                return this.assistanceAdvanceFailure("assistance_request_mismatch", `Operator request ${requestId} does not belong to the current held ` +
                    "attempt.", current, { requestId });
            }
            if (found.response) {
                // A published answer: only an identical redelivery is allowed.
                if (found.response.response !== response) {
                    return this.assistanceAdvanceFailure("assistance_response_conflict", `Operator request ${requestId} already recorded a different response.`, current, { requestId });
                }
                if (current.status === "running") {
                    return this.assistanceAdvanceFailure("assistance_already_answered", "The answer is recorded. Call loopforge_resume to publish it.", current, { requestId, next: "loopforge_resume" });
                }
                if (current.status !== "paused" ||
                    current.pauseReason !== "operator_assistance") {
                    return this.assistanceAdvanceFailure("assistance_not_pending", `Session is ${current.status}; there is no operator request to answer.`, current, { requestId });
                }
                if (current.pendingOperatorRequestId !== requestId) {
                    return this.assistanceAdvanceFailure("assistance_request_mismatch", `The pending operator request is ` +
                        `${current.pendingOperatorRequestId ?? "unknown"}, not ${requestId}.`, current, { requestId });
                }
            }
            else if (current.status === "paused") {
                if (current.pauseReason !== "operator_assistance") {
                    return this.assistanceAdvanceFailure("assistance_not_pending", "Session is paused manually; there is no operator request to answer.", current, { requestId, next: "loopforge_resume" });
                }
                if (current.pendingOperatorRequestId !== requestId) {
                    return this.assistanceAdvanceFailure("assistance_request_mismatch", `The pending operator request is ` +
                        `${current.pendingOperatorRequestId ?? "unknown"}, not ${requestId}.`, current, { requestId });
                }
            }
            else if (current.status !== "running") {
                return this.assistanceAdvanceFailure("assistance_not_pending", `Session is ${current.status}; there is no operator request to answer.`, current, { requestId });
            }
            // Claim (or re-claim) the lease for the response write and the compile.
            if (!current.leaseToken) {
                const token = this.reclaimSession(current);
                if (!token) {
                    return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
                }
                current.leaseToken = token;
            }
            else if (!this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
            }
            if (!found.response) {
                // The generation guard works for both a paused (reply) and a running
                // (request-first crash window) session; the status guard is applied
                // after the response fact is durable and the session is running.
                try {
                    operation.guard();
                }
                catch (error) {
                    this.releaseWaitingLease(current);
                    if (error instanceof OperationInterruptedError) {
                        return this.assistanceAdvanceFailure("assistance_unavailable", "The operator answer was superseded by a control decision. Call " +
                            "loopforge_resume for the current state.", current, { requestId, reason_code: "operation_interrupted" });
                    }
                    throw error;
                }
                try {
                    const entry = buildOperatorAssistanceResponseEntry({
                        request: found.request,
                        sessionId: current.sessionId,
                        response,
                    });
                    this.loopStore.appendEntry(entry, { fence: current.leaseToken });
                }
                catch (error) {
                    this.releaseWaitingLease(current);
                    if (this.isLeaseConflict(error)) {
                        return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
                    }
                    return this.assistanceAdvanceFailure("assistance_unavailable", `The operator response could not be recorded: ` +
                        `${String(error).slice(0, 300)}. The request is still pending; ` +
                        "retry the same call.", current, { requestId, reason_code: "assistance_write_failed" });
                }
            }
            // Publish the answer into the SAME held round/attempt. The compile
            // must see the response fact just written, so it gets a FRESH history
            // snapshot (the request-phase context predates the response entry).
            current.status = "running";
            current.pauseReason = undefined;
            current.pendingOperatorRequestId = undefined;
            let result;
            try {
                operation.guardSession(current);
                const compileContext = loadHistoryContext(this.loopStore, current.loopId);
                result = await this.lifecycle.recompileHeldForOperatorResponse(current, held, requestId, operation, compileContext);
            }
            catch (error) {
                result = this.assistanceAdvanceFailure("assistance_unavailable", `The operator response was recorded, but the prompt could not be ` +
                    `recompiled: ${String(error).slice(0, 300)}. Call loopforge_resume ` +
                    "to retry; the response is durably stored.", current, { requestId, next: "loopforge_resume" });
            }
            if (result.prompt === null) {
                // Keep the fact and the wait: the response entry is durable; revert
                // this process to the paused state so the same compile can be retried.
                current.status = "paused";
                current.pauseReason = "operator_assistance";
                current.pendingOperatorRequestId = requestId;
                const expected = this.persistedStatus(current.loopId);
                try {
                    this.lifecycle.save(current, {
                        ...(expected ? { expectedStatus: expected } : {}),
                        releaseLease: true,
                    });
                }
                catch {
                    // The in-memory guard remains; resume repairs the persisted state.
                    this.releaseWaitingLease(current);
                }
                return result;
            }
            logEvent("session_operator_assistance_answered", {
                sessionId: current.sessionId,
                loopId: current.loopId,
                round: held.round,
                attempt: held.attempt,
                requestId,
            });
            return result;
        });
    }
    assistanceAdvanceFailure(code, detail, session, details) {
        const handle = makeSubmissionHandle(session);
        return {
            sessionId: session.sessionId,
            round: session.currentRound,
            ...(handle ? { submissionHandle: handle } : {}),
            prompt: null,
            stopDetail: detail,
            submissionError: {
                code: code,
                details: {
                    reason_code: code,
                    ...(details ?? {}),
                },
            },
        };
    }
    /** v4.1.5: a running session whose held attempt has an OPEN request is the
     *  request-first crash window. A write path must refuse with zero side
     *  effects; resume repairs the pause and returns the pending question. */
    assistancePendingGuardResult(session, request) {
        const handle = makeSubmissionHandle(session);
        return {
            sessionId: session.sessionId,
            round: request.round,
            ...(handle ? { submissionHandle: handle } : {}),
            prompt: null,
            sessionStatus: session.status,
            ...(session.pauseReason ? { pauseReason: session.pauseReason } : {}),
            pendingOperatorRequest: this.operatorPendingView(request.requestId, request, null, null),
            stopDetail: `Operator request ${request.requestId} is open for this held attempt. ` +
                "Call loopforge_resume to repair the pause and fetch the pending " +
                "question; after the operator replies, deliver the answer with " +
                "loopforge_operator_assist(operation=\"respond\").",
            submissionError: {
                code: "assistance_pending",
                details: {
                    request_id: request.requestId,
                    next: "loopforge_resume",
                },
            },
        };
    }
    getLeaseStatus(loopId) {
        const entry = this.findSessionEntry(loopId);
        if (!entry)
            return null;
        const lineage = (entry.loop_lineage ?? {});
        const owner = typeof lineage.lease_owner === "string"
            ? lineage.lease_owner
            : "";
        const ownerPid = owner.match(/^(\d+):/)?.[1];
        return {
            ownedByThisProcess: owner === this.ownerId,
            ownerPid: ownerPid ? Number(ownerPid) : null,
            expiresAt: typeof lineage.lease_expires_at === "number"
                ? new Date(lineage.lease_expires_at).toISOString()
                : null,
            epoch: typeof lineage.lease_epoch === "number"
                ? lineage.lease_epoch
                : 0,
        };
    }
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
    delete(sessionId, context) {
        const session = this.sessions.get(sessionId);
        if (!session)
            return false;
        if (session.status === "stopped")
            return false;
        this.invalidateLoop(session.loopId, "stop");
        const critical = [...(this.activeOperations.get(session.loopId) ?? [])]
            .some((operation) => operation.critical);
        if (critical) {
            session.pendingControl = "stop";
            logEvent("session_stop_deferred", {
                sessionId,
                loopId: session.loopId,
                round: session.currentRound,
            });
            return true;
        }
        return this.applyStop(session, context?.history);
    }
    /** Finish a stop whose critical restore has settled. Called by
     *  RoundLifecycle after the destructive region. Returns false when another
     *  terminal decision (or a failed restore) owns the loop. */
    finalizeDeferredStop(session) {
        if (this.sessions.get(session.sessionId) !== session)
            return false;
        if (session.status === "stopped")
            return true;
        return this.applyStop(session);
    }
    /** The ONE manual-cancel terminal writer. Everything after the synchronous
     *  intent bump is the durable stop decision. */
    applyStop(session, history) {
        const sessionId = session.sessionId;
        // A paused/stalled session released its lease. Claim it again before the
        // terminal write; a takeover must fail the stop instead of overwriting it.
        if (!session.leaseToken) {
            const token = this.reclaimSession(session);
            if (!token) {
                throw new SessionLeaseConflictError(session.loopId);
            }
            session.leaseToken = token;
        }
        const committed = history ??
            loadCommittedHistory(this.loopStore, session.loopId);
        if (!committed.governance.valid) {
            throw new GovernanceWriteError("governance_write_failed", `Cannot stop: governance projection is incomplete (${committed.governance.invalidReason ?? "unsupported state"}).`);
        }
        const existing = resolveTerminalCause(committed);
        let stopReason = MANUAL_STOP_REASON;
        if (!existing) {
            const snapshot = session.roundSnapshot;
            const written = this.loopStore.appendGovernanceEvent({
                schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
                loopId: session.loopId,
                event: buildCancelledEvent({
                    loopId: session.loopId,
                    branchId: snapshot?.branchId ?? rootBranchId(session.loopId),
                    round: snapshot?.round ?? session.currentRound,
                    attempt: snapshot?.attempt ?? 1,
                    transactionId: snapshot?.transactionId ?? null,
                    sessionId: session.sessionId,
                }),
            }, { fence: this.requireSessionLease(session) });
            const terminal = written.status === "conflict"
                ? written.existing
                : written.event;
            if (written.status !== "appended" && terminal) {
                // Another terminal decision won the race; report its cause.
                stopReason = MANUAL_STOP_REASON;
            }
        }
        else {
            stopReason = existing.reason;
        }
        const expected = this.persistedStatus(session.loopId);
        session.status = "stopped";
        // v4.1.5: a stopped session no longer waits for an operator. The request
        // record stays in the Vault; audit/replay derive it as abandoned.
        session.pauseReason = undefined;
        session.pendingOperatorRequestId = undefined;
        try {
            this.lifecycle.save(session, {
                ...(expected ? { expectedStatus: expected } : {}),
            });
        }
        catch (error) {
            // The terminal event is committed; the session save lagging behind is
            // exactly the crash window status/resume already treat as stopped.
            logEvent("session_save_failed", {
                loopId: session.loopId,
                round: session.currentRound,
                error: String(error),
            });
        }
        void this.lifecycle.notifyTerminalOnce(session, stopReason);
        this.sessions.delete(sessionId);
        this.controlIntents.delete(session.loopId);
        logEvent("session_end", {
            sessionId,
            loopId: session.loopId,
            stopReason,
            roundCursor: session.currentRound,
        });
        return true;
    }
    /** Withdraw a failed delivery only while this process still owns exactly
     *  that idle prompt. No await between validation and the fenced save.
     *  In particular a delayed host error must not cancel a concurrent advance. */
    pauseIfHeld(sessionId, handle) {
        const session = this.sessions.get(sessionId);
        if (this.closing || !session || session.status !== "running" ||
            !validateSubmissionHandle(handle, session).ok ||
            this.loopQueues.has(session.loopId) ||
            !this.getHeldHandleState(session).handle)
            return null;
        return this.pause(sessionId);
    }
    /** v1.18: Pause a running session. The session state is persisted to
     *  vault so it survives process restarts. Returns the session status.
     *  Paused sessions cannot be advanced — they must be resumed first.
     *
     *  v4.1.0: the intent bump is synchronous and precedes the write. An
     *  in-flight operation sees the new generation at its next guard and cannot
     *  commit feedback/checkpoint/round after the pause. */
    pause(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session)
            return { sessionId, round: 0, status: "not_found" };
        if (session.status !== "running") {
            return { sessionId, round: session.currentRound, status: session.status };
        }
        this.invalidateLoop(session.loopId, "pause");
        const expected = this.persistedStatus(session.loopId) ?? "running";
        session.status = "paused";
        session.pauseReason = "manual";
        session.pendingOperatorRequestId = undefined;
        try {
            this.lifecycle.save(session, { expectedStatus: expected });
        }
        catch (error) {
            // The intent stands even when the save failed: an in-flight commit is
            // already fenced. Persist the honest stalled state on a best-effort
            // basis and report the failure.
            session.status = "stalled";
            try {
                this.lifecycle.save(session);
            }
            catch {
                // The store is still unavailable; the in-memory guard remains.
            }
            logEvent("session_pause_failed", {
                sessionId,
                loopId: session.loopId,
                error: String(error),
            });
            return { sessionId, round: session.currentRound, status: "stalled" };
        }
        this.controlIntents.delete(session.loopId);
        logEvent("session_paused", {
            sessionId,
            loopId: session.loopId,
            round: session.currentRound,
        });
        return { sessionId, round: session.currentRound, status: "paused" };
    }
    /** Persist session state to vault for cross-process recovery. Delegates to
     *  the round lifecycle, which owns the durable session document shape. */
    save(session) {
        this.lifecycle.save(session);
    }
    /** Resume a loop from vault state.
     *  Reconstructs the session and compiles the prompt for the next round
     *  (async — compilation collects evidence through RoundDriver.prepare).
     *  Returns null if no session_state entry exists for this loopId. */
    async resume(loopId, inputs) {
        // v4.0.5: validate invocation input before any state is read or saved.
        const normalizedInputs = normalizeInvocationInputs(inputs);
        return this.runLoopMutation(loopId, "resume", async (operation) => {
            operation.guard();
            // ONE request-phase snapshot for the terminal check, reconstruction and
            // the whole resume pipeline. Resume is a full-verification read: this is
            // crash recovery or a lease takeover, never a hot path.
            const context = loadHistoryContext(this.loopStore, loopId, { verify: true });
            // A committed terminal event is a fact even when the session save that
            // followed it failed. Report it before touching the lease.
            const terminalHistory = context.history;
            if (terminalHistory.governance.terminal) {
                return this.lifecycle.stoppedLoopResult(loopId, terminalHistory.governance.terminal.round, context);
            }
            if (!terminalHistory.governance.valid) {
                return this.governanceInvalidResult(terminalHistory);
            }
            const persistedEntry = terminalHistory.entries.find((entry) => entry.task_type === "session_state" && entry.loop_id === loopId);
            if (!persistedEntry)
                return null;
            const persistedLineage = (persistedEntry.loop_lineage ?? {});
            const persistedStatus = persistedLineage.status ?? "running";
            // v3.9.7: stalled is a RESUMABLE recovery state. It is how a committed
            // directive with an unfinished restore survives a restart.
            const canClaim = persistedStatus === "running" || persistedStatus === "stalled";
            const claimed = canClaim ? this.claimObservedSession(loopId, persistedEntry) : undefined;
            if (canClaim && !claimed) {
                return this.leaseConflictResult(loopId, this.findSessionEntry(loopId));
            }
            const sessionEntry = claimed?.entry ?? persistedEntry;
            const session = this.lifecycle.reconstructSession(sessionEntry, false, context);
            if (session && claimed?.token)
                session.leaseToken = claimed.token;
            if (!session) {
                // was not "running"/"stalled" — report the SESSION status and, for a
                // stopped loop, the committed loop terminal reason.
                const lineage = (sessionEntry.loop_lineage ?? {});
                const currentRound = lineage.current_round ?? 1;
                const status = lineage.status ?? "stopped";
                if (status !== "stopped") {
                    return {
                        sessionId: "",
                        round: currentRound,
                        prompt: null,
                        sessionStatus: status,
                        stopDetail: `Loop is not running (session status: ${status}).`,
                    };
                }
                // v4.0.4: resume of a stopped loop reports the committed `StopReason`
                // (completed/failed/blocked/...) and the SAME three fact
                // blocks as a live stop. Never a fake "stopped", never a legacy guess.
                return this.lifecycle.stoppedLoopResult(loopId, currentRound, context);
            }
            operation.guard();
            const target = this.adoptSession(session);
            // v4.1.5: the request-first crash window. The request entry committed
            // but the session document still says running. Repair it to the real
            // paused/operator_assistance state and return the pending question
            // instead of compiling or advancing.
            const heldForRepair = heldPromptSnapshot(target);
            if (heldForRepair) {
                const openRequest = findOpenOperatorRequest(context.history.entries, {
                    loopId: target.loopId,
                    round: heldForRepair.round,
                    attempt: heldForRepair.attempt,
                    branchId: heldForRepair.branchId,
                    transactionId: heldForRepair.transactionId,
                });
                if (openRequest) {
                    const expected = operation.expectedStatus ??
                        persistedStatus;
                    target.status = "paused";
                    target.pauseReason = "operator_assistance";
                    target.pendingOperatorRequestId = openRequest.requestId;
                    try {
                        this.lifecycle.save(target, {
                            expectedStatus: expected,
                            releaseLease: true,
                        });
                    }
                    catch (error) {
                        logEvent("session_pause_failed", {
                            sessionId: target.sessionId,
                            loopId: target.loopId,
                            error: String(error),
                        });
                        // The in-memory pause still refuses progression; a later resume
                        // repairs the persisted status.
                    }
                    this.controlIntents.delete(loopId);
                    return this.operatorPendingAdvanceResult(target, openRequest, null);
                }
            }
            // Resume is a recovery attempt: set running so the lease is renewed while
            // the (possibly long) restore executes. A failure saves stalled again.
            // v4.1.4: the transition is durable at once. A re-delivered held prompt
            // writes nothing, and the commit stores refuse a stalled session
            // document, so the next submission would otherwise be refused.
            if (target.status === "stalled") {
                target.status = "running";
                try {
                    this.lifecycle.save(target);
                }
                catch (error) {
                    if (!this.isLeaseConflict(error))
                        throw error;
                    target.status = "stalled";
                    return this.leaseConflictResult(loopId, this.findSessionEntry(loopId));
                }
            }
            target.pendingControl = undefined;
            this.controlIntents.delete(loopId);
            try {
                return await withInputReceipt(target, normalizedInputs, () => this.lifecycle.resume(target, normalizedInputs, operation, context));
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    return this.sessionStateResult(target);
                }
                throw error;
            }
        });
    }
    /** v1.18: Resume a paused session. Reconstructs from vault state and
     *  compiles the next prompt. Returns null if no paused session exists
     *  for this loopId. */
    async unpause(loopId, inputs, waitingFor) {
        const normalizedInputs = normalizeInvocationInputs(inputs);
        return this.runLoopMutation(loopId, "resume", async (operation) => {
            operation.guard();
            // Re-claiming a paused loop is a lease takeover: full verification.
            const context = loadHistoryContext(this.loopStore, loopId, { verify: true });
            const terminalHistory = context.history;
            if (terminalHistory.governance.terminal) {
                return this.lifecycle.stoppedLoopResult(loopId, terminalHistory.governance.terminal.round, context);
            }
            if (!terminalHistory.governance.valid) {
                return this.governanceInvalidResult(terminalHistory);
            }
            const persistedEntry = terminalHistory.entries.find((entry) => entry.task_type === "session_state" && entry.loop_id === loopId);
            if (!persistedEntry)
                return null;
            const lineage = (persistedEntry.loop_lineage ?? {});
            const status = lineage.status ?? "paused";
            if (status !== "paused")
                return null;
            const rawPauseReason = lineage.pause_reason;
            // A disconnected host may answer one exact wait. Never unpause a
            // manual hold or publish an earlier response as a side effect.
            if (waitingFor) {
                const owner = lineage.host_control === undefined ? undefined : parseHostControl(lineage.host_control);
                if (rawPauseReason !== "operator_assistance" || lineage.pending_operator_request !== waitingFor.requestId ||
                    (owner?.generation ?? 0) !== waitingFor.generation)
                    return null;
            }
            if (rawPauseReason !== undefined && rawPauseReason !== null &&
                rawPauseReason !== "manual" &&
                rawPauseReason !== "operator_assistance") {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: session pause_reason has an unexpected value: ` +
                    `${String(rawPauseReason)}`);
            }
            if (rawPauseReason === "operator_assistance") {
                const requestId = typeof lineage.pending_operator_request === "string"
                    ? lineage.pending_operator_request
                    : "";
                const found = requestId
                    ? findOperatorRequestById(context.history.entries, loopId, requestId)
                    : { request: null, response: null, detail: "pending request id is missing" };
                if (waitingFor && (!found.request || found.response))
                    return null;
                if (!found.request) {
                    // Fail closed: an assistance pause without a readable request can
                    // never compile. Claim the lease only to persist the honest stalled
                    // state; the request reference is preserved in the detail.
                    const claimed = this.claimObservedSession(loopId, persistedEntry);
                    if (!claimed)
                        return this.leaseConflictResult(loopId, this.findSessionEntry(loopId));
                    const stalled = this.lifecycle.reconstructSession(claimed.entry, true, context);
                    if (!stalled)
                        return null;
                    if (claimed.token)
                        stalled.leaseToken = claimed.token;
                    stalled.status = "stalled";
                    stalled.pauseReason = undefined;
                    stalled.pendingOperatorRequestId = undefined;
                    try {
                        this.lifecycle.save(stalled, { releaseLease: true });
                    }
                    catch {
                        // The in-memory status still refuses progression.
                    }
                    // Replace any stale live object with the honest stalled state.
                    this.sessions.set(stalled.sessionId, stalled);
                    return {
                        sessionId: stalled.sessionId,
                        round: stalled.currentRound,
                        prompt: null,
                        sessionStatus: "stalled",
                        stopDetail: `Operator assistance state is inconsistent: request ` +
                            `${requestId || "(missing id)"} is missing or unreadable` +
                            (found.detail ? ` (${found.detail})` : "") +
                            ". Call loopforge_stop to end this loop.",
                        submissionError: {
                            code: "assistance_unavailable",
                            details: {
                                request_id: requestId,
                                reason_code: "assistance_unavailable",
                                next: "loopforge_stop",
                            },
                        },
                    };
                }
                if (!found.response) {
                    // Still waiting: return the pending question without claiming a
                    // lease, compiling, or writing anything.
                    const pendingSession = this.lifecycle.reconstructSession(persistedEntry, true, context);
                    if (!pendingSession)
                        return null;
                    pendingSession.leaseToken = undefined;
                    this.adoptSession(pendingSession);
                    return this.operatorPendingAdvanceResult(pendingSession, found.request, null);
                }
                // A recorded answer: fall through, claim, and let lifecycle.unpause
                // publish it into the SAME held round.
            }
            const claimed = this.claimObservedSession(loopId, persistedEntry);
            if (!claimed)
                return this.leaseConflictResult(loopId, this.findSessionEntry(loopId));
            const session = this.lifecycle.reconstructSession(claimed.entry, true, context);
            if (!session)
                return null;
            if (claimed.token)
                session.leaseToken = claimed.token;
            operation.guard();
            const target = this.adoptSession(session);
            // Set to running so advance() works.
            target.status = "running";
            if (target.pauseReason === "manual")
                target.pauseReason = undefined;
            target.pendingControl = undefined;
            this.controlIntents.delete(loopId);
            try {
                return await withInputReceipt(target, normalizedInputs, () => this.lifecycle.resume(target, normalizedInputs, operation, context, "unpause"));
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    return this.sessionStateResult(target);
                }
                throw error;
            }
        });
    }
    /** Auto-resume all "running" sessions from vault on server startup.
     *  Scans vault for session_state entries, reconstructs each as an in-memory
     *  McpSession (without compiling — the next loopforge_next will do that).
     *  Returns the number of sessions resumed. */
    autoResumeAll() {
        if (!this.sessionStore)
            return 0;
        // v4.1.7: startup isolation. A legacy or corrupt loop directory is
        // reported and skipped; it never throws away the readable siblings.
        for (const loop of this.loopStore.listLoops().unreadable) {
            logEvent("session_skip_unreadable", {
                directory: loop.directory,
                loopId: loop.loopId,
                reason: loop.reason,
                storeVersion: loop.storeVersion,
                detail: loop.detail,
            });
        }
        const entries = this.sessionStore.list();
        // Build set of already-active loopIds
        const activeLoopIds = new Set();
        for (const s of this.sessions.values()) {
            activeLoopIds.add(s.loopId);
        }
        let count = 0;
        for (const entry of entries) {
            if (entry.task_type !== "session_state")
                continue;
            const lid = entry.loop_id;
            if (!lid || activeLoopIds.has(lid))
                continue;
            const lineage = (entry.loop_lineage ?? {});
            if (lineage.host_control !== undefined)
                continue;
            const status = lineage.status ?? "running";
            if (status !== "running" && status !== "paused" && status !== "stalled")
                continue;
            const claimedEntry = this.claimObservedSession(lid, entry);
            if (!claimedEntry)
                continue;
            // v2.14: a bulk startup scan must not die on one corrupt loop —
            // recoverable gaps are recorded and skipped; corrupted storage
            // (invalid JSON/format/sequence) still surfaces to the caller.
            let session = null;
            try {
                session = this.lifecycle.reconstructSession(claimedEntry.entry, true);
                if (session && claimedEntry.token)
                    session.leaseToken = claimedEntry.token;
                // v4.1.5: an operator-assistance pause holds no write authority while
                // it waits. Reconstruct + register it, then drop the claimed lease.
                if (session && claimedEntry.token &&
                    (session.pauseReason === "operator_assistance" || session.status === "stalled")) {
                    this.sessionStore?.releaseLease?.(lid, claimedEntry.token);
                    session.leaseToken = undefined;
                }
            }
            catch (error) {
                // A bulk startup scan must not die on one unreadable loop, and must
                // never rewrite history it cannot decode. Every storage-integrity
                // condition is per-loop: record the skip and continue.
                if (error instanceof LegacyHistoryError) {
                    if (claimedEntry.token) {
                        this.sessionStore.releaseLease?.(lid, claimedEntry.token);
                    }
                    logEvent("session_skip_legacy", { loopId: lid, error: error.message });
                    continue;
                }
                if (error instanceof LegacyStoreError ||
                    error instanceof OperatorAcceptanceConflictError ||
                    error instanceof StorageCorruptionError) {
                    if (claimedEntry.token) {
                        this.sessionStore.releaseLease?.(lid, claimedEntry.token);
                    }
                    logEvent("session_skip_unreadable", { loopId: lid, error: error.message });
                    continue;
                }
                throw error;
            }
            if (session) {
                this.sessions.set(session.sessionId, session);
                activeLoopIds.add(lid);
                count++;
            }
            else if (claimedEntry.token) {
                // v4.0.9: a documented-but-not-runnable loop (legacy, incomplete or
                // terminal governance) must not hold the lease it just claimed.
                this.sessionStore.releaseLease?.(lid, claimedEntry.token);
            }
        }
        return count;
    }
    list() {
        const seen = new Set();
        const result = [];
        // In-memory sessions first (take priority)
        for (const s of this.sessions.values()) {
            seen.add(s.loopId);
            result.push({
                sessionId: s.sessionId,
                loopId: s.loopId,
                round: s.currentRound,
                status: this.getProjectedSessionStatus(s.loopId, s.status),
            });
        }
        // Merge persisted sessions not already in memory
        if (this.sessionStore) {
            const entries = this.sessionStore.list();
            for (const e of entries) {
                if (e.task_type !== "session_state")
                    continue;
                const lid = e.loop_id ?? "";
                if (!lid || seen.has(lid))
                    continue;
                seen.add(lid);
                const lineage = (e.loop_lineage ?? {});
                const fallback = (lineage.status || "running");
                result.push({
                    sessionId: "",
                    loopId: lid,
                    round: lineage.current_round ?? 1,
                    status: this.getProjectedSessionStatus(lid, fallback),
                });
            }
        }
        return result;
    }
    /** Loop directories this runtime reports but never reads or migrates. */
    listUnreadableLoops() {
        return this.loopStore.listLoops().unreadable;
    }
    // ── v2.12: Typed projection + audit ────────────────────────────────────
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
    getStoppedLoopSummary(loopId, context) {
        validateLoopId(loopId);
        const resolved = context ?? loadHistoryContext(this.loopStore, loopId);
        const history = resolved.history;
        if (!history.governance.valid)
            return this.governanceInvalidResult(history);
        const cause = resolveTerminalCause(history);
        const entry = this.findSessionEntry(loopId);
        const lineage = (entry?.loop_lineage ?? {});
        if (!cause && (!entry || lineage.status !== "stopped"))
            return null;
        const currentRound = typeof lineage.current_round === "number"
            ? lineage.current_round
            : cause?.source === "governance"
                ? cause.event.round
                : 1;
        return this.lifecycle.stoppedLoopResult(loopId, currentRound, resolved);
    }
    /** One read of the committed history. No lease acquisition, resume or prompt replay. */
    compactWork(loopId, generation, instance, version) {
        validateLoopId(loopId);
        const session = this.getByLoopId(loopId);
        const owner = session?.hostControl;
        const held = heldPromptSnapshot(session);
        if (!session || session.status !== "running" || !owner?.instance || owner.phase !== "active" ||
            generation !== owner.generation || !isDeepStrictEqual(instance, owner.instance) ||
            !held || verifiedDelivery(held.promptArtifact)?.scope !== held.sources.heldId)
            return;
        const context = this.historyContext(loopId);
        const { history } = context;
        if (history.loopId !== loopId || history.legacyRounds.length || resolveTerminalCause(history) ||
            (history.branch.branchId || rootBranchId(loopId)) !== held.branchId ||
            (history.rounds.at(-1)?.round ?? 0) >= held.round)
            return;
        const current = this.getHeldHandleState(session, context).handle;
        const lineage = history.entries.find(e => e.task_type === "session_state" && e.loop_id === loopId)?.loop_lineage;
        if (!current || !isDeepStrictEqual(current, version) || !isRecord(lineage) || lineage.status !== "running" ||
            lineage.session_id !== session.sessionId || lineage.current_round !== held.round ||
            !isDeepStrictEqual(lineage.host_control, owner) ||
            !isDeepStrictEqual(snapshotDocument(lineage.round_snapshot), snapshotDocument(encodeRoundTransactionSnapshot(held, workspaceBoundaryHash))))
            return;
        return compactNotice(history, held);
    }
    /** The persisted generation is independent of the held prompt. A tool
     * handle can be recovered by reading status, but cannot mint an executor. */
    hostState(loopId) {
        validateLoopId(loopId);
        const lineage = this.findSessionEntry(loopId)?.loop_lineage;
        const state = isRecord(lineage) ? lineage.host_control : undefined;
        return state === undefined ? undefined : parseHostControl(state);
    }
    async transitionHost(loopId, handle, command) {
        validateLoopId(loopId);
        const parsed = parseSubmissionHandle(handle);
        return this.runLoopMutation(loopId, "advance", async (operation) => {
            const session = this.getByLoopId(loopId);
            if (!session || session.status !== "running" || !parsed || session.sessionId !== parsed.sessionId)
                throw new Error("No running session for this handoff");
            const prior = session.hostControl;
            const state = this.hostState(loopId);
            if (!isDeepStrictEqual(state, prior))
                throw new Error("Uncertain host state. Reconcile before execution.");
            if (prior?.operationId === command.operationId && prior.phase === "active" &&
                command.action === "activate" && command.generation === prior.generation &&
                isDeepStrictEqual(command.instance, prior.instance) && command.deliveryRef === prior.deliveryRef &&
                command.promptHash === prior.promptHash)
                return { control: prior, replay: true, submissionHandle: makeSubmissionHandle(session) };
            const check = validateSubmissionHandle(parsed, session);
            if (!check.ok)
                throw new Error("Stale held work version");
            const held = check.snapshot;
            const artifact = held.promptArtifact;
            const plan = verifiedDelivery(artifact);
            if (!plan || plan.scope !== held.sources.heldId)
                throw new Error("Missing verifiable work prompt");
            const context = loadHistoryContext(this.loopStore, loopId);
            if (this.restorePendingResult(session, context.history) ||
                this.governanceMutationGuard(session, context) ||
                this.lifecycle.heldRecompileGuard(session, held, context.history) ||
                findOpenOperatorRequest(context.history.entries, { loopId, round: held.round,
                    attempt: held.attempt, branchId: held.branchId, transactionId: held.transactionId }))
                throw new Error("This work cannot be transferred");
            operation.guardSession(session);
            if (!session.leaseToken || !this.renewSessionLease(loopId, session.leaseToken))
                throw new Error("Host lease lost");
            const save = (control) => {
                operation.guardSession(session);
                this.lifecycle.save({ ...session, hostControl: control });
                session.hostControl = control;
            };
            if (command.action === "prepare") {
                const repeat = prior?.operationId === command.operationId;
                if (repeat && (command.generation !== prior.generation || prior.cause !== command.cause ||
                    (prior.phase !== "freezing" && prior.phase !== "prepared")))
                    throw new Error("Operation already settled");
                if (!repeat && (command.generation !== (prior?.generation ?? 0) ||
                    prior?.phase === "prepared" || prior?.phase === "freezing"))
                    throw new Error("Generation changed or another handoff is pending");
                const cause = command.cause;
                if (cause !== "resume" && artifact.contextMode !== "fresh_invocation")
                    throw new Error("An independent startup requires an L2 work prompt");
                const frozen = repeat ? prior : {
                    phase: "freezing", operationId: command.operationId, generation: command.generation + 1,
                    cause, ...(prior?.instance ?? prior?.previous ? { previous: prior?.instance ?? prior?.previous } : {}),
                    originalReason: cause === "lost" ? session.lostContextReason ?? artifact.contextReason : artifact.contextReason,
                    heldId: held.sources.heldId,
                    attempt: held.attempt, transactionId: held.transactionId,
                    deliveryRef: plan.deliveryRef, promptHash: artifact.promptHash,
                };
                if (frozen.heldId !== held.sources.heldId || frozen.attempt !== held.attempt)
                    throw new Error("Handoff no longer belongs to this attempt");
                if (!repeat)
                    save(frozen);
                // A held update may arrive before preparation or supersede a
                // prepared successor. A real independent launch needs its opening
                // even if the frozen transaction already includes the update.
                const changed = frozen.transactionId !== held.transactionId;
                if (artifact.contextMode === "fresh_invocation" &&
                    (changed || (cause !== "resume" && isHeldUpdate(plan.event)))) {
                    const result = await this.lifecycle.recompileHeldPrompt(session, held, {
                        event: "takeover", currentUserInstruction: artifact.currentUserInstruction,
                    }, operation, context);
                    if (!result.prompt || result.submissionError)
                        throw new Error("Independent preparation failed");
                }
                const current = session.roundSnapshot;
                const next = current.promptArtifact;
                const selected = verifiedDelivery(next);
                if (!selected || selected.scope !== frozen.heldId || current.attempt !== frozen.attempt)
                    throw new Error("Replacement verification failed");
                const prepared = { ...frozen, phase: "prepared", transactionId: current.transactionId,
                    deliveryRef: selected.deliveryRef, promptHash: next.promptHash };
                if (!isDeepStrictEqual(prepared, session.hostControl))
                    save(prepared);
                return { control: prepared, work: this.lifecycle.heldPromptResult(session) };
            }
            if (!prior || command.operationId !== prior.operationId || command.generation !== prior.generation)
                throw new Error("Stale execution generation");
            if (command.action === "release") {
                if (prior.phase !== "active")
                    throw new Error("No active instance to release");
                const released = { ...prior, phase: "released" };
                save(released);
                return { control: released };
            }
            const instance = command.instance;
            if (prior.phase !== "prepared" || prior.transactionId !== held.transactionId ||
                prior.deliveryRef !== plan.deliveryRef || prior.promptHash !== artifact.promptHash ||
                command.deliveryRef !== prior.deliveryRef || command.promptHash !== prior.promptHash ||
                prior.previous?.instanceId === instance.instanceId ||
                (prior.cause !== "resume" && prior.previous?.nativeId === instance.nativeId))
                throw new Error("Candidate or exact delivery does not match this handoff");
            const active = { ...prior, phase: "active", instance };
            if (plan.openingSource) {
                // The opening acknowledgement and publication of the new generation
                // share the same lease-checked held save. Never publish on preparation.
                session.hostControl = active;
                try {
                    const result = await this.lifecycle.acknowledgeOpening(session, held, instance.instanceId, operation, context);
                    if (!result.submissionHandle || result.submissionError)
                        throw new Error("Opening acknowledgement failed");
                }
                catch (error) {
                    session.hostControl = this.hostState(loopId);
                    throw error;
                }
            }
            else
                save(active);
            this.continuity.activate(session, active);
            delete session.lostContextReason;
            return { control: active, submissionHandle: makeSubmissionHandle(session) };
        });
    }
    getHistoryPage(loopId, query) {
        validateLoopId(loopId);
        return historyPage(this.loopStore, loadCommittedHistory(this.loopStore, loopId), loopId, query, this.maxToolResultBytes);
    }
    getSourceView(loopId, view, query) {
        validateLoopId(loopId);
        const session = query?.deliveryRef ? this.getByLoopId(loopId) : undefined;
        const plan = this.continuity.projection(session);
        const live = plan && session?.hostControl ? { plan, owner: session.hostControl, sessionId: session.sessionId } : undefined;
        return readSourceView(this.loopStore, loopId, view, query, this.maxToolResultBytes, live);
    }
    /** v3.8: Read-only per-round "why" view over committed facts. Never
     *  rebuilds history and never writes. */
    getExplain(loopId, round, filter) {
        validateLoopId(loopId);
        // v4.0.4: the SAME loader reports the legacy count Explain prints; Explain
        // never re-scans for it and never decodes a legacy round into a fake row.
        const history = loadCommittedHistory(this.loopStore, loopId);
        return buildExplain(loopId, history, round, filter);
    }
    /** Read-only end-of-loop audit (verification view). Never writes. */
    getAudit(loopId) {
        validateLoopId(loopId);
        // Audit judges COMMITTED decisions. It is a full-verification read: every
        // referenced segment is re-read and validated, bypassing the process
        // cache.
        const history = loadCommittedHistory(this.loopStore, loopId, { verify: true });
        // No committed decision and no legacy envelope → nothing to audit.
        // Returning null lets the tools layer report "no audit data" instead of
        // the external auditor solemnly passing a loop that never ran (or a
        // mistyped loopId). Legacy-only loops still get a report so the gap is
        // explicit, never silently empty.
        if (history.rounds.length === 0 && history.directives.length === 0 &&
            history.legacyRounds.length === 0 && history.governanceEvents.length === 0 &&
            history.governanceUnavailable.length === 0) {
            return null;
        }
        const audit = buildAudit(loopId, history);
        return { ...audit };
    }
    /** v2.12: Policy metrics that survive restarts — vault-derived round
     *  statistics (A4 port) folded with this process's live observations.
     *  Non-durable fields (evidence, vault errors) come from live only. */
    getPolicyMetrics(loopId, context) {
        // Derived metrics judge committed decisions through the same history
        // loader as every other read path. Live-only counters are folded in
        // afterwards; they never become the source of round facts.
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, loopId);
        const derived = derivePolicyMetrics(loopId, history);
        const live = policyMetrics.snapshot(loopId);
        return mergePolicyMetrics(derived, live);
    }
    getProjectedSessionStatus(loopId, fallback, context) {
        try {
            const history = context?.history ??
                loadCommittedHistory(this.loopStore, loopId);
            if (!history.governance.valid)
                return "stalled";
            if (history.governance.terminal)
                return "stopped";
            return fallback;
        }
        catch {
            // One unreadable loop must not abort the whole listing, and an
            // unreadable projection is never a running loop.
            return "stalled";
        }
    }
    governanceMutationGuard(session, context) {
        const history = context?.history ??
            loadCommittedHistory(this.loopStore, session.loopId);
        if (!history.governance.valid) {
            return {
                ...this.governanceInvalidResult(history),
                sessionId: session.sessionId,
                round: session.currentRound,
            };
        }
        if (history.governance.terminal) {
            return {
                ...this.lifecycle.stoppedLoopResult(session.loopId, session.currentRound, context),
                sessionId: session.sessionId,
            };
        }
        return null;
    }
    isLeaseConflict(error) {
        return error instanceof SessionLeaseConflictError ||
            (typeof error === "object" && error !== null &&
                error.code === "lease_conflict");
    }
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
    getHealth(loopId, context) {
        const resolved = context ?? loadHistoryContext(this.loopStore, loopId);
        const history = resolved.history;
        // No stored session or round at all → unknown loop. A started-but-
        // uncommitted loop has a session entry, so it still gets a zeroed view.
        if (history.entries.length === 0)
            return null;
        const views = history.rounds;
        // v4.1.4: the persisted posture is a pure observation projection; this
        // distribution counts its workspace observation state.
        const roundsByWorkspaceStatus = {
            observed: 0,
            unknown: 0,
            not_applicable: 0,
        };
        for (const view of views) {
            if (view.evidencePosture) {
                roundsByWorkspaceStatus[view.evidencePosture.workspace.status]++;
            }
        }
        return {
            loopId,
            committed_rounds: views.length,
            legacy_rounds: history.legacyRounds.length,
            rounds_by_workspace_status: roundsByWorkspaceStatus,
            policy_metrics: this.getPolicyMetrics(loopId, resolved),
        };
    }
    /** v4.0.0: the stable result for a missing/malformed handle. */
    handleRequiredResult() {
        const detail = "submissionHandle must be an object with exactly sessionId, roundId, " +
            "and transactionId as non-empty strings.";
        return {
            sessionId: "",
            round: 0,
            prompt: null,
            stopDetail: `${detail} Copy it from the latest LoopForge response. ` +
                LOST_HANDLE_ROUTING,
            submissionError: {
                code: "submission_handle_required",
                details: { reason_code: "shape", detail },
            },
        };
    }
    sessionNotFoundResult(sessionId) {
        return {
            sessionId,
            round: 0,
            prompt: null,
            stopDetail: "No session exists with this ID. It may have expired, been deleted, " +
                "or never existed. Call loopforge_status with view=\"all\" to find the " +
                "loopId; if the held prompt is still in context, call loopforge_status " +
                "with that loopId to fetch the current handle; otherwise call " +
                "loopforge_resume with it.",
            submissionError: {
                code: "session_not_found",
                details: { sessionId },
            },
        };
    }
    sessionStateResult(session) {
        const handle = makeSubmissionHandle(session);
        const assistancePending = session.status === "paused" &&
            session.pauseReason === "operator_assistance";
        return {
            sessionId: session.sessionId,
            round: session.currentRound,
            ...(handle ? { submissionHandle: handle } : {}),
            prompt: null,
            sessionStatus: session.status,
            ...(session.pauseReason ? { pauseReason: session.pauseReason } : {}),
            ...(session.pendingOperatorRequestId
                ? { pendingOperatorRequestId: session.pendingOperatorRequestId }
                : {}),
            stopDetail: session.status === "stalled"
                ? "Session is stalled. Call loopforge_resume to continue it, or " +
                    "loopforge_stop to end it."
                : assistancePending
                    ? `Session is paused for operator assistance (request ` +
                        `${session.pendingOperatorRequestId ?? "unknown"}). Call ` +
                        "loopforge_status (view=session) or loopforge_resume for the " +
                        "pending question; after the operator replies, deliver the answer " +
                        "with loopforge_operator_assist(operation=\"respond\")."
                    : `Session is ${session.status}. Use loopforge_resume to restart a ` +
                        "paused session, or loopforge_start for a new task.",
        };
    }
    /** v4.1.4: a stalled session holds no lease (its stalled save released
     *  it), and loopforge_resume is how it continues. A write on it is refused
     *  with that fact, never reported as another owner's lease. Recovery and
     *  stop re-claim the lease themselves. */
    stalledWithoutLease(session) {
        return session.status === "stalled" && !session.leaseToken;
    }
    /** All stale writes have the same read-only refusal. A mismatch is
     * never evidence that a host needs a new invocation or the prompt. */
    handleMismatchFailure(check, session) {
        return {
            sessionId: session.sessionId,
            round: session.currentRound,
            ...(check.current ? { submissionHandle: check.current } : {}),
            prompt: null,
            stopDetail: check.detail,
            submissionError: {
                code: "submission_handle_mismatch",
                details: {
                    reason_code: check.reason,
                    ...(check.mismatched.length > 0 ? { mismatched: [...check.mismatched] } : {}),
                },
            },
        };
    }
    /** v4.0.0: the checkpoint variant: never re-deliver a prompt, never create a
     *  checkpoint. The current handle rides the error for re-anchoring. */
    checkpointMismatchResult(check, session) {
        return {
            error: "submission_handle_mismatch",
            errorMessage: check.detail,
            sessionId: session.sessionId,
            ...(check.current ? { submissionHandle: check.current } : {}),
            details: {
                reason_code: check.reason,
                ...(check.mismatched.length > 0 ? { mismatched: [...check.mismatched] } : {}),
            },
        };
    }
    /** v3.9.7: a pending rollback directive whose restore is not yet verified.
     *  Read-only; used before the queue/lease so a stale handle cannot mask the
     *  "call resume" recovery UX. */
    restorePendingResult(session, history) {
        const pending = (history ?? loadCommittedHistory(this.loopStore, session.loopId))
            .pendingDirective;
        if (!pending?.recovery || !needsRestore(pending.recovery, session.roundSnapshot))
            return null;
        const handle = makeSubmissionHandle(session);
        return {
            sessionId: session.sessionId,
            round: session.currentRound,
            ...(handle ? { submissionHandle: handle } : {}),
            prompt: null,
            stopReason: "stalled",
            submissionError: {
                code: "restore_pending",
                details: {
                    loopId: session.loopId,
                    directive_transaction_id: pending.recovery.transaction_id,
                    redo_round: pending.recovery.target.redo_round,
                    detail: "A pending restore must be completed by loopforge_resume before work can be submitted.",
                },
            },
        };
    }
    /** Identity only, including when next has conflicting actions. No history,
     *  queue or lease access. Mutations must recheck the handle inside the queue. */
    preflightNext(handle) {
        const parsed = parseSubmissionHandle(handle);
        if (!parsed)
            return { refusal: this.handleRequiredResult() };
        const session = this.sessions.get(parsed.sessionId);
        if (!session)
            return { refusal: this.sessionNotFoundResult(parsed.sessionId) };
        if (session.status !== "running" && session.status !== "stalled") {
            return { refusal: this.sessionStateResult(session) };
        }
        const check = validateSubmissionHandle(parsed, session);
        if (!check.ok)
            return { refusal: this.handleMismatchFailure(check, session) };
        return { session, handle: check.handle };
    }
    /** Core cycle: extract self-eval → record feedback → check stop → compile next.
     *
     *  v4.0.0: the caller supplies the ONE `submissionHandle`; identity is
     *  checked before the payload boundary and before the queue/lease heartbeat.
     *  `submission` is the RAW evaluation payload. The whole payload boundary
     *  still runs here, so every public caller gets the same strictness. */
    async advance(handle, submission, inputs) {
        const preflight = this.preflightNext(handle);
        if ("refusal" in preflight)
            return preflight.refusal;
        const { session, handle: parsed } = preflight;
        const normalizedInputs = normalizeInvocationInputs(inputs);
        return this.runLoopMutation(session.loopId, "advance", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current)
                return this.sessionNotFoundResult(session.sessionId);
            if (current.status !== "running" && current.status !== "stalled") {
                return this.sessionStateResult(current);
            }
            // The authoritative re-check. It runs AFTER the queue is acquired but
            // BEFORE the lease heartbeat, so a concurrent commit cannot make this
            // call renew a lease for a handle it is about to reject.
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.handleMismatchFailure(inside, current);
            // ONE request-phase history snapshot for pending check, governance and
            // the payload boundary. The lifecycle adds exactly one post-write
            // refresh after the commit.
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const pendingInside = this.restorePendingResult(current, context.history);
            if (pendingInside)
                return pendingInside;
            // v4.1.5: the request-first crash window. An open operator request for
            // this held attempt must block every write until resume repairs it.
            const openAssistance = findOpenOperatorRequest(context.history.entries, {
                loopId: current.loopId,
                round: inside.snapshot.round,
                attempt: inside.snapshot.attempt,
                branchId: inside.snapshot.branchId,
                transactionId: inside.snapshot.transactionId,
            });
            if (openAssistance) {
                return this.assistancePendingGuardResult(current, openAssistance);
            }
            // Identity is established for the attempt named by the handle. Only now
            // does the payload boundary judge the submission against that attempt's
            // reference space.
            const boundary = validateSubmission(this.loopStore, current, submission, context.history);
            if (!boundary.ok) {
                const currentHandle = makeSubmissionHandle(current);
                return {
                    sessionId: current.sessionId,
                    round: current.currentRound,
                    ...(currentHandle ? { submissionHandle: currentHandle } : {}),
                    prompt: null,
                    stopDetail: boundary.stopDetail,
                    submissionError: boundary.submissionError,
                };
            }
            const governance = this.governanceMutationGuard(current, context);
            if (governance)
                return governance;
            // v4.1.4: a decided attempt is refused before the lease, so the refusal
            // writes nothing and a stalled session gets it instead of a lease
            // conflict.
            const decided = this.lifecycle.decidedAttemptGuard(current, context.history);
            if (decided)
                return decided;
            if (this.stalledWithoutLease(current))
                return this.sessionStateResult(current);
            if (!current.leaseToken ||
                !this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
            }
            try {
                operation.guardSession(current);
                return await withInputReceipt(current, normalizedInputs, () => this.lifecycle.advance(current.sessionId, boundary.evaluation, boundary.diagnostics, boundary.submittedFields, normalizedInputs, operation, context));
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    if (error.reason === "lease") {
                        return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
                    }
                    return this.sessionStateResult(current);
                }
                if (this.isLeaseConflict(error)) {
                    if (current.status === "paused" || current.status === "stopped") {
                        return this.sessionStateResult(current);
                    }
                    return this.leaseConflictResult(error.loopId, this.findSessionEntry(error.loopId));
                }
                if (error instanceof GovernanceWriteError) {
                    const handle = makeSubmissionHandle(current);
                    return {
                        sessionId: current.sessionId,
                        round: current.currentRound,
                        ...(handle ? { submissionHandle: handle } : {}),
                        prompt: null,
                        stopDetail: error.message,
                        submissionError: {
                            code: error.code,
                            details: { reason_code: error.code, detail: error.message },
                        },
                    };
                }
                throw error;
            }
        });
    }
    /** v4.0.5: recompile the held prompt for a new host-provided instruction.
     *  This does NOT submit an evaluation or advance the round: the exact held
     *  handle is required, and the same round/attempt/context boundary is
     *  preserved. The handle is re-checked inside the queue before the lease is
     *  renewed, so a stale handle has zero side effects. */
    async recompileHeld(handle, instruction) {
        if (typeof instruction !== "string")
            throw new InvocationInputError("Expected instruction text");
        return this.receiveHeld(handle, { instruction });
    }
    /** Trusted local interface. Never dispatch the caller's source identity via MCP. */
    async receiveInput(handle, input, mode = "append") {
        return this.receiveHeld(handle, { instruction: structuredClone(input), mode });
    }
    /** Private local provider API. A caller passes only an explicitly approved
     * result, never an Agent-supplied reference or an arbitrary transcript. */
    async recordToolObservation(handle, record) {
        if (!validObservation(record))
            throw new InvocationInputError("Invalid retained tool observation");
        return this.receiveHeld(handle, { observation: structuredClone(record) });
    }
    /** Trusted host boundary. Never expose acknowledgement as an Agent tool. */
    async confirmOpening(handle, deliveryRef, instanceId) {
        return this.receiveHeld(handle, { deliveryRef, instanceId });
    }
    async receiveHeld(handle, change) {
        const input = "instruction" in change;
        const instruction = input ? change.instruction : undefined;
        const confirmation = "deliveryRef" in change ? change : undefined;
        const record = "observation" in change ? change.observation : undefined;
        const preflight = this.preflightNext(handle);
        if ("refusal" in preflight)
            return !input ? preflight.refusal : { ...preflight.refusal,
                incoming: { status: "not_received" }, inputDelivery: "none" };
        const { session, handle: parsed } = preflight;
        // Admission depends on the entry point. A malformed trusted payload
        // must never fall through to the separate text relay path.
        if ("mode" in change && (!validTrustedInput(instruction) ||
            (change.mode !== "append" && change.mode !== "initialize"))) {
            return { sessionId: session.sessionId, round: session.currentRound, prompt: null,
                submissionError: { code: "invalid_argument", details: { reason_code: "invalid_source" } },
                incoming: { status: "not_received" }, inputDelivery: "none" };
        }
        if (typeof instruction === "string")
            normalizeInvocationInputs({ currentUserInstruction: instruction });
        return this.runLoopMutation(session.loopId, "advance", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current)
                return this.sessionNotFoundResult(session.sessionId);
            if (current.status !== "running" && current.status !== "stalled") {
                return this.sessionStateResult(current);
            }
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.handleMismatchFailure(inside, current);
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const pendingInside = this.restorePendingResult(current, context.history);
            if (pendingInside)
                return pendingInside;
            const openAssistance = findOpenOperatorRequest(context.history.entries, {
                loopId: current.loopId,
                round: inside.snapshot.round,
                attempt: inside.snapshot.attempt,
                branchId: inside.snapshot.branchId,
                transactionId: inside.snapshot.transactionId,
            });
            if (openAssistance) {
                return this.assistancePendingGuardResult(current, openAssistance);
            }
            const governance = this.governanceMutationGuard(current, context);
            if (governance)
                return governance;
            // v4.1.4: the held-prompt guards run before the lease, as for a dream:
            // a refused recompile writes nothing, and a stalled decided attempt gets
            // its refusal (with the exits) rather than a lease conflict.
            const heldGuard = this.lifecycle.heldRecompileGuard(current, inside.snapshot, context.history);
            if (heldGuard)
                return heldGuard;
            if (record) {
                const prior = priorTool([...context.history.rounds, inside.snapshot], record);
                if (prior === "conflict")
                    return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                        submissionError: { code: "invalid_argument", details: { reason_code: "tool_result_conflict" } } };
                if (prior)
                    return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                        submissionHandle: parsed, toolReceipt: { status: "duplicate", ref: prior } };
            }
            const plan = confirmation ? verifiedDelivery(inside.snapshot.promptArtifact) : undefined;
            if (confirmation && (!plan?.openingSource || plan.scope !== inside.snapshot.sources.heldId ||
                plan.deliveryRef !== confirmation.deliveryRef ||
                plan.requiredGaps.length || typeof confirmation.instanceId !== "string" ||
                !/^[^\x00-\x1f]{1,256}$/.test(confirmation.instanceId) ||
                confirmation.instanceId.trim() !== confirmation.instanceId)) {
                return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                    submissionError: { code: "invalid_argument", details: { reason_code: "opening_unavailable" } } };
            }
            if (instruction && typeof instruction !== "string") {
                const visible = visibleInputs(context.history, inside.snapshot.sources);
                const prior = priorInput(visible, instruction);
                if (prior === "conflict") {
                    return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                        submissionError: { code: "invalid_argument", details: { reason_code: "source_conflict" } },
                        incoming: { status: "not_received" }, inputDelivery: "none" };
                }
                // Initialization requires an empty round or an exact retry. A
                // receipt from an earlier round cannot stand in for this one. Check
                // inside the mutation queue so retries cannot append a second origin.
                if ("mode" in change && change.mode === "initialize") {
                    const here = inside.snapshot.sources.inputs;
                    if (prior ? here.length !== 1 || here[0].localRef !== prior.localRef : here.length !== 0)
                        return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                            submissionError: { code: "invalid_argument", details: { reason_code: "input_initialization_conflict" } },
                            incoming: { status: "not_received" }, inputDelivery: "none" };
                }
                if (prior)
                    return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                        submissionHandle: parsed, incoming: { status: "duplicate", localRef: prior.localRef },
                        inputDelivery: "none" };
                const issue = requestSelectionIssue(visible, instruction);
                if (issue) {
                    return { sessionId: current.sessionId, round: current.currentRound, prompt: null,
                        submissionError: { code: "invalid_argument", details: { reason_code: issue } },
                        incoming: { status: "not_received" }, inputDelivery: "none" };
                }
            }
            if (this.stalledWithoutLease(current))
                return this.sessionStateResult(current);
            if (!current.leaseToken ||
                !this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
            }
            try {
                operation.guardSession(current);
                if (record) {
                    const held = inside.snapshot;
                    const row = { afterDreams: held.dreams.length, afterInputs: held.sources.inputs.length, record };
                    const sources = { ...held.sources, toolObservations: [...(held.sources.toolObservations ?? []), row] };
                    const saved = await this.lifecycle.recompileHeldPrompt(current, { ...held, sources }, { currentUserInstruction: held.promptArtifact?.currentUserInstruction, event: "tool_observation" }, operation, context);
                    if (saved.submissionError || !saved.submissionHandle ||
                        current.roundSnapshot?.sources.toolObservations?.at(-1) !== row)
                        return saved;
                    return { ...saved, toolReceipt: { status: "stored", ref: toolRef(sources, row) } };
                }
                if (confirmation) {
                    return await this.lifecycle.acknowledgeOpening(current, inside.snapshot, confirmation.instanceId, operation, context);
                }
                return await this.lifecycle.recompileHeldWithInstruction(current, instruction, operation, context);
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    if (error.reason === "lease") {
                        return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
                    }
                    return this.sessionStateResult(current);
                }
                if (this.isLeaseConflict(error)) {
                    if (current.status === "paused" || current.status === "stopped") {
                        return this.sessionStateResult(current);
                    }
                    return this.leaseConflictResult(error.loopId, this.findSessionEntry(error.loopId));
                }
                throw error;
            }
        });
    }
    /** v4.1.4: rewrite the held round's Loop Memory without ending the round.
     *
     *  The handle is the only anchor (stale → `submission_handle_mismatch`
     *  without re-delivering a prompt). The patch's structure is checked before
     *  the queue; inside it, one history read feeds the held-prompt guards, the
     *  restore/governance guards, the dream validation (all before the lease
     *  heartbeat) and the recompile. A dream writes only the session's held
     *  snapshot: no Vault round, evidence, checkpoint, governance event or
     *  round/attempt change. */
    async dream(handle, memoryPatch, delivery = DEFAULT_DREAM_DELIVERY) {
        const parsed = parseSubmissionHandle(handle);
        if (!parsed) {
            return this.dreamRefusal(this.handleRequiredResult(), undefined, "submission_handle_required");
        }
        const session = this.sessions.get(parsed.sessionId);
        if (!session) {
            return this.dreamRefusal(this.sessionNotFoundResult(parsed.sessionId), undefined, "session_not_found");
        }
        if (session.status !== "running" && session.status !== "stalled") {
            return this.dreamRefusal(this.sessionStateResult(session), session.roundSnapshot ?? undefined, "session_state");
        }
        const check = validateSubmissionHandle(parsed, session);
        if (!check.ok)
            return this.dreamMismatchResult(check, session);
        // A malformed or over-ceiling patch is refused BEFORE the queue and the
        // lease heartbeat: zero side effects, and the same handle stays valid.
        const malformed = this.lifecycle.dreamStructureRefusal(session, check.snapshot, memoryPatch);
        if (malformed)
            return malformed;
        return this.runLoopMutation(session.loopId, "dream", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current) {
                return this.dreamRefusal(this.sessionNotFoundResult(session.sessionId), undefined, "session_not_found");
            }
            if (current.status !== "running" && current.status !== "stalled") {
                return this.dreamRefusal(this.sessionStateResult(current), current.roundSnapshot ?? undefined, "session_state");
            }
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.dreamMismatchResult(inside, current);
            const held = inside.snapshot;
            // ONE request-phase history snapshot for every guard, the validation
            // and the compile.
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const guard = this.lifecycle.heldRecompileGuard(current, held, context.history);
            if (guard) {
                return this.dreamRefusal(guard, held, dreamRefusalReason(guard));
            }
            const pending = this.restorePendingResult(current, context.history);
            if (pending)
                return this.dreamRefusal(pending, held, "restore_pending");
            const openAssistance = findOpenOperatorRequest(context.history.entries, {
                loopId: current.loopId,
                round: held.round,
                attempt: held.attempt,
                branchId: held.branchId,
                transactionId: held.transactionId,
            });
            if (openAssistance) {
                return this.dreamRefusal(this.assistancePendingGuardResult(current, openAssistance), held, "assistance_pending");
            }
            const governance = this.governanceMutationGuard(current, context);
            if (governance)
                return this.dreamRefusal(governance, held, "loop_terminal");
            // Validate the candidate and check for no effect before any write.
            // They are decided before the lease heartbeat, so a refused or no-op
            // dream writes nothing — not even a lease renewal.
            const plan = this.lifecycle.planDream(current, held, memoryPatch, context);
            if (plan.kind === "result")
                return plan.result;
            if (this.stalledWithoutLease(current)) {
                return this.dreamRefusal(this.sessionStateResult(current), held, "session_state");
            }
            if (!current.leaseToken ||
                !this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                return this.dreamRefusal(this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId)), held, "lease_conflict");
            }
            try {
                operation.guardSession(current);
                const result = await this.lifecycle.applyDream(current, held, plan, delivery, operation, context);
                if (result.submissionError?.details?.reason_code === "storage_unconfirmed") {
                    // Do not let an unconfirmed in-memory version overwrite a later save.
                    this.sessions.delete(current.sessionId);
                }
                return result;
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    if (error.reason === "lease") {
                        return this.dreamRefusal(this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId)), held, "lease_conflict");
                    }
                    return this.dreamRefusal(this.sessionStateResult(current), held, "operation_interrupted");
                }
                if (this.isLeaseConflict(error)) {
                    if (current.status === "paused" ||
                        current.status === "stopped") {
                        return this.dreamRefusal(this.sessionStateResult(current), held, "session_state");
                    }
                    return this.dreamRefusal(this.leaseConflictResult(error.loopId, this.findSessionEntry(error.loopId)), held, "lease_conflict");
                }
                throw error;
            }
        });
    }
    /** v4.1.4: a dream refusal never re-delivers a prompt; the current handle
     *  rides the result so the caller can re-anchor. */
    dreamMismatchResult(check, session) {
        return this.dreamRefusal(this.handleMismatchFailure(check, session), session.roundSnapshot ?? undefined, "submission_handle_mismatch");
    }
    /** v4.1.4: stamp the dream block on a refusal so applied / no_effect /
     *  refused are distinguishable without inspecting the error envelope. */
    dreamRefusal(result, held, reason) {
        return {
            ...result,
            dream: {
                applied: false,
                reason,
                memory: null,
                dreams_this_round: held?.dreams.length ?? 0,
            },
        };
    }
    /** v3.9.7: submit an Agent-initiated recovery. v4.0.0: the handle is the
     *  only anchor; shape and target visibility are checked before the
     *  queue/lease, and the exact handle is re-checked before lease renewal. */
    async recover(handle, recovery, inputs) {
        const preflight = this.preflightNext(handle);
        if ("refusal" in preflight)
            return preflight.refusal;
        const { session, handle: parsed } = preflight;
        const normalizedInputs = normalizeInvocationInputs(inputs);
        if (!getPolicy().engine.agent_recovery_enabled) {
            return this.recoveryDisabledResult(parsed, session);
        }
        const invalid = (detail) => ({
            sessionId: session.sessionId,
            round: session.currentRound,
            submissionHandle: parsed,
            prompt: null,
            submissionError: {
                code: "recovery_invalid",
                details: { reason_code: "invalid_shape", detail },
            },
        });
        if (!isRecord(recovery))
            return invalid("recovery must be an object");
        const keys = Object.keys(recovery);
        if (keys.some((key) => key !== "target_checkpoint_id" && key !== "reason" && key !== "memory_patch")) {
            return invalid("recovery accepts only target_checkpoint_id, reason and memory_patch");
        }
        if (typeof recovery.target_checkpoint_id !== "string" ||
            recovery.target_checkpoint_id.trim().length === 0) {
            return invalid("target_checkpoint_id must be a non-empty string");
        }
        if (typeof recovery.reason !== "string" ||
            recovery.reason.trim().length === 0 ||
            recovery.reason.length > 500) {
            return invalid("reason must be a non-empty string of at most 500 characters");
        }
        // v4.1.2: the recovery patch is part of the required contract. It is
        // structurally validated before the queue/lease; the base-dependent
        // checks (remove policy, produced entry/char ceilings) run once the
        // committed target is known. `{}` is a legal no-op.
        if (!("memory_patch" in recovery) || recovery.memory_patch === undefined) {
            return {
                sessionId: session.sessionId,
                round: session.currentRound,
                submissionHandle: parsed,
                prompt: null,
                submissionError: {
                    code: "recovery_invalid",
                    details: {
                        reason_code: "memory_patch_required",
                        detail: "memory_patch is required; {} means no new recovery cognition.",
                    },
                },
            };
        }
        const requestedPatch = normalizeLoopMemoryPatch(recovery.memory_patch);
        if (!requestedPatch || Object.keys(requestedPatch).some(k => k !== "upsert")) {
            const issues = loopMemoryStructureIssues(recovery.memory_patch);
            if (!issues.length)
                issues.push({ path: "memory_patch", code: "remove_not_allowed",
                    detail: "a recovery patch may only upsert" });
            return {
                sessionId: session.sessionId,
                round: session.currentRound,
                submissionHandle: parsed,
                prompt: null,
                submissionError: {
                    code: "recovery_invalid",
                    details: {
                        reason_code: "memory_patch_invalid",
                        memory_errors: issues,
                        detail: "memory_patch is malformed or over its structural limits: " +
                            issues.map((issue) => `${issue.path} ${issue.detail}`).join("; "),
                    },
                },
            };
        }
        const targetCheckpointId = recovery.target_checkpoint_id;
        const reason = recovery.reason;
        const validatedRecovery = {
            target_checkpoint_id: targetCheckpointId,
            reason,
        };
        return this.runLoopMutation(session.loopId, "recover", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current)
                return this.sessionNotFoundResult(session.sessionId);
            if (current.status !== "running" && current.status !== "stalled") {
                return this.sessionStateResult(current);
            }
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.handleMismatchFailure(inside, current);
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const pendingInside = this.restorePendingResult(current, context.history);
            if (pendingInside)
                return pendingInside;
            // Read-only visibility check against the exact held snapshot. An invalid
            // target must not cause a lease renewal or a directive.
            // A pending directive outranks target validation; the lifecycle retries
            // the same restore and never commits a second directive.
            let targetRef = null;
            if (!context.history.pendingDirective) {
                // A recovery from a stale held prompt (its round
                // already committed: a crash between the Vault commit and the session
                // save) would abandon a committed round the Agent has not seen. It is
                // refused before the target is even read; resume reconciles first.
                const stale = this.lifecycle.committedHeldGuard(current, inside.snapshot, context.history);
                if (stale)
                    return stale;
                const resolved = findCheckpointRef({
                    entries: context.history.entries,
                    // v4.1.7: reuse the request's decoded branch instead of decoding
                    // every entry again just to read checkpoint references.
                    views: context.history.rounds,
                    held: inside.snapshot,
                    checkpointId: targetCheckpointId,
                });
                if (!resolved.ok) {
                    return {
                        sessionId: current.sessionId,
                        round: current.currentRound,
                        submissionHandle: inside.handle,
                        prompt: null,
                        submissionError: {
                            code: resolved.code,
                            details: {
                                target_checkpoint_id: targetCheckpointId,
                                reason_code: resolved.reason,
                                detail: resolved.detail,
                                current_round: current.currentRound,
                            },
                        },
                    };
                }
                targetRef = resolved;
            }
            // v4.1.2: a zero-operation patch on an existing pending redo is the
            // idempotent "no new recovery cognition" signal: continue the pending
            // restore/redelivery. A non-empty patch cannot be added to that
            // directive. Without a pending directive the patch is validated against
            // the entry set visible at the fork point, AFTER the target is known
            // and BEFORE any governance write or lease renewal.
            let recoveryMemoryPatch = requestedPatch;
            const patchOperations = requestedPatch.upsert?.length ?? 0;
            if (context.history.pendingDirective) {
                if (patchOperations > 0) {
                    return {
                        sessionId: current.sessionId,
                        round: current.currentRound,
                        submissionHandle: inside.handle,
                        prompt: null,
                        submissionError: {
                            code: "recovery_invalid",
                            details: {
                                reason_code: "pending_redo",
                                detail: "A pending redo cannot carry a new memory_patch. Submit the " +
                                    "patch in the redo round instead.",
                            },
                        },
                    };
                }
            }
            else {
                const validation = validateLoopMemoryPatch(requestedPatch, memoryFrame(context.history, { until: targetRef.ref.redoRound }), { allowRemove: false });
                if (validation.issues.length > 0 || !validation.patch) {
                    return {
                        sessionId: current.sessionId,
                        round: current.currentRound,
                        submissionHandle: inside.handle,
                        prompt: null,
                        submissionError: {
                            code: "recovery_invalid",
                            details: {
                                reason_code: "memory_patch_invalid",
                                memory_errors: validation.issues,
                                detail: "memory_patch is malformed or over its limits: " +
                                    validation.issues.map((issue) => `${issue.path} ${issue.detail}`).join("; "),
                            },
                        },
                    };
                }
                recoveryMemoryPatch = validation.patch;
            }
            const governance = this.governanceMutationGuard(current, context);
            if (governance)
                return governance;
            if (!getPolicy().engine.agent_recovery_enabled) {
                return this.recoveryDisabledResult(inside.handle, current);
            }
            // v4.1.4: a stalled save released the lease. A recovery directive is a
            // recovery attempt, like resume: re-claim the lease before any write (a
            // takeover by another process still fails it) and run as running so the
            // heartbeat covers the restore; a failure saves stalled again. The
            // commit stores accept a directive only from a running session
            // document, so the attempt is durable as running before it starts. This
            // is the exit a governance_recovery_incomplete stall names.
            if (current.status === "stalled" && !current.leaseToken) {
                const token = this.reclaimSession(current);
                if (token) {
                    current.leaseToken = token;
                    current.status = "running";
                    try {
                        this.lifecycle.save(current, { expectedStatus: "stalled" });
                    }
                    catch (error) {
                        if (!this.isLeaseConflict(error))
                            throw error;
                        // The document moved on (another owner resumed it): give back
                        // the lease just claimed and report the conflict below.
                        this.sessionStore?.releaseLease?.(current.loopId, token);
                        current.leaseToken = undefined;
                        current.status = "stalled";
                    }
                }
            }
            if (!current.leaseToken ||
                !this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
            }
            try {
                operation.guardSession(current);
                return await withInputReceipt(current, normalizedInputs, () => this.lifecycle.recover(current.sessionId, {
                    ...validatedRecovery,
                    memory_patch: recoveryMemoryPatch,
                }, normalizedInputs, operation, context));
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    if (error.reason === "lease") {
                        return this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
                    }
                    return this.sessionStateResult(current);
                }
                if (this.isLeaseConflict(error)) {
                    if (current.status === "paused" || current.status === "stopped") {
                        return this.sessionStateResult(current);
                    }
                    return this.leaseConflictResult(error.loopId, this.findSessionEntry(error.loopId));
                }
                if (error instanceof GovernanceWriteError) {
                    const handle = makeSubmissionHandle(current);
                    return {
                        sessionId: current.sessionId,
                        round: current.currentRound,
                        ...(handle ? { submissionHandle: handle } : {}),
                        prompt: null,
                        stopDetail: error.message,
                        submissionError: {
                            code: error.code,
                            details: { reason_code: error.code, detail: error.message },
                        },
                    };
                }
                throw error;
            }
        });
    }
    recoveryDisabledResult(handle, session) {
        return {
            sessionId: session.sessionId,
            round: session.currentRound,
            submissionHandle: handle,
            prompt: null,
            submissionError: {
                code: "recovery_disabled",
                details: { policy: "engine.agent_recovery_enabled" },
            },
        };
    }
    /** v3.9.7: Agent-created mid-round savepoint. v4.0.0: handle identity is
     *  checked before the queue and again before lease renewal; capture/save
     *  happen only after both. A checkpoint never changes the handle. */
    async checkpoint(handle) {
        const parsed = parseSubmissionHandle(handle);
        if (!parsed) {
            const detail = "submissionHandle must be an object with exactly sessionId, roundId, " +
                "and transactionId as non-empty strings.";
            return {
                error: "submission_handle_required",
                errorMessage: `${detail} Copy it from the latest LoopForge response. ${LOST_HANDLE_ROUTING}`,
                details: { reason_code: "shape", detail },
            };
        }
        const session = this.sessions.get(parsed.sessionId);
        if (!session) {
            return {
                error: "session_not_found",
                errorMessage: "No session exists with this ID.",
                sessionId: parsed.sessionId,
            };
        }
        if (session.status !== "running") {
            const current = makeSubmissionHandle(session);
            return {
                error: "checkpoint_invalid",
                errorMessage: `Session is ${session.status}; a checkpoint requires a running held evaluation.`,
                sessionId: session.sessionId,
                ...(current ? { submissionHandle: current } : {}),
                details: { reason_code: "session_not_running" },
            };
        }
        const check = validateSubmissionHandle(parsed, session);
        if (!check.ok)
            return this.checkpointMismatchResult(check, session);
        return this.runLoopMutation(session.loopId, "checkpoint", async (operation) => {
            const current = this.sessions.get(session.sessionId);
            if (!current) {
                return {
                    error: "session_not_found",
                    errorMessage: "No session exists with this ID.",
                    sessionId: session.sessionId,
                };
            }
            if (current.status !== "running") {
                const currentHandle = makeSubmissionHandle(current);
                return {
                    error: "checkpoint_invalid",
                    errorMessage: `Session is ${current.status}; a checkpoint requires a running held evaluation.`,
                    sessionId: current.sessionId,
                    ...(currentHandle ? { submissionHandle: currentHandle } : {}),
                    details: { reason_code: "session_not_running" },
                };
            }
            // Authoritative re-check: after the queue is acquired, before the lease
            // heartbeat. A checkpoint must never capture or save for a stale handle.
            const inside = validateSubmissionHandle(parsed, current);
            if (!inside.ok)
                return this.checkpointMismatchResult(inside, current);
            operation.guardSession(current);
            const context = loadHistoryContext(this.loopStore, current.loopId);
            const pending = this.restorePendingResult(current, context.history);
            if (pending) {
                return {
                    error: "restore_pending",
                    errorMessage: "A pending restore must be completed by loopforge_resume before creating a checkpoint.",
                    sessionId: current.sessionId,
                    submissionHandle: inside.handle,
                    details: { reason_code: "restore_pending" },
                };
            }
            const openAssistance = findOpenOperatorRequest(context.history.entries, {
                loopId: current.loopId,
                round: inside.snapshot.round,
                attempt: inside.snapshot.attempt,
                branchId: inside.snapshot.branchId,
                transactionId: inside.snapshot.transactionId,
            });
            if (openAssistance) {
                return {
                    error: "assistance_pending",
                    errorMessage: `Operator request ${openAssistance.requestId} is open for this held ` +
                        "attempt. Call loopforge_resume to repair the pause and fetch the " +
                        "pending question before creating a checkpoint.",
                    sessionId: current.sessionId,
                    submissionHandle: inside.handle,
                    details: {
                        reason_code: "assistance_pending",
                        request_id: openAssistance.requestId,
                        next: "loopforge_resume",
                    },
                };
            }
            if (!current.leaseToken ||
                !this.renewSessionLease(current.loopId, current.leaseToken)) {
                this.invalidateLoop(current.loopId, "lease_lost");
                const conflict = this.leaseConflictResult(current.loopId, this.findSessionEntry(current.loopId));
                return {
                    error: "lease_conflict",
                    errorMessage: conflict.stopDetail ?? "Another process owns this loop.",
                    sessionId: current.sessionId,
                    details: { reason_code: "lease_conflict" },
                };
            }
            const held = inside.snapshot;
            const store = this.checkpointStoreFor?.(current.loopId);
            if (!store) {
                return {
                    error: "checkpoint_unavailable",
                    errorMessage: "No workspace checkpoint store is configured for this loop.",
                    sessionId: current.sessionId,
                    submissionHandle: inside.handle,
                    details: { reason_code: "store_unavailable" },
                };
            }
            let exclude;
            try {
                exclude = runtimeWorkspacePaths(process.cwd()).exclude;
            }
            catch (error) {
                return {
                    error: "checkpoint_unavailable",
                    errorMessage: `The runtime state directory could not be resolved: ${String(error)}`,
                    sessionId: current.sessionId,
                    submissionHandle: inside.handle,
                    details: { reason_code: "state_directory_invalid" },
                };
            }
            let manifest;
            try {
                // Workspace-wide serialization: two loops share one cwd, so a
                // checkpoint capture must not interleave with another loop's evidence
                // or restore.
                manifest = await operation.withWorkspace(() => store.capture({
                    round: held.round,
                    role: "mid",
                    cwd: process.cwd(),
                    exclude,
                    signal: operation.signal,
                    timeoutMs: Math.max(60_000, getPolicy().evidence.timeout_ms),
                }));
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    return {
                        error: error.reason === "lease" ? "lease_conflict" : "checkpoint_invalid",
                        errorMessage: error.reason === "lease"
                            ? "Another process owns this loop; the checkpoint was not captured."
                            : `Session is ${current.status}; the checkpoint was not captured.`,
                        sessionId: current.sessionId,
                        submissionHandle: inside.handle,
                        details: {
                            reason_code: error.reason === "lease"
                                ? "lease_conflict"
                                : "session_interrupted",
                        },
                    };
                }
                if (error instanceof CheckpointError) {
                    return {
                        error: error.code,
                        errorMessage: error.message,
                        sessionId: current.sessionId,
                        submissionHandle: inside.handle,
                        details: { reason_code: error.reasonCode },
                    };
                }
                return {
                    error: "checkpoint_failed",
                    errorMessage: String(error),
                    sessionId: current.sessionId,
                    submissionHandle: inside.handle,
                    details: { reason_code: "capture_error" },
                };
            }
            // The capture yielded to the event loop; a concurrent advance/pause may
            // have invalidated the held transaction. Never attach an orphan
            // checkpoint to a different attempt.
            const after = validateSubmissionHandle(parsed, this.sessions.get(session.sessionId) ?? current);
            if (!after.ok) {
                return {
                    error: "checkpoint_invalid",
                    errorMessage: "The held attempt changed while the checkpoint was captured.",
                    sessionId: current.sessionId,
                    ...(after.current ? { submissionHandle: after.current } : {}),
                    details: { reason_code: "identity_changed" },
                };
            }
            // A pause/stop during the capture must not attach the savepoint. The
            // captured manifest is an orphan file (harmless); it is never visible
            // through the held transaction.
            try {
                operation.guardSession(current);
            }
            catch (error) {
                if (error instanceof OperationInterruptedError) {
                    if (error.reason === "lease") {
                        return {
                            error: "lease_conflict",
                            errorMessage: "Another process owns this loop; the checkpoint was not attached.",
                            sessionId: current.sessionId,
                            submissionHandle: after.handle,
                            details: { reason_code: "lease_conflict" },
                        };
                    }
                    return {
                        error: "checkpoint_invalid",
                        errorMessage: `Session is ${current.status}; the checkpoint was not attached.`,
                        sessionId: current.sessionId,
                        submissionHandle: after.handle,
                        details: { reason_code: "session_interrupted" },
                    };
                }
                throw error;
            }
            const ref = buildCheckpointRef(manifest, {
                transactionId: held.transactionId,
                branchId: held.branchId,
            });
            const previous = held.checkpoints ?? [];
            const duplicate = previous.find((item) => item.checkpointId === ref.checkpointId);
            // The cap counts DISTINCT savepoints. Re-capturing an already visible
            // state is idempotent and must still return the existing ref at the cap.
            if (!duplicate &&
                previous.length >= MAX_MID_CHECKPOINTS_PER_TRANSACTION) {
                return {
                    error: "checkpoint_limit",
                    errorMessage: `This attempt already has ${MAX_MID_CHECKPOINTS_PER_TRANSACTION} mid-round checkpoints.`,
                    sessionId: current.sessionId,
                    submissionHandle: after.handle,
                    details: { reason_code: "mid_checkpoint_cap" },
                };
            }
            if (!duplicate) {
                held.checkpoints = [...previous, ref];
                try {
                    this.lifecycle.save(current, {
                        ...(operation.expectedStatus
                            ? { expectedStatus: operation.expectedStatus }
                            : {}),
                    });
                }
                catch (error) {
                    held.checkpoints = previous;
                    return {
                        error: "checkpoint_failed",
                        errorMessage: `The checkpoint manifest was written but the session could not be saved: ${String(error)}. Retry returns the same id.`,
                        sessionId: current.sessionId,
                        submissionHandle: after.handle,
                        details: { reason_code: "session_save_failed" },
                    };
                }
            }
            return {
                sessionId: current.sessionId,
                submissionHandle: after.handle,
                checkpointId: manifest.checkpointId,
                round: held.round,
                role: "mid",
                redoRound: manifest.round,
                createdAt: (duplicate ?? ref).createdAt,
                ...(() => {
                    const boundary = store.readBoundary(manifest.boundaryHash);
                    return {
                        ...(boundary.head ? { head: boundary.head } : {}),
                        fileCount: boundary.fingerprints.length,
                    };
                })(),
                contentCount: manifest.contents.length,
                contentHash: manifest.contentHash,
            };
        });
    }
    /** Replay timeline for a session — creates ReplayBackend from the stored backend. */
    replayTimeline(sessionId, context) {
        const session = this.sessions.get(sessionId);
        if (!session)
            return null;
        return this.replayByLoop(session.loopId, context);
    }
    /** v3.3.1: Replay a loop straight from the vault — no in-memory session
     *  needed. Time travel over committed rounds is a property of the store
     *  (ReplayBackend reads round documents), so a process restart must not
     *  revoke it: the session registry was an artificial prerequisite that
     *  made every vault loop unreplayable after restart.
     *  Returns null when the loop has no committed rounds. */
    replayByLoop(loopId, context) {
        validateLoopId(loopId);
        const replay = new ReplayBackend(this.loopStore);
        const timeline = replay.page(loopId, undefined, context?.history).timeline;
        return timeline.length > 0 ? timeline : null;
    }
    /** v4.0.2: a bounded replay page with its window metadata. `null` only when
     *  the session does not exist; an empty loop returns an empty page. */
    replayPage(sessionId, opts, context) {
        const session = this.sessions.get(sessionId);
        if (!session)
            return null;
        return this.replayPageByLoop(session.loopId, opts, context);
    }
    replayPageByLoop(loopId, opts, context) {
        validateLoopId(loopId);
        return new ReplayBackend(this.loopStore).page(loopId, opts, context?.history);
    }
    /** v3.9.6: committed rollback directives for the replay view. They are
     *  events, not normal rounds; the timeline stays a normal-round projection. */
    replayRollbacks(loopId, context) {
        validateLoopId(loopId);
        return replayDirectives((context?.history ??
            loadCommittedHistory(this.loopStore, loopId)).directives);
    }
}
//# sourceMappingURL=session.js.map