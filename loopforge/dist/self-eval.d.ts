/** Structured self-evaluation parsing and normalization — pure functions.
 * The MCP boundary validates required fields before these helpers run.
 */
import { type ContractSupersede, type ExecutionReport, type LoopMemoryPatch, type RoundContractProposal, type SelfEvaluation, type SubGoalUpdate, type SubmissionDiagnostic, type SubmissionDiagnosticHandling } from "./protocol.js";
/** A diagnostics sink. `buildSelfEvaluation` keeps working without one; the
 *  submission boundary always supplies one so dropped/normalized payload
 *  fields stay visible on the receipt. */
export interface DiagnosticSink {
    push(path: string, code: string, handling: SubmissionDiagnosticHandling, detail: string): void;
}
/** v3.9.2: reference spaces that only the submission boundary can observe.
 *  `null`/undefined = the space was not observable (fail open); an empty array
 *  = an observed empty space (every reference is unknown). */
export interface NormalizationFacts {
    knownCriterionRefs?: ReadonlyArray<{
        id: string;
        text: string;
    }> | null;
    /** v3.9.7: policy cap applied at the submission boundary; the compiler's
     *  defensive slice remains for library callers. */
    maxDiscoveredConstraints?: number;
}
/** v3.8.1: the emerged-subtask intake bound — ONE constant, because the
 *  sub-goal ids are derived by ORDINAL over this list. The strict submission
 *  boundary builds the reference space the agent may transition from, and the
 *  lenient normalizer builds the committed list every prompt compiles from;
 *  bounding them differently let the boundary accept a transition to a
 *  sub-goal the prompt could never carry, and the migration was then dropped
 *  by the compile path without a word. */
export declare const EMERGED_LIMITS: {
    readonly items: 50;
    readonly chars: 500;
};
/** THE emerged-list normalization. Both the boundary and the committed
 *  evaluation call this, so the two sets cannot disagree. */
export declare function boundedEmergedSubtasks(value: unknown, sink?: DiagnosticSink): string[];
/** Parse ExecutionReport from a raw JSON object. */
export declare function parseExecutionReport(raw: Record<string, unknown> | undefined | null, sink?: DiagnosticSink, knownCriterionRefs?: ReadonlyArray<{
    id: string;
    text: string;
}> | null): ExecutionReport | undefined;
/** v4.0.6: The criterion ids the agent claims met this round. */
export declare function claimedMetCriteria(report: ExecutionReport | undefined | null): string[];
/** v4.0.6: The criterion ids the agent declares still outstanding. */
export declare function claimedRemainingCriteria(report: ExecutionReport | undefined | null): string[];
/** Parse SubGoalUpdate[] from a raw JSON array.
 *  v3.7.1: lenient per-entry filtering (id/status shape) with fixed caps
 *  (20 entries, id ≤ 64, note ≤ 300). Referential validity — unknown IDs
 *  and illegal migrations — is NOT checked here: that needs the committed
 *  sub-goal set and runs as a pre-advance validation (evaluation_invalid). */
export declare function parseSubGoalUpdates(raw: unknown, sink?: DiagnosticSink): SubGoalUpdate[];
/** Parse WorkerResult[] from a raw JSON array.
 *  v3.7.1: `outcome` is the single fact. An entry without a valid outcome
 *  is dropped (not derived, not defaulted) — the array stays informational:
 *  absent/empty arrays are accepted unchanged, so a round without any
 *  delegation can never be rejected over worker fields. */
export declare function parseWorkerResults(raw: unknown, sink?: DiagnosticSink): import("./protocol.js").WorkerResult[];
export { effectiveOutcome, effectiveSuccess, declaresBlocked, } from "./round-outcome.js";
/** Required evaluation fields are the only format boundary. Optional fields
 * are deliberately normalized by buildSelfEvaluation instead of rejecting a
 * round for a non-authoritative reporting detail.
 *
 * v3.7.1: subgoal_updates is one documented exception — it is a strict
 * STRUCTURAL boundary (machine-processable state transitions). Its shape
 * and referential errors ride here as `subgoal_errors` and return
 * evaluation_invalid with the same guarantees: no state change, no gates,
 * no rejection counters, same-roundId retry. */
export interface EvaluationValidation {
    missing: string[];
    invalid: Array<{
        field: string;
        expected: string;
    }>;
    subgoal_errors?: Array<{
        field: string;
        reason: string;
        detail: string;
    }>;
}
export declare const OBJECTIVE_REFINEMENT_MAX = 1000;
export declare const BLOCKER_MAX = 500;
export declare function validateCoreSelfEvaluation(raw: Record<string, unknown>): EvaluationValidation;
/** v3.7.1: Strict structural checks for the sub-goal protocol fields
 *  (subgoal_updates / emerged_subtasks). Runs in the same pre-advance
 *  evaluation_invalid boundary as the four core fields: an error here is a
 *  payload defect, never a work-quality rejection — no session state, no
 *  gates, no rejection counters, retry with the same submissionHandle.
 *
 *  Shape-only (no vault): entry shape, id pattern, status enum, caps, and
 *  the sg-XXXXXXXX creation prohibition on emerged_subtasks. Referential
 *  validity (unknown IDs / terminal references / illegal migrations) needs
 *  the committed sub-goal set and is checked against the compiled
 *  sub_goals right before advance (validateSubGoalUpdates in
 *  loop-compiler.ts). */
export declare function validateSubGoalUpdatesShape(raw: Record<string, unknown>): Array<{
    field: string;
    reason: string;
    detail: string;
}>;
export interface ContractValidationError {
    field: string;
    reason: string;
    detail: string;
}
export declare const CONTRACT_SUPERSEDE_REASON_MAX = 500;
/** v4.0.6: LENIENT parser for the `supersedes` modifier inside a committed
 *  Round Contract proposal. Historical/externally written data produces a
 *  diagnostic and is dropped; it never closes a contract and never throws.
 *  The strict submission boundary is the only commit check. */
export declare function parseContractSupersede(raw: unknown, sink?: DiagnosticSink, path?: string): ContractSupersede | undefined;
/** v3.8: Everything the strict contract boundary needs to judge a declaration
 *  against the SAME derived state the agent saw in its prompt. Injected rather
 *  than imported so the validator stays a pure, unit-testable function. */
export interface ContractValidationContext {
    /** rci- ids of the ACTIVE contract; null when it cannot be observed (fail
     *  open — shape checks stay strict either way). */
    activeItemIds: ReadonlySet<string> | null;
    /** v4.0.6: the ACTIVE contract id, or null. Null while `observed` is true
     *  means there is genuinely no active contract. When `observed` is false the
     *  target-dependent checks fail open. */
    activeContractId?: string | null;
    /** v4.0.6: normalized content identity of every ACTIVE item, for the
     *  "successor acceptance content actually changed" check. */
    activeItemIdentities?: ReadonlySet<string> | null;
    /** v4.0.6: whether the active contract facts were observable. */
    observed?: boolean;
    /** v3.9.4: cr- ids of the ACTIVE criterion set rendered by the prompt. Null
     *  when the compile response cannot be observed (fail open). */
    knownCriterionIds: ReadonlySet<string> | null;
    /** Configured AND enabled AND after-capable evidence command. */
    isConfiguredCommand: (name: string) => boolean;
}
/** v3.8: Strict STRUCTURAL boundary for the Round Contract declaration and
 *  the contract item claims — the same pre-advance contract as
 *  subgoal_updates: an error here is a payload defect, never a work-quality
 *  rejection (no session state, no gates, no rejection counters, retry with
 *  the same submissionHandle as `contract_invalid`).
 *
 *  Declaration strictness: items must exist and stay within CONTRACT_LIMITS;
 *  every item must bind at least one configured, enabled, after-capable
 *  command; criterion and sub-goal references must be well-formed, and
 *  sub-goal references must name a sub-goal that actually exists. `scope` is
 *  deliberately NOT part of this boundary (v3.9.9): it is optional,
 *  report-only intent and is normalized leniently. The limits are enforced HERE rather than
 *  by silently truncating in the lenient parser — a declaration is a
 *  boundary, not a suggestion.
 *
 *  Claim strictness: item ids must be well formed, unique, and — when the
 *  active contract is known — reference an item of the ACTIVE contract. */
export declare function validateContractShape(raw: Record<string, unknown>, context: ContractValidationContext): ContractValidationError[];
/** Parse a Loop Memory patch from raw JSON input. The strict submission
 *  boundary validates it against the current entry set BEFORE this runs; this
 *  lenient parse preserves a structurally valid patch (texts trimmed) and
 *  diagnoses/drops a malformed one so a rejected field never reaches the
 *  commit. */
export declare function parseLoopMemoryPatch(raw: unknown, sink?: DiagnosticSink): LoopMemoryPatch | undefined;
/** Build a SelfEvaluation from a parsed JSON object.
 *  Lenient parsing: missing optional fields get sensible defaults. When a
 *  diagnostic sink is supplied, every drop/truncation/normalization is
 *  reported; without one (the engine's historical payload parse) the values
 *  are normalized as before. */
export declare function buildSelfEvaluation(raw: Record<string, unknown>, sink?: DiagnosticSink, facts?: NormalizationFacts): SelfEvaluation;
/** v3.9.1: normalization result used by the submission boundary. */
export interface NormalizationResult {
    evaluation: SelfEvaluation;
    diagnostics: SubmissionDiagnostic[];
    submittedFields: string[];
}
/** Normalize a raw submission and report every lossy decision. Unknown and
 *  retired fields are diagnosed and dropped; they are never silently accepted. */
export declare function normalizeSelfEvaluation(raw: Record<string, unknown>, facts?: NormalizationFacts): NormalizationResult;
/** v3.8: The ONE set of contract-declaration limits. `validateContractShape`
 *  (the strict boundary) rejects a declaration over these; `parseRoundContract`
 *  (the lenient path, reached only after the strict boundary passed) truncates
 *  to the same numbers. One source, so the two can never drift. */
export declare const CONTRACT_LIMITS: {
    readonly workItem: 200;
    readonly itemDescription: 200;
    readonly items: 20;
    readonly scope: 50;
    readonly criterionRefs: 20;
    readonly verifyWith: 20;
};
/** Parse a Round Contract PROPOSAL from raw JSON input. Lenient on shapes
 *  the strict declaration boundary already rejected: strings are trimmed and
 *  capped, non-string array entries are dropped. Item ORDER and COUNT are
 *  preserved — the derived rci- ids depend on them. Returns undefined only
 *  when the raw value is absent or not an object. */
export declare function parseRoundContract(raw: unknown, sink?: DiagnosticSink): RoundContractProposal | undefined;
//# sourceMappingURL=self-eval.d.ts.map