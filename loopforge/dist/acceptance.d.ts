/** v4.1.1 / v4.1.4 — Operator-declared criterion bindings.
 *
 *  The Operator declares, once at loop start, which success criteria are
 *  verified with which configured after-capable commands. LoopForge validates
 *  the declaration and stores it as immutable METADATA on the acceptance
 *  surface; it renders `verify_with` beside the criterion.
 *
 *  v4.1.4: LoopForge does not evaluate the bindings per round, does not label
 *  criteria, does not reject or terminate on them and does not derive the stop
 *  reason from them. Strictness comes only from the existing `required: true`
 *  command rule in the round gate. A criterion without a binding stays an
 *  Agent claim.
 */
import type { CriterionVerificationBinding } from "./protocol.js";
import type { LoopPolicy } from "./policy.js";
/** The Operator may bind at most this many criteria. Code constant — a
 *  policy knob must not change the acceptance surface. */
export declare const MAX_CRITERION_BINDINGS = 24;
export interface CriterionBindingIssue {
    field: string;
    reason: string;
    detail: string;
}
export interface CriterionBindingValidation {
    /** Normalized bindings; present only when `issues` is empty. */
    bindings?: CriterionVerificationBinding[];
    issues: CriterionBindingIssue[];
}
/** Validate the Operator's `criterionBindings` start input.
 *
 *  - `criterion` must match exactly one success criterion by normalized exact
 *    text; the stored text is the Operator's original criterion string.
 *  - `verify_with` must be non-empty, deduplicated, and name enabled
 *    after-capable configured commands.
 *  - one binding per criterion; at most MAX_CRITERION_BINDINGS.
 *  Every failure is an `invalid_argument` at the tool boundary. */
export declare function validateCriterionBindings(raw: unknown, successCriteria: ReadonlyArray<string>, policy?: LoopPolicy): CriterionBindingValidation;
//# sourceMappingURL=acceptance.d.ts.map