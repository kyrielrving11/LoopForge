/** Pure recovery routing. The caller owns leases, I/O and all transitions.
 *  Only a committed directive can require a workspace restore. */
import type { PromptContextMode, RecoveryDirective, RecoveryTarget } from "../protocol.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";
type Pending = Pick<RecoveryDirective, "transaction_id"> & {
    target: Pick<RecoveryTarget, "redo_round">;
};
type Snapshot = Pick<RoundTransactionSnapshot, "round" | "restore">;
/** The snapshot decoder already binds a restore marker to its branch and round. */
export declare function needsRestore(pending: Pending | null | undefined, snapshot: Snapshot | undefined): boolean;
interface ResumeFacts {
    decidedAttempt: boolean;
    restoreRequired: boolean;
    committed: boolean;
    operatorRequest: boolean;
    rejectedAttempt?: number;
    heldContext?: PromptContextMode;
    invocationLost: boolean;
    hasInstruction: boolean;
}
type ResumeAction = {
    kind: "stalled" | "restore" | "reconcile" | "operator" | "redeliver" | "prepare";
} | {
    kind: "retry";
    invocationRecovery: boolean;
} | {
    kind: "recover_invocation";
};
/** Governance validity and terminal decisions are checked before this point.
 *  A verified redo falls through to normal held-round handling, including
 *  assistance and cold handoff. A missing retry prompt keeps its before-image. */
export declare function decideResume(facts: ResumeFacts): ResumeAction;
export declare function invocationRecoveryIssue(mode: PromptContextMode | undefined, attempt: number, retry?: {
    attempt: number;
    rejectedAttempt: number;
}): string | null;
export {};
//# sourceMappingURL=recovery-decision.d.ts.map