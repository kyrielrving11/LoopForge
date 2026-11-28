/** Structured self-evaluation parsing and normalization — pure functions.
 * The MCP boundary validates required fields before these helpers run.
 */
import { type ExecutionReport, type LoopMemoryPatch, type SelfEvaluation, type SubmissionDiagnostic, type SubmissionDiagnosticHandling } from "./protocol.js";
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
/** Parse ExecutionReport from a raw JSON object. */
export declare function parseExecutionReport(raw: Record<string, unknown> | undefined | null, sink?: DiagnosticSink, knownCriterionRefs?: ReadonlyArray<{
    id: string;
    text: string;
}> | null): ExecutionReport | undefined;
/** v4.0.6: The criterion ids the agent claims met this round. */
export declare function claimedMetCriteria(report: ExecutionReport | undefined | null): string[];
/** v4.0.6: The criterion ids the agent declares still outstanding. */
export declare function claimedRemainingCriteria(report: ExecutionReport | undefined | null): string[];
/** Parse WorkerResult[] from a raw JSON array.
 *  v3.7.1: `outcome` is the single fact. An entry without a valid outcome
 *  is dropped (not derived, not defaulted) — the array stays informational:
 *  absent/empty arrays are accepted unchanged, so a round without any
 *  delegation can never be rejected over worker fields. */
export declare function parseWorkerResults(raw: unknown, sink?: DiagnosticSink): import("./protocol.js").WorkerResult[];
export { effectiveOutcome, effectiveSuccess, declaresBlocked, } from "./round-outcome.js";
/** v4.1.2: one no-baseline evaluation-contract defect. `code: "required"`
 *  means the field is absent; every other code is a value/shape defect. */
export interface EvaluationContractIssue {
    path: string;
    code: string;
    detail: string;
}
/** Required evaluation fields are the only format boundary. Optional fields
 * are deliberately normalized by buildSelfEvaluation instead of rejecting a
 * round for a non-authoritative reporting detail. */
export interface EvaluationValidation {
    missing: string[];
    invalid: Array<{
        field: string;
        expected: string;
    }>;
}
export declare const OBJECTIVE_REFINEMENT_MAX = 1000;
export declare const BLOCKER_MAX = 500;
/** THE one no-baseline evaluation contract. It answers only what can be
 *  decided from the payload itself: the decision fields, the REQUIRED Loop
 *  Memory patch (shape + static limits; a zero-operation patch is legal), the
 *  conditional `next_context`, and the outcome/blocker/refinement
 *  combinations. Base-dependent memory rules (remove existence, produced
 *  entry/char ceilings) stay in `validateLoopMemoryPatch`.
 *
 *  The conditional `next_context` rule runs only when `should_continue` is a
 *  boolean: when that root field is missing or malformed, reporting a second
 *  consequence of the same cause would obscure the fix. */
export declare function evaluationContractIssues(raw: unknown): EvaluationContractIssue[];
/** The submission boundary's `{missing, invalid}` projection of the ONE
 *  contract validator. */
export declare function validateCoreSelfEvaluation(raw: Record<string, unknown>): EvaluationValidation;
export declare function parseLoopMemoryPatch(raw: unknown, sink?: DiagnosticSink): LoopMemoryPatch | undefined;
/** Build a SelfEvaluation from a parsed JSON object.
 *  Lenient parsing: missing optional fields get sensible defaults. When a
 *  diagnostic sink is supplied, every drop/truncation/normalization is
 *  reported; without one the values are normalized as before.
 *
 *  The REQUIRED contract fields are different: a payload that violates
 *  `evaluationContractIssues` throws `EvaluationContractError` instead of
 *  being defaulted. The MCP boundary converts the same issues into a
 *  retryable `evaluation_invalid` envelope before this function runs. */
export declare function buildSelfEvaluation(raw: Record<string, unknown>, sink?: DiagnosticSink, facts?: NormalizationFacts): SelfEvaluation;
/** v3.9.1: normalization result used by the submission boundary. */
export interface NormalizationResult {
    evaluation: SelfEvaluation;
    diagnostics: SubmissionDiagnostic[];
    submittedFields: string[];
}
/** Normalize a raw submission and report every lossy decision. Unknown fields
 *  (including every deleted field) are diagnosed with the generic
 *  `unknown_field` diagnostic and dropped; they are never silently accepted
 *  and there is no migration mechanism. */
export declare function normalizeSelfEvaluation(raw: Record<string, unknown>, facts?: NormalizationFacts): NormalizationResult;
//# sourceMappingURL=self-eval.d.ts.map