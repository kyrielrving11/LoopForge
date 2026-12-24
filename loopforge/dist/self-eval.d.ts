/** Structured self-evaluation parsing and normalization — pure functions.
 * The MCP boundary validates required fields before these helpers run.
 */
import { type LoopMemoryPatch, type SelfEvaluation, type SubmissionDiagnostic, type SubmissionDiagnosticHandling } from "./protocol.js";
/** A diagnostics sink. `buildSelfEvaluation` keeps working without one; the
 *  submission boundary always supplies one so dropped/normalized payload
 *  fields stay visible on the receipt. */
export interface DiagnosticSink {
    push(path: string, code: string, handling: SubmissionDiagnosticHandling, detail: string): void;
}
/** Parse WorkerResult[] from a raw JSON array.
 *  v3.7.1: `outcome` is the single fact. An entry without a valid outcome
 *  is dropped (not derived, not defaulted) — the array stays informational:
 *  absent/empty arrays are accepted unchanged, so a round without any
 *  delegation can never be rejected over worker fields. */
export declare function parseWorkerResults(raw: unknown, sink?: DiagnosticSink): import("./protocol.js").WorkerResult[];
/** v4.1.2: one no-baseline evaluation-contract defect. `code: "required"`
 *  means the field is absent; every other code is a value/shape defect. */
export interface EvaluationContractIssue {
    path: string;
    code: string;
    detail: string;
}
export declare const BLOCKER_MAX = 500;
export declare function evaluationContractIssues(raw: unknown): EvaluationContractIssue[];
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
export declare function buildSelfEvaluation(raw: Record<string, unknown>, sink?: DiagnosticSink): SelfEvaluation;
/** Stored documents must already be canonical. Never repair persisted input on read. */
export declare function isStoredEvaluation(raw: unknown): raw is SelfEvaluation;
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
export declare function normalizeSelfEvaluation(raw: Record<string, unknown>): NormalizationResult;
//# sourceMappingURL=self-eval.d.ts.map