/** v4.1.1 — Operator-owned criterion bindings.
 *
 *  The Operator declares, once at loop start, which success criteria a
 *  configured after-capable command should machine-check. LoopForge validates
 *  the declaration, freezes each bound command's configuration hash at start,
 *  and evaluates the bindings on EVERY round from that round's after
 *  observations. It produces FACTS and deterministic labels only: it never
 *  rejects, terminates or blocks a round. Strictness comes only from the
 *  existing `required: true` command rule in the verification gate.
 *
 *  A criterion without a binding stays an Agent claim; no binding silently
 *  becomes machine evidence.
 */
import type { AcceptanceStatus, ConfiguredCapability, CriterionVerificationBinding, MachineObservation } from "./protocol.js";
import type { EntrypointDrift, ObservationDelta } from "./evidence-provider.js";
import type { LoopPolicy } from "./policy.js";
import type { CommittedRoundView } from "./committed-round.js";
/** D6: the Operator may bind at most this many criteria. Code constant — a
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
    /** Non-fatal Operator notices (a bound command is not required). */
    warnings: string[];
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
/** Freeze the configuration hash of every bound command at loop start. A later
 *  policy edit changes the live hash, which the evaluator reports as
 *  `insufficient` instead of silently evaluating a different command. */
export declare function freezeBoundCommandHashes(bindings: ReadonlyArray<CriterionVerificationBinding>, policy?: LoopPolicy): Record<string, string>;
/** How a bound command no longer runs as it was frozen at loop start. */
export type BoundCommandDriftKind = "removed" | "disabled" | "reconfigured";
export interface BoundCommandDrift {
    commandId: string;
    kind: BoundCommandDriftKind;
}
/** The ONE advisory derivation of binding drift: every bound command the
 *  current policy removed, disabled, or reconfigured since its hash was frozen
 *  at loop start. `enabled` is not part of the configuration hash, so
 *  disabling is its own kind rather than invisible. The state file, compile
 *  warnings and `doctor` render this; it is never a gate — the evaluator
 *  labels the affected criteria from each round's own observations. Ordered
 *  by first appearance in the bindings. */
export declare function boundCommandDrift(bindings: ReadonlyArray<CriterionVerificationBinding> | undefined, frozenHashes: Readonly<Record<string, string>> | undefined, capability: Pick<ConfiguredCapability, "commands">): BoundCommandDrift[];
/** The one sentence every advisory surface renders for a drifted command. */
export declare function formatBoundCommandDrift(drift: BoundCommandDrift): string;
export interface CriterionAcceptance {
    /** The criterion's cr- id. */
    id: string;
    criterion: string;
    status: AcceptanceStatus;
    commands: string[];
    /** Deduped, ordered explanations. Empty for a verified criterion. */
    reasons: string[];
}
export interface AcceptanceEvaluation {
    criteria: CriterionAcceptance[];
    verifiedCount: number;
    insufficientCount: number;
    contradictedCount: number;
}
export interface AcceptanceInput {
    bindings: ReadonlyArray<CriterionVerificationBinding>;
    /** The start-time frozen hashes. A bound command without one cannot be
     *  shown to run the declared configuration, so it is `insufficient`. */
    boundCommandHashes?: Record<string, string>;
    afterEvidence: ReadonlyArray<MachineObservation>;
    deltas: ReadonlyArray<ObservationDelta>;
    /** Files whose content changed since the round-start trust baseline. */
    drifted?: ReadonlyArray<EntrypointDrift> | ReadonlySet<string>;
}
/** Evaluate every Operator binding against ONE round's after observations.
 *
 *  Deterministic labels, no gate:
 *  - `contradicted`: a bound command failed, or its entrypoint changed during
 *    the round;
 *  - `insufficient`: no observation, a reconfigured command (or one with no
 *    frozen hash), an indeterminate status, or an unobservable Git boundary;
 *  - `verified`: every bound command passed under an observable boundary
 *    (`not_applicable` Git still verifies; only `unknown` withholds it).
 *
 *  Every bound criterion is evaluated UNCONDITIONALLY — no Agent claim is
 *  required. */
export declare function evaluateAcceptance(input: AcceptanceInput): AcceptanceEvaluation;
/** The latest committed machine acceptance fact per criterion. The bindings
 *  are immutable, so the most recent posture that carries `acceptance` is the
 *  current fact; a round with no bindings has none. */
export declare function criterionMachineFacts(rounds: ReadonlyArray<CommittedRoundView>): Map<string, {
    status: AcceptanceStatus;
    round: number;
}>;
//# sourceMappingURL=acceptance.d.ts.map