/** Structured self-evaluation parsing and normalization — pure functions.
 * The MCP boundary validates required fields before these helpers run.
 */

import {
  isNextContext,
  makeExecutionReport,
  makeSelfEvaluation,
  type ExecutionClaim,
  type ExecutionReport,
  type LoopMemoryPatch,
  type RoundOutcome,
  type SelfEvaluation,
  type SubmissionDiagnostic,
  type SubmissionDiagnosticHandling,
} from "./protocol.js";
import {
  loopMemoryStructureIssues,
  normalizeLoopMemoryPatch,
} from "./loop-memory.js";
import { EvaluationContractError } from "./errors.js";
import {
  submittedFieldPaths,
  unknownExecutionReportEntryFields,
  unknownTopLevelFields,
} from "./submission-guidance.js";
import {
  DIAG_ALL_ENTRIES_DROPPED,
  DIAG_EMPTY_VALUE,
} from "./submission-diagnostics.js";
import { criterionRefMatches, isRecord } from "./token-utils.js";

// ── Diagnostics ───────────────────────────────────────────────────────────

/** A diagnostics sink. `buildSelfEvaluation` keeps working without one; the
 *  submission boundary always supplies one so dropped/normalized payload
 *  fields stay visible on the receipt. */
export interface DiagnosticSink {
  push(
    path: string,
    code: string,
    handling: SubmissionDiagnosticHandling,
    detail: string,
  ): void;
}

/** v3.9.2: reference spaces that only the submission boundary can observe.
 *  `null`/undefined = the space was not observable (fail open); an empty array
 *  = an observed empty space (every reference is unknown). */
export interface NormalizationFacts {
  knownCriterionRefs?: ReadonlyArray<{ id: string; text: string }> | null;
  /** v3.9.7: policy cap applied at the submission boundary; the compiler's
   *  defensive slice remains for library callers. */
  maxDiscoveredConstraints?: number;
}

const DIAGNOSTICS_LIMIT = 100;

class DiagnosticsCollector implements DiagnosticSink {
  private readonly entries: SubmissionDiagnostic[] = [];
  private omitted = 0;

  push(
    path: string,
    code: string,
    handling: SubmissionDiagnosticHandling,
    detail: string,
  ): void {
    if (this.entries.length >= DIAGNOSTICS_LIMIT) {
      this.omitted++;
      return;
    }
    this.entries.push({ path, code, handling, detail });
  }

  finish(): SubmissionDiagnostic[] {
    if (this.omitted > 0) {
      this.entries.push({
        path: "diagnostics",
        code: "diagnostics_truncated",
        handling: "truncated",
        detail: `${this.omitted} more diagnostic(s) omitted`,
      });
    }
    return this.entries;
  }
}

// ── Raw parsing helpers ───────────────────────────────────────────────────

function boundedString(
  value: unknown,
  maxChars: number,
  sink?: DiagnosticSink,
  path = "",
): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) {
    sink?.push(path, "invalid_value", "dropped",
      "expected a string; null was dropped");
    return undefined;
  }
  if (typeof value !== "string") {
    sink?.push(path, "invalid_value", "dropped",
      `expected a string; the value was dropped`);
    return undefined;
  }
  if (value.length > maxChars) {
    sink?.push(path, "truncated", "truncated",
      `longer than ${maxChars} chars; truncated to the limit`);
    return value.slice(0, maxChars);
  }
  return value;
}

function boundedStringArray(
  value: unknown,
  maxItems: number,
  maxChars: number,
  sink?: DiagnosticSink,
  path = "",
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    sink?.push(path, "not_array", "dropped",
      `expected an array of strings; the value was dropped`);
    return [];
  }
  const strings = value.filter((item): item is string => typeof item === "string");
  const invalid = value.length - strings.length;
  if (invalid > 0) {
    if (strings.length === 0) {
      sink?.push(path, DIAG_ALL_ENTRIES_DROPPED, "dropped",
        `all ${invalid} entr${invalid === 1 ? "y was" : "ies were"} invalid; the value was dropped`);
    } else {
      sink?.push(path, "invalid_entry", "dropped",
        `${invalid} non-string entr${invalid === 1 ? "y" : "ies"} dropped`);
    }
  }
  let truncated = 0;
  const bounded = strings.map((item) => {
    if (item.length > maxChars) {
      truncated++;
      return item.slice(0, maxChars);
    }
    return item;
  });
  if (truncated > 0) {
    sink?.push(path, "truncated", "truncated",
      `${truncated} entr${truncated === 1 ? "y was" : "ies were"} longer than ${maxChars} chars`);
  }
  if (bounded.length > maxItems) {
    sink?.push(path, "too_many", "truncated",
      `${bounded.length - maxItems} entr${bounded.length - maxItems === 1 ? "y" : "ies"} over the ${maxItems}-item cap were dropped`);
    return bounded.slice(0, maxItems);
  }
  return bounded;
}

/** Parse ExecutionReport from a raw JSON object. */
export function parseExecutionReport(
  raw: Record<string, unknown> | undefined | null,
  sink?: DiagnosticSink,
  knownCriterionRefs?: ReadonlyArray<{ id: string; text: string }> | null,
): ExecutionReport | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    sink?.push("execution_report", "invalid_entry", "dropped",
      "expected an object; the value was dropped");
    return undefined;
  }
  for (const key of unknownExecutionReportEntryFields(raw)) {
    const path = `execution_report.${key}`;
    sink?.push(path, "unknown_field", "dropped",
      "not a declared execution_report field; it was dropped");
  }
  return makeExecutionReport({
    files_changed: boundedStringArray(
      raw.files_changed, 200, 500, sink, "execution_report.files_changed"),
    claims: parseExecutionClaims(raw.claims, sink, knownCriterionRefs),
  });
}

const CLAIM_ID_RE = /^cr-[a-f0-9]{8}$/;

function isCriterionClaimId(id: string): boolean {
  return id.startsWith("cr-");
}

/** v4.0.6: the claimed `cr-` criterion ids with the given outcome. */
function claimedCriteria(
  report: ExecutionReport | undefined | null,
  outcome: ExecutionClaim["outcome"],
): string[] {
  return (report?.claims ?? [])
    .filter((claim) => claim.outcome === outcome && isCriterionClaimId(claim.id))
    .map((claim) => claim.id);
}

/** v4.0.6: The criterion ids the agent claims met this round. */
export function claimedMetCriteria(
  report: ExecutionReport | undefined | null,
): string[] {
  return claimedCriteria(report, "met");
}

/** v4.0.6: The criterion ids the agent declares still outstanding. */
export function claimedRemainingCriteria(
  report: ExecutionReport | undefined | null,
): string[] {
  return claimedCriteria(report, "remaining");
}

/** v4.1.1: LENIENT parse of the ONE claims channel. `cr-` claims are
 *  advisory: unknown/malformed entries (including a stale `rci-` id, which no
 *  longer names anything) are dropped with a diagnostic, never a rejection. */
function parseExecutionClaims(
  raw: unknown,
  sink?: DiagnosticSink,
  knownCriterionRefs?: ReadonlyArray<{ id: string; text: string }> | null,
): ExecutionClaim[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink?.push("execution_report.claims", "not_array", "dropped",
      "expected an array of { id, outcome } claims; the value was dropped");
    return [];
  }
  const claims: ExecutionClaim[] = [];
  let invalid = 0;
  let unknown = 0;
  for (let index = 0; index < raw.length; index++) {
    if (claims.length >= 100) break;
    const item = raw[index];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      invalid++;
      continue;
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" ||
        (entry.outcome !== "met" && entry.outcome !== "remaining")) {
      invalid++;
      continue;
    }
    const trimmed = entry.id.trim();
    if (trimmed !== entry.id) {
      sink?.push(`execution_report.claims[${index}].id`,
        "normalized", "normalized", "leading/trailing whitespace was trimmed");
    }
    if (trimmed.length > 64) {
      sink?.push(`execution_report.claims[${index}].id`,
        "truncated", "truncated", "longer than 64 chars; truncated to the limit");
    }
    const id = trimmed.slice(0, 64);
    if (!CLAIM_ID_RE.test(id)) {
      invalid++;
      continue;
    }
    if (isCriterionClaimId(id) && knownCriterionRefs !== undefined &&
        knownCriterionRefs !== null &&
        !knownCriterionRefs.some((criterion) => criterionRefMatches(id, criterion))) {
      unknown++;
      continue;
    }
    claims.push({ id, outcome: entry.outcome });
  }
  if (invalid > 0 || unknown > 0) {
    if (claims.length === 0) {
      const parts: string[] = [];
      if (invalid > 0) parts.push(`${invalid} malformed`);
      if (unknown > 0) parts.push(`${unknown} unknown criterion`);
      sink?.push("execution_report.claims", DIAG_ALL_ENTRIES_DROPPED, "dropped",
        `all ${invalid + unknown} claims were dropped (${parts.join(", ")}; ` +
        "malformed/unreferenced claims never reject a round)");
    } else {
      if (invalid > 0) {
        sink?.push("execution_report.claims", "invalid_entry", "dropped",
          `${invalid} malformed claim${invalid === 1 ? "" : "s"} dropped`);
      }
      if (unknown > 0) {
        sink?.push("execution_report.claims", "unknown_id", "dropped",
          `${unknown} cr- claim${unknown === 1 ? "" : "s"} cited a criterion the ` +
          "prompt did not render; dropped (advisory)");
      }
    }
  }
  if (raw.length > 100) {
    sink?.push("execution_report.claims", "too_many", "truncated",
      "only the first 100 claims are kept");
  }
  return claims;
}

/** Parse WorkerResult[] from a raw JSON array.
 *  v3.7.1: `outcome` is the single fact. An entry without a valid outcome
 *  is dropped (not derived, not defaulted) — the array stays informational:
 *  absent/empty arrays are accepted unchanged, so a round without any
 *  delegation can never be rejected over worker fields. */
export function parseWorkerResults(
  raw: unknown,
  sink?: DiagnosticSink,
): import("./protocol.js").WorkerResult[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink?.push("worker_results", "not_array", "dropped",
      "expected an array of worker reports; the value was dropped");
    return [];
  }
  const valid = raw.filter((v: unknown) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
    const w = v as Record<string, unknown>;
    return typeof w.agentId === "string" &&
      typeof w.subTask === "string" &&
      typeof w.resultSummary === "string" &&
      (w.outcome === "success" || w.outcome === "partial" || w.outcome === "failed");
  });
  const invalid = raw.length - valid.length;
  if (invalid > 0) {
    sink?.push("worker_results",
      valid.length === 0 ? DIAG_ALL_ENTRIES_DROPPED : "invalid_entry", "dropped",
      valid.length === 0
        ? `all ${invalid} reports were malformed; the value was dropped`
        : `${invalid} report${invalid === 1 ? "" : "s"} missing a string agentId/subTask/resultSummary or a valid outcome dropped`);
  }
  if (valid.length > 20) {
    sink?.push("worker_results", "too_many", "truncated",
      "only the first 20 worker reports are kept");
  }
  return valid.slice(0, 20).map((v: unknown, index: number) => {
    const w = v as Record<string, unknown>;
    for (const key of Object.keys(w)) {
      if (!["agentId", "subTask", "resultSummary", "outcome"].includes(key)) {
        sink?.push(`worker_results[${index}].${key}`, "unknown_field", "dropped",
          "not a declared worker-result field; it was dropped");
      }
    }
    for (const [key, cap] of [
      ["agentId", 200], ["subTask", 500], ["resultSummary", 1000],
    ] as const) {
      const value = w[key];
      if (typeof value === "string" && value.length > cap) {
        sink?.push(`worker_results[${index}].${key}`, "truncated", "truncated",
          `longer than ${cap} chars; truncated to the limit`);
      }
    }
    return {
      agentId: ((w.agentId as string).slice(0, 200)),
      subTask: ((w.subTask as string).slice(0, 500)),
      resultSummary: ((w.resultSummary as string).slice(0, 1000)),
      outcome: w.outcome as "success" | "partial" | "failed",
    };
  });
}

// v3.9.7: the outcome predicates live in round-outcome.ts so contract
// closure, the walker, the verification gate and the coordinator share one
// definition. Re-exported for the existing public surface.
export {
  effectiveOutcome,
  effectiveSuccess,
  declaresBlocked,
} from "./round-outcome.js";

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
  invalid: Array<{ field: string; expected: string }>;
}

export const OBJECTIVE_REFINEMENT_MAX = 1000;
export const BLOCKER_MAX = 500;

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
export function evaluationContractIssues(
  raw: unknown,
): EvaluationContractIssue[] {
  const issues: EvaluationContractIssue[] = [];
  const push = (path: string, code: string, detail: string): void => {
    issues.push({ path, code, detail });
  };
  if (!isRecord(raw)) {
    push("evaluation", "invalid_value", "expected an evaluation object");
    return issues;
  }
  if (!("outcome" in raw)) {
    push("outcome", "required", "core field is required");
  } else if (raw.outcome !== "success" && raw.outcome !== "partial" &&
      raw.outcome !== "failed" && raw.outcome !== "blocked") {
    push("outcome", "invalid_value", "success | partial | failed | blocked");
  }
  const outcome = raw.outcome;
  if (!("should_continue" in raw)) {
    push("should_continue", "required", "core field is required");
  } else if (typeof raw.should_continue !== "boolean") {
    push("should_continue", "invalid_value", "boolean");
  }
  if (!("memory_patch" in raw) || raw.memory_patch === undefined) {
    push("memory_patch", "required",
      "memory_patch is required; {} means checked and nothing durable changed");
  } else {
    for (const issue of loopMemoryStructureIssues(raw.memory_patch)) {
      push(issue.path, issue.code, issue.detail);
    }
  }
  if (raw.should_continue === true) {
    if (!("next_context" in raw) || raw.next_context === undefined) {
      push("next_context", "required",
        "next_context is required when should_continue=true");
    } else if (!isNextContext(raw.next_context)) {
      push("next_context", "invalid_value",
        "same_invocation | fresh_invocation");
    }
  } else if (raw.should_continue === false &&
      "next_context" in raw && raw.next_context !== undefined) {
    push("next_context", "invalid_value",
      "next_context must be omitted when should_continue=false");
  }
  // v4.0.6: strict outcome/blocker combinations. A non-blocked blocker is NOT
  // rejected — it is dropped with a diagnostic by the parser.
  if (outcome === "success" && raw.should_continue === true) {
    push("outcome", "invalid_value",
      "outcome=success requires should_continue=false");
  }
  if (outcome === "blocked") {
    if (raw.should_continue === true) {
      push("outcome", "invalid_value",
        "outcome=blocked requires should_continue=false");
    }
    if (typeof raw.blocker !== "string" || raw.blocker.trim().length === 0) {
      push("blocker", "invalid_value",
        "a non-empty blocker string is required when outcome=blocked");
    } else if (raw.blocker.length > BLOCKER_MAX) {
      push("blocker", "invalid_value",
        `a string of at most ${BLOCKER_MAX} chars when outcome=blocked`);
    }
  }
  if (raw.objective_refinement !== undefined) {
    const refinement = raw.objective_refinement;
    if (typeof refinement !== "string" || refinement.trim().length === 0) {
      push("objective_refinement", "invalid_value", "a non-empty string");
    } else if (refinement.length > OBJECTIVE_REFINEMENT_MAX) {
      push("objective_refinement", "invalid_value",
        `a string of at most ${OBJECTIVE_REFINEMENT_MAX} chars`);
    }
  }
  return issues;
}

/** The submission boundary's `{missing, invalid}` projection of the ONE
 *  contract validator. */
export function validateCoreSelfEvaluation(
  raw: Record<string, unknown>,
): EvaluationValidation {
  const missing: string[] = [];
  const invalid: Array<{ field: string; expected: string }> = [];
  for (const issue of evaluationContractIssues(raw)) {
    if (issue.code === "required") {
      missing.push(issue.path);
    } else {
      invalid.push({ field: issue.path, expected: issue.detail });
    }
  }
  return { missing, invalid };
}


export function parseLoopMemoryPatch(
  raw: unknown,
  sink?: DiagnosticSink,
): LoopMemoryPatch | undefined {
  if (raw === undefined) return undefined;
  const issues = loopMemoryStructureIssues(raw);
  if (issues.length > 0) {
    sink?.push("memory_patch", issues[0]!.code, "dropped",
      "invalid memory_patch: " + issues
        .map((issue) => `${issue.path} ${issue.detail}`)
        .join("; "));
    return undefined;
  }
  return normalizeLoopMemoryPatch(raw) ?? undefined;
}

/** Build a SelfEvaluation from a parsed JSON object.
 *  Lenient parsing: missing optional fields get sensible defaults. When a
 *  diagnostic sink is supplied, every drop/truncation/normalization is
 *  reported; without one the values are normalized as before.
 *
 *  The REQUIRED contract fields are different: a payload that violates
 *  `evaluationContractIssues` throws `EvaluationContractError` instead of
 *  being defaulted. The MCP boundary converts the same issues into a
 *  retryable `evaluation_invalid` envelope before this function runs. */
export function buildSelfEvaluation(
  raw: Record<string, unknown>,
  sink?: DiagnosticSink,
  facts?: NormalizationFacts,
): SelfEvaluation {
  const contractIssues = evaluationContractIssues(raw);
  if (contractIssues.length > 0) {
    throw new EvaluationContractError(contractIssues);
  }
  const executionReport = parseExecutionReport(
    raw.execution_report as Record<string, unknown> | undefined,
    sink,
    facts?.knownCriterionRefs,
  );

  const retractedConstraints = boundedStringArray(
    raw.retracted_constraints, 50, 500, sink, "retracted_constraints");
  const workerResults = parseWorkerResults(raw.worker_results, sink);

  if (raw.output_summary !== undefined && typeof raw.output_summary !== "string") {
    sink?.push("output_summary", "invalid_value", "dropped",
      "expected a string; the value was dropped");
  }
  if (raw.objective_refinement !== undefined) {
    if (typeof raw.objective_refinement !== "string") {
      sink?.push("objective_refinement", "invalid_value", "dropped",
        "expected a string; the value was dropped (core validation rejects it)");
    } else if (raw.objective_refinement.trim().length === 0) {
      sink?.push("objective_refinement", DIAG_EMPTY_VALUE, "dropped",
        "empty objective_refinement was dropped (core validation rejects it)");
    } else if (raw.objective_refinement.length > OBJECTIVE_REFINEMENT_MAX) {
      sink?.push("objective_refinement", "truncated", "truncated",
        `longer than ${OBJECTIVE_REFINEMENT_MAX} chars; truncated to the limit (core validation rejects it)`);
    }
  }
  if (raw.blocker !== undefined) {
    if (raw.outcome !== "blocked") {
      sink?.push("blocker", "not_applicable", "dropped",
        `blocker is meaningful only when outcome=blocked (outcome=${
          typeof raw.outcome === "string" ? raw.outcome : "missing"}); the value was dropped`);
    } else if (typeof raw.blocker !== "string") {
      sink?.push("blocker", "invalid_value", "dropped",
        "expected a string; the value was dropped (core validation rejects it)");
    } else if (raw.blocker.trim().length === 0) {
      sink?.push("blocker", DIAG_EMPTY_VALUE, "dropped",
        "empty blocker was dropped (core validation rejects it)");
    } else if (raw.blocker.length > BLOCKER_MAX) {
      sink?.push("blocker", "truncated", "truncated",
        `longer than ${BLOCKER_MAX} chars; truncated to the limit (core validation rejects it)`);
    }
  }
  const noChangeReason = boundedString(
    raw.no_change_reason, 200, sink, "no_change_reason");
  if (raw.no_change_reason === "") {
    sink?.push("no_change_reason", DIAG_EMPTY_VALUE, "dropped",
      "empty reason was dropped");
  }
  const nextContext: SelfEvaluation["next_context"] =
    isNextContext(raw.next_context) ? raw.next_context : undefined;
  const memoryPatch = parseLoopMemoryPatch(raw.memory_patch, sink);
  if (!memoryPatch) {
    // The contract check above guarantees this is unreachable; fail loudly
    // rather than fabricating a no-op.
    throw new EvaluationContractError([{
      path: "memory_patch",
      code: "invalid_value",
      detail: "a valid memory_patch is required",
    }]);
  }

  return makeSelfEvaluation({
    outcome: raw.outcome as RoundOutcome,
    output_summary: typeof raw.output_summary === "string"
      ? raw.output_summary
      : undefined,
    should_continue: raw.should_continue as boolean,
    discovered_constraints: boundedStringArray(
      raw.discovered_constraints,
      facts?.maxDiscoveredConstraints ?? 50,
      500,
      sink,
      "discovered_constraints"),
    execution_report: executionReport,
    retracted_constraints: retractedConstraints,
    worker_results: workerResults,
    objective_refinement:
      typeof raw.objective_refinement === "string" &&
      raw.objective_refinement.trim().length > 0
        ? raw.objective_refinement.trim().slice(0, OBJECTIVE_REFINEMENT_MAX)
        : undefined,
    blocker:
      raw.outcome === "blocked" &&
      typeof raw.blocker === "string" && raw.blocker.trim().length > 0
        ? raw.blocker.slice(0, BLOCKER_MAX)
        : undefined,
    gate_ids: boundedStringArray(raw.gate_ids, 20, 64, sink, "gate_ids"),
    no_change_reason: noChangeReason || undefined,
    memory_patch: memoryPatch,
    next_context: nextContext,
  });
}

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
export function normalizeSelfEvaluation(
  raw: Record<string, unknown>,
  facts?: NormalizationFacts,
): NormalizationResult {
  const collector = new DiagnosticsCollector();
  for (const key of unknownTopLevelFields(raw)) {
    collector.push(
      key,
      "unknown_field",
      "dropped",
      "not a declared evaluation field; it was dropped",
    );
  }
  const evaluation = buildSelfEvaluation(raw, collector, facts);
  return {
    evaluation,
    diagnostics: collector.finish(),
    submittedFields: submittedFieldPaths(raw),
  };
}
// Free-text inference is intentionally absent. Invalid core fields are
// rejected before round advancement and may be resubmitted with the same
// roundId without changing session, gate, metric, or vault state.
