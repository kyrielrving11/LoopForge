/** LoopForge cognitive-state compiler.
 *
 * The compiler evolves structured state and renders one prompt artifact.
 * L0/L1/L2 control state density only; the external Agent owns reasoning.
 */
import { type LoopCompileRequest, type LoopCompileResponse, type LoopObjective, type LoopRoundResult, type OperatorAcceptance, type VerificationFlag } from "./protocol.js";
import { type CommittedRoundView } from "./committed-round.js";
import { type CommittedHistory } from "./history.js";
export interface PreviousRound {
    round: number;
    /** The goal identity used only to distinguish a goal change from an
     *  unobservable/empty goal. The other previous-round facts are read from
     *  `PreviousRoundFacts` (the committed view), never duplicated here. */
    goal_id: string;
}
/** ONE bundle of previous-round facts for a compile.
 *
 *  Every consumer (level policy, canonical state, evaluation block) reads
 *  this bundle instead of re-reading the caller's mutable projection. It is
 *  derived exclusively from the committed view; the typed request contributes
 *  only this attempt's verification findings. */
export interface PreviousRoundFacts {
    view: CommittedRoundView | null;
    result: LoopRoundResult | null;
    verificationFlags: VerificationFlag[];
    /** A committed Agent recovery directive targets this compile round's redo. */
    recoveryBoundary: boolean;
}
export declare function computeGoalTextHash(text: string): string;
/** Goal identity follows the immutable task. */
export declare function deriveGoalId(loopId: string, task: string): string;
export declare function getPreviousRound(round: number, context: Record<string, unknown> | null, history?: CommittedHistory): PreviousRound | null;
/** Reports cannot rewrite the operator task or its bindings. */
export declare function latestObjective(loopId: string, context: Record<string, unknown> | null, decodedHistory?: CommittedHistory): LoopObjective | null;
export declare function criteriaMatch(a: string, b: string): boolean;
export { deriveConstraintId, deriveCriterionId, isCriterionId, } from "./token-utils.js";
export declare function compileLoop(request: LoopCompileRequest, context: Record<string, unknown> | null, options?: {
    operatorAcceptance?: OperatorAcceptance;
}, committedHistory?: CommittedHistory): LoopCompileResponse;
//# sourceMappingURL=loop-compiler.d.ts.map