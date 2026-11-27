/** The ONE criterion-status derivation over committed history — a DUAL-AXIS
 *  view (v4.1.1).
 *
 *  - the machine axis is the latest committed `EvidencePosture.acceptance`
 *    fact for a BOUND criterion;
 *  - the claim axis is the latest Agent `cr-` claim.
 *
 *  Neither overwrites the other: an unbound criterion has no machine axis, and
 *  a bound criterion with no Agent claim still has a machine fact. Zero
 *  persistence — re-derived from committed facts every time.
 */
import type { AcceptanceStatus, CriterionStatus, CriterionVerificationBinding } from "./protocol.js";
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
    /** The latest committed machine acceptance fact per criterion. */
    machineFacts?: ReadonlyMap<string, {
        status: AcceptanceStatus;
        round: number;
    }>;
}
export declare function deriveCriterionStatuses(input: CriterionStatusInput): CriterionStatus[];
//# sourceMappingURL=criterion-status.d.ts.map