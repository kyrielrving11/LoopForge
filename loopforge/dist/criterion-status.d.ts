/** v4.1.4 — the ONE criterion-status derivation over committed history.
 *
 *  Each row carries the Operator's declared `verify_with` metadata and the
 *  latest Agent `cr-` claim. There is no machine axis: criterion bindings are
 *  declarations, not per-round labels. Zero persistence — re-derived from
 *  committed facts every time.
 */
import type { CriterionStatus, CriterionVerificationBinding } from "./protocol.js";
import type { CommittedRoundView } from "./committed-round.js";
export interface CriterionStatusInput {
    /** Committed rounds below `currentRound`. */
    rounds: ReadonlyArray<CommittedRoundView>;
    currentRound: number;
    /** Only `success_criteria` is read; the rest of the objective is not a
     *  criterion fact. */
    objective: {
        success_criteria: ReadonlyArray<string>;
    } | null;
    /** The immutable Operator bindings (empty when none were declared). */
    bindings?: ReadonlyArray<CriterionVerificationBinding>;
}
export declare function deriveCriterionStatuses(input: CriterionStatusInput): CriterionStatus[];
//# sourceMappingURL=criterion-status.d.ts.map