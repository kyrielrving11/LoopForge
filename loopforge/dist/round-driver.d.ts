/** Shared round lifecycle used by Runtime and MCP adapters.
 *
 * The driver owns compile -> state projection -> before evidence and
 * after evidence -> transaction evaluation. Transport-specific concerns such
 * as heartbeats, executor deadlines, MCP leases, and response formatting stay
 * in their adapters.
 */
import { type LoopStore } from "./loop-store.js";
import { LoopForgeEngine } from "./engine.js";
import type { MachineObservation } from "./protocol.js";
import type { BoundaryCapture } from "./git-boundary.js";
import type { LoopCompileRequest, LoopCompileResponse, OperatorAcceptance, PromptArtifact, SelfEvaluation, SubmissionDiagnostic } from "./protocol.js";
import type { CommittedHistory } from "./history.js";
import type { OperationHooks } from "./operation.js";
import type { RoundTransactionOutcome, RoundTransactionSnapshot } from "./round-transaction.js";
import { FileWorkspaceCheckpointStore } from "./workspace-checkpoint.js";
/** A pre-collected before baseline, used by the post-restore redo path. The
 *  boundary is the same pass's Git boundary, so the redo's own before-image
 *  is exactly the verified restored state. */
export interface PreparedBaseline {
    observations: MachineObservation[];
    boundary?: BoundaryCapture;
    /** Captured in the same workspace critical section as the baseline. */
    entrypointTrust?: Record<string, string>;
}
export interface PreparedRound {
    prompt: string;
    artifact?: PromptArtifact;
    level: "l0" | "l1" | "l2";
    evidenceBaseline: MachineObservation[];
    /** Round-start command entrypoint trust captured with before evidence. */
    entrypointTrust?: Record<string, string>;
    snapshot: RoundTransactionSnapshot;
    stateFileContent?: string;
    warnings?: string[];
    /** v3.0.1: The full compile response. Callers may cache it (e.g. for the
     *  typed projection) instead of recompiling for derived views. */
    compileResponse?: LoopCompileResponse;
}
export interface CompleteRoundInput {
    snapshot: RoundTransactionSnapshot;
    loopId: string;
    task: string;
    maxRounds: number;
    /** The owner+epoch allowed to commit this round. */
    lease: import("./lease.js").LeaseToken;
    /** v4.0.1: the pre-commit history the advance path already loaded. */
    history?: CommittedHistory;
    selfEval: SelfEvaluation;
    consecutiveRejections: number;
    /** L4 (v3.7.x): previous round's rejection check (own-streak basis). */
    lastRejectionCheck?: string;
    /** v3.8.3: trusted round-start entrypoint fingerprints (see RoundProcessInput). */
    entrypointTrust?: Record<string, string>;
    /** v3.9.1: normalization diagnostics and the submitted-field manifest. */
    normalizationDiagnostics?: SubmissionDiagnostic[];
    submittedFields?: string[];
    /** v4.1.0: the in-flight operation that owns the workspace mutex and the
     *  cancellation signal. After evidence settles the driver calls
     *  `preCommitGuard` (synchronous) immediately before `transaction.process`. */
    operation?: OperationHooks;
    /** v4.1.0: revalidates control + lease at the commit point, after the
     *  after-phase await. Must not perform I/O. */
    preCommitGuard?: () => void;
}
export interface CompletedRound {
    outcome: RoundTransactionOutcome;
    actualEvidence: MachineObservation[];
}
export interface CompleteRecoveryInput {
    snapshot: RoundTransactionSnapshot;
    loopId: string;
    /** The owner+epoch allowed to commit this directive. */
    lease: import("./lease.js").LeaseToken;
    /** v4.1.2: the request-phase snapshot, so the directive's memory patch is
     *  validated against its real base without a second history read. */
    history?: CommittedHistory;
    /** Built after the after-phase evidence has been collected, because the
     *  directive's skipped-file facts depend on it. */
    buildRecovery: (actualEvidence: MachineObservation[]) => import("./protocol.js").RecoveryDirective;
    /** v4.1.0: same contract as CompleteRoundInput. */
    operation?: OperationHooks;
    preCommitGuard?: () => void;
}
export declare class RoundDriver {
    private readonly engine;
    private readonly checkpointStore?;
    private readonly store;
    constructor(engine: LoopForgeEngine, store?: LoopStore, checkpointStore?: FileWorkspaceCheckpointStore | undefined);
    prepare(request: LoopCompileRequest, loopId: string, round: number, opts?: {
        branchId?: string;
        operatorAcceptance?: OperatorAcceptance;
        /** Post-restore baseline: compile only, do not capture again. */
        baseline?: PreparedBaseline;
        /** Set on the redo transaction after a verified restore. */
        restore?: RoundTransactionSnapshot["restore"];
        /** v4.1.0: cancellation + workspace mutex for the evidence phase. */
        operation?: OperationHooks;
        /** v4.1.0: the request's committed-history snapshot; avoids a second
         *  full Vault read inside the compiler. */
        history?: CommittedHistory;
    }): Promise<PreparedRound>;
    private compile;
    /** Compile a fresh prompt for a zero-commit enforcement retry. The logical
     * round ID and before-evidence snapshot remain stable; only attempt changes.
     *
     * v4.0.5: `invocationRecovery` marks the cold-handoff case. It only applies
     * below the escalation threshold — an escalated retry is already clean
     * context and keeps `rejection_escalation`. */
    prepareRetry(request: LoopCompileRequest, rejected: RoundTransactionSnapshot, rejectionNotice: string, consecutiveRejections: number, opts?: {
        invocationRecovery?: boolean;
        operation?: OperationHooks;
        history?: CommittedHistory;
    }): Promise<PreparedRound>;
    /** v4.0.5: recompile the HELD retry prompt for the SAME logical round and
     * attempt. This is not a new attempt, a recovery or a round advance: it
     * compiles only, never collects before/after evidence, never writes a Vault
     * round and never changes attempt/round.
     *
     * Any held prompt keeps its context boundary. If the held artifact is
     * already `invocation_recovery`, the flag is re-applied even when this call
     * carries only a new instruction, so a cold-context prompt can never fall
     * back to `same_round_retry`. */
    recompileHeld(request: LoopCompileRequest, held: RoundTransactionSnapshot, operation?: OperationHooks, history?: CommittedHistory): Promise<PreparedRound>;
    private finishPrepare;
    /** The ONE coordinator construction for a write. The engine is not a write
     *  dependency. */
    private coordinator;
    complete(input: CompleteRoundInput): Promise<CompletedRound>;
    /** v3.9.6: collect the abandoned round's after evidence, then commit the
     *  rollback directive. The Agent has already decided to abandon; this path
     *  never runs verification/enforcement on the abandoned work. */
    completeRecovery(input: CompleteRecoveryInput): Promise<CompletedRound>;
    recover(snapshot: RoundTransactionSnapshot): RoundTransactionOutcome | null;
    /** v4.1.0: workspace-mutating/observing phases run under the process-wide
     *  mutex. The mutex is never passed to a provider: providers only receive
     *  the merged cancellation signal. */
    private withWorkspace;
    private collectEvidence;
}
//# sourceMappingURL=round-driver.d.ts.map