/** RoundCoordinator — the round-boundary pipeline (v1.17 / v4.1.4).
 *
 *  Three steps, in this order:
 *
 *    round gate → evidence posture → stop declaration mapping
 *
 *  The gate has exactly two machine vetoes (`evaluateRoundGate`). The posture
 *  is a pure observation projection, derived once here and persisted with the
 *  accepted transaction. The stop reason is a pure mapping of the Agent's
 *  declaration — `completed` means the success stop passed the gate, never a
 *  machine verification verdict.
 *
 *  Persistence is owned by round-transaction.ts so reject paths remain
 *  side-effect free and accepted decisions can be replayed idempotently.
 */
import type { LoopStore } from "./loop-store.js";
import { type CommittedHistory } from "./history.js";
import type { MachineObservation } from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
import type { EvidencePosture, RoundOutcome, SelfEvaluation, StopReason, VerificationFlag } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
/** Input to a single round processing step. */
export interface RoundProcessInput {
    loopId: string;
    currentRound: number;
    maxRounds: number;
    /** The pre-commit history loaded once by the advance path. When absent,
     *  this coordinator loads it itself (direct/library callers). */
    history?: CommittedHistory;
    /** The agent's self-evaluation for this round. */
    selfEval: SelfEvaluation;
    /** How many consecutive rounds have been rejected by enforcement. */
    consecutiveRejections: number;
    /** Which check rejected the previous round — the ladder counts the check's
     *  own streak. */
    lastRejectionCheck?: string;
    /** Evidence snapshots from configured providers. */
    evidenceDeltas?: ObservationDelta[];
    /** Full round-start observations for drift facts. */
    beforeEvidence?: MachineObservation[];
    /** Present when this round is a verified recovery redo. */
    restore?: RoundTransactionSnapshot["restore"];
    /** This submission's after observations. */
    afterEvidence?: MachineObservation[];
    /** The trusted round-start fingerprint of every configured command's
     *  entrypoint files. Its presence makes an observably unchanged entrypoint
     *  a fact (`entrypointChanged: false`). */
    entrypointTrust?: Record<string, string>;
}
/** Result of processing a round through the coordinator. */
export interface RoundProcessResult {
    /** What the caller should do next. */
    action: "continue" | "stop" | "reject" | "terminate" | "recovery";
    /** The Agent's recovery reason (recovery directives only). */
    reason?: string;
    /** Committed rollback directive facts. */
    recovery?: import("./protocol.js").RecoveryDirective;
    /** Reason for stop (set when action is "stop" or "terminate"). */
    stopReason?: StopReason;
    /** Rejection prompt (set when action is "reject"). */
    rejectionPrompt?: string;
    /** The rejected/terminated attempt's findings. v4.1.4 (D14): present ONLY
     *  on a rejected or terminated attempt. An accepted round, a stop and a
     *  rollback directive commit without it — the gate has no warn/info
     *  checks, so there is nothing to commit. */
    verificationFlags?: VerificationFlag[];
    /** Enforcement reason (set when rejected or terminated). */
    enforcementReason?: string;
    /** The Agent-declared outcome; null only for a rollback directive. */
    agentOutcome: RoundOutcome | null;
    /** The ONE evidence posture, derived once per attempt and persisted with
     *  the accepted transaction. */
    evidencePosture: EvidencePosture;
    /** Which gate check fired (set when action is "reject" or "terminate"). */
    rejectionCheck?: string;
}
export declare class RoundCoordinator {
    private store;
    constructor(store?: LoopStore);
    /** Process a single round's self-evaluation through the decision pipeline:
     *  gate → posture → stop declaration mapping. */
    processRound(input: RoundProcessInput): RoundProcessResult;
}
//# sourceMappingURL=round-coordinator.d.ts.map