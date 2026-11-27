/** Structured self-evaluation parsing and normalization — pure functions.
 * The MCP boundary validates required fields before these helpers run.
 */

import {
  makeExecutionReport,
  makeSelfEvaluation,
  type ExecutionClaim,
  type ExecutionReport,
  type LoopMemoryPatch,
  type SelfEvaluation,
  type SubGoalUpdate,
  type SubmissionDiagnostic,
  type SubmissionDiagnosticHandling,
} from "./protocol.js";
import {
  loopMemoryStructureIssues,
  normalizeLoopMemoryPatch,
} from "./loop-memory.js";
import {
  retiredFieldDetail,
  submittedFieldPaths,
  unknownExecutionReportEntryFields,
  unknownTopLevelFields,
} from "./submission-guidance.js";
import {
  DIAG_ALL_ENTRIES_DROPPED,
  DIAG_EMPTY_VALUE,
} from "./submission-diagnostics.js";
import {
  criterionRefMatches,
  isCriterionId,
} from "./token-utils.js";
import { isOpenQuestionId } from "./open-question.js";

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

/** v3.8.1: the emerged-subtask intake bound — ONE constant, because the
 *  sub-goal ids are derived by ORDINAL over this list. The strict submission
 *  boundary builds the reference space the agent may transition from, and the
 *  lenient normalizer builds the committed list every prompt compiles from;
 *  bounding them differently let the boundary accept a transition to a
 *  sub-goal the prompt could never carry, and the migration was then dropped
 *  by the compile path without a word. */
export const EMERGED_LIMITS = { items: 50, chars: 500 } as const;

/** THE emerged-list normalization. Both the boundary and the committed
 *  evaluation call this, so the two sets cannot disagree. */
export function boundedEmergedSubtasks(
  value: unknown,
  sink?: DiagnosticSink,
): string[] {
  return boundedStringArray(
    value, EMERGED_LIMITS.items, EMERGED_LIMITS.chars, sink, "emerged_subtasks");
}

/** v2.12: Parse retroactive claims — {round ≥ 1, claim non-empty}, capped at
 *  20 entries. Invalid entries are silently dropped (lenient parsing). */
function parseRetroactiveClaims(
  raw: unknown,
  sink?: DiagnosticSink,
): { round: number; claim: string }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink?.push("retroactiveClaims", "not_array", "dropped",
      "expected an array of { round, claim }; the value was dropped");
    return [];
  }
  const claims: { round: number; claim: string }[] = [];
  let invalid = 0;
  for (const item of raw) {
    if (claims.length >= 20) break;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      invalid++;
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.round !== "number" || !Number.isInteger(record.round) ||
        record.round < 1 || typeof record.claim !== "string" ||
        record.claim.trim().length === 0) {
      invalid++;
      continue;
    }
    const claim = record.claim.length > 500 ? record.claim.slice(0, 500) : record.claim;
    if (claim !== record.claim) {
      sink?.push("retroactiveClaims", "truncated", "truncated",
        "a claim was longer than 500 chars and was truncated");
    }
    claims.push({ round: record.round, claim });
  }
  if (invalid > 0) {
    sink?.push("retroactiveClaims",
      claims.length === 0 ? DIAG_ALL_ENTRIES_DROPPED : "invalid_entry", "dropped",
      claims.length === 0
        ? `all ${invalid} entries were malformed; the value was dropped`
        : `${invalid} malformed entr${invalid === 1 ? "y" : "ies"} dropped`);
  }
  if (raw.length > 20) {
    sink?.push("retroactiveClaims", "too_many", "truncated",
      `only the first 20 of ${raw.length} entries are kept`);
  }
  return claims;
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
      retiredFieldDetail(path) ?? "not a declared execution_report field; it was dropped");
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

/** Parse SubGoalUpdate[] from a raw JSON array.
 *  v3.7.1: lenient per-entry filtering (id/status shape) with fixed caps
 *  (20 entries, id ≤ 64, note ≤ 300). Referential validity — unknown IDs
 *  and illegal migrations — is NOT checked here: that needs the committed
 *  sub-goal set and runs as a pre-advance validation (evaluation_invalid). */
export function parseSubGoalUpdates(
  raw: unknown,
  sink?: DiagnosticSink,
): SubGoalUpdate[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink?.push("subgoal_updates", "not_array", "dropped",
      "expected an array of { id, status }; the value was dropped");
    return [];
  }
  const valid = raw.filter((v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null &&
    typeof (v as Record<string, unknown>).id === "string" &&
    ((v as Record<string, unknown>).status === "in_progress" ||
      (v as Record<string, unknown>).status === "done" ||
      (v as Record<string, unknown>).status === "blocked" ||
      (v as Record<string, unknown>).status === "canceled"));
  const invalid = raw.length - valid.length;
  if (invalid > 0) {
    sink?.push("subgoal_updates",
      valid.length === 0 ? DIAG_ALL_ENTRIES_DROPPED : "invalid_entry", "dropped",
      valid.length === 0
        ? `all ${invalid} transitions were malformed; the value was dropped`
        : `${invalid} malformed transition${invalid === 1 ? "" : "s"} dropped`);
  }
  if (valid.length > 20) {
    sink?.push("subgoal_updates", "too_many", "truncated",
      "only the first 20 transitions are kept");
  }
  return valid.slice(0, 20).map((u: Record<string, unknown>, index: number): SubGoalUpdate => {
    const rawId = u.id as string;
    const trimmedId = rawId.trim();
    if (trimmedId !== rawId) {
      sink?.push(`subgoal_updates[${index}].id`, "normalized", "normalized",
        "leading/trailing whitespace was trimmed");
    }
    if (trimmedId.length > 64) {
      sink?.push(`subgoal_updates[${index}].id`, "truncated", "truncated",
        "longer than 64 chars; truncated to the limit");
    }
    const update: SubGoalUpdate = {
      id: trimmedId.slice(0, 64),
      status: u.status as SubGoalUpdate["status"],
    };
    if (u.note !== undefined) {
      if (typeof u.note !== "string") {
        sink?.push(`subgoal_updates[${index}].note`, "invalid_value", "dropped",
          "expected a string; the note was dropped");
      } else if (u.note.trim().length === 0) {
        sink?.push(`subgoal_updates[${index}].note`, DIAG_EMPTY_VALUE, "dropped",
          "empty note was dropped");
      } else {
        const note = u.note.trim();
        if (note.length > 300) {
          sink?.push(`subgoal_updates[${index}].note`, "truncated", "truncated",
            "a note was longer than 300 chars and was truncated");
        }
        update.note = note.slice(0, 300);
      }
    }
    return update;
  });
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
  invalid: Array<{ field: string; expected: string }>;
  subgoal_errors?: Array<{ field: string; reason: string; detail: string }>;
}

export const OBJECTIVE_REFINEMENT_MAX = 1000;
export const BLOCKER_MAX = 500;

export function validateCoreSelfEvaluation(
  raw: Record<string, unknown>,
): EvaluationValidation {
  const missing: string[] = [];
  const invalid: Array<{ field: string; expected: string }> = [];
  const required = ["outcome", "output_summary", "constraint_violations", "should_continue"] as const;
  for (const field of required) {
    if (!(field in raw)) missing.push(field);
  }
  const outcome = raw.outcome;
  if ("outcome" in raw &&
      (outcome !== "success" && outcome !== "partial" &&
       outcome !== "failed" && outcome !== "blocked")) {
    invalid.push({
      field: "outcome",
      expected: "success | partial | failed | blocked",
    });
  }
  if ("output_summary" in raw && typeof raw.output_summary !== "string") {
    invalid.push({ field: "output_summary", expected: "string" });
  }
  if ("constraint_violations" in raw &&
      (!Array.isArray(raw.constraint_violations) ||
       raw.constraint_violations.some((value) => typeof value !== "string"))) {
    invalid.push({ field: "constraint_violations", expected: "array of strings" });
  }
  if ("should_continue" in raw && typeof raw.should_continue !== "boolean") {
    invalid.push({ field: "should_continue", expected: "boolean" });
  }
  // v4.1.1: the Agent's opt-in to a clean NEXT invocation. It is a positive
  // request only, and a stopping round has no successor to deliver it to.
  if (raw.context_request !== undefined) {
    if (raw.context_request !== "fresh_invocation") {
      invalid.push({
        field: "context_request",
        expected: '"fresh_invocation"',
      });
    }
    if (raw.should_continue === false) {
      invalid.push({
        field: "context_request",
        expected: "context_request requires should_continue=true",
      });
    }
  }
  // v4.0.6: strict outcome/blocker combinations. A non-blocked blocker is NOT
  // rejected — it is dropped with a diagnostic by the parser.
  if (outcome === "success" && raw.should_continue === true) {
    invalid.push({
      field: "outcome",
      expected: "outcome=success requires should_continue=false",
    });
  }
  if (outcome === "blocked") {
    if (raw.should_continue === true) {
      invalid.push({
        field: "outcome",
        expected: "outcome=blocked requires should_continue=false",
      });
    }
    if (typeof raw.blocker !== "string" || raw.blocker.trim().length === 0) {
      invalid.push({
        field: "blocker",
        expected: "a non-empty blocker string is required when outcome=blocked",
      });
    } else if (raw.blocker.length > BLOCKER_MAX) {
      invalid.push({
        field: "blocker",
        expected: `a string of at most ${BLOCKER_MAX} chars when outcome=blocked`,
      });
    }
  }
  if (raw.objective_refinement !== undefined) {
    const refinement = raw.objective_refinement;
    if (typeof refinement !== "string" || refinement.trim().length === 0) {
      invalid.push({
        field: "objective_refinement",
        expected: "a non-empty string",
      });
    } else if (refinement.length > OBJECTIVE_REFINEMENT_MAX) {
      invalid.push({
        field: "objective_refinement",
        expected: `a string of at most ${OBJECTIVE_REFINEMENT_MAX} chars`,
      });
    }
  }
  return { missing, invalid };
}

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
export function validateSubGoalUpdatesShape(
  raw: Record<string, unknown>,
): Array<{ field: string; reason: string; detail: string }> {
  const errors: Array<{ field: string; reason: string; detail: string }> = [];
  const emerged = raw.emerged_subtasks;
  if (Array.isArray(emerged)) {
    for (const item of emerged) {
      if (typeof item === "string" && /^sg-[a-f0-9]{8}$/.test(item.trim())) {
        errors.push({
          field: "emerged_subtasks",
          reason: "id_in_creation",
          detail: `"${item.trim()}" matches the sg-XXXXXXXX ID pattern — the creation channel never accepts ID references`,
        });
      }
    }
  }
  const updates = raw.subgoal_updates;
  if (updates === undefined) return errors;
  if (!Array.isArray(updates)) {
    errors.push({
      field: "subgoal_updates",
      reason: "not_array",
      detail: "subgoal_updates must be an array of { id, status, note? } entries",
    });
    return errors;
  }
  if (updates.length > 20) {
    errors.push({
      field: "subgoal_updates",
      reason: "too_many",
      detail: "at most 20 subgoal_updates entries per round",
    });
  }
  updates.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      errors.push({
        field: "subgoal_updates",
        reason: "invalid_entry",
        detail: `entry ${index} is not an object`,
      });
      return;
    }
    const u = entry as Record<string, unknown>;
    const id = u.id;
    if (typeof id !== "string" || !/^sg-[a-f0-9]{8}$/.test(id.trim())) {
      errors.push({
        field: "subgoal_updates",
        reason: "invalid_id",
        detail: `entry ${index} must reference an sg-XXXXXXXX sub-goal ID`,
      });
    }
    const status = u.status;
    if (status !== "in_progress" && status !== "done" &&
        status !== "blocked" && status !== "canceled") {
      errors.push({
        field: "subgoal_updates",
        reason: "invalid_status",
        detail: `entry ${index} status must be one of in_progress | done | blocked | canceled`,
      });
    }
    // v3.8.1: `note` is deliberately NOT validated. protocol.ts documents it
    // as "lenient — never validated" free text, and `parseSubGoalUpdates`
    // drops a non-string note. Rejecting the WHOLE submission over a
    // reporting annotation contradicted that boundary: it was the only
    // lenient field that hard-rejected a round.
  });
  return errors;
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
 *  reported; without one (the engine's historical payload parse) the values
 *  are normalized as before. */
export function buildSelfEvaluation(
  raw: Record<string, unknown>,
  sink?: DiagnosticSink,
  facts?: NormalizationFacts,
): SelfEvaluation {
  const executionReport = parseExecutionReport(
    raw.execution_report as Record<string, unknown> | undefined,
    sink,
    facts?.knownCriterionRefs,
  );

  const retractedConstraints = boundedStringArray(
    raw.retracted_constraints, 50, 500, sink, "retracted_constraints");
  const wrongAssumptions = boundedStringArray(
    raw.wrong_assumptions, 50, 500, sink, "wrong_assumptions");
  // v4.0.2: strictly report-only. The window/caps are the field's contract,
  // not policy: at most 3 entries, 300 chars each.
  const openQuestions = boundedStringArray(
    raw.open_questions, 3, 300, sink, "open_questions");
  const resolvedOpenQuestionIds = boundedStringArray(
    raw.resolved_open_question_ids, 20, 80, sink,
    "resolved_open_question_ids")
    .filter((value) => {
      if (isOpenQuestionId(value)) return true;
      sink?.push("resolved_open_question_ids", "invalid_value", "dropped",
        `invalid open-question id: ${value}`);
      return false;
    });
  const workerResults = parseWorkerResults(raw.worker_results, sink);

  if (raw.output_summary !== undefined && typeof raw.output_summary !== "string") {
    sink?.push("output_summary", "invalid_value", "dropped",
      "expected a string; normalized to the empty string (core validation rejects it)");
  }
  let constraintViolations: string[] = [];
  if (raw.constraint_violations !== undefined) {
    if (!Array.isArray(raw.constraint_violations)) {
      sink?.push("constraint_violations", "not_array", "dropped",
        "expected an array of strings; normalized to [] (core validation rejects it)");
    } else {
      constraintViolations = raw.constraint_violations
        .filter((v: unknown): v is string => typeof v === "string");
      const invalid = raw.constraint_violations.length - constraintViolations.length;
      if (invalid > 0) {
        sink?.push("constraint_violations",
          constraintViolations.length === 0 ? DIAG_ALL_ENTRIES_DROPPED : "invalid_entry",
          "dropped",
          constraintViolations.length === 0
            ? `all ${invalid} entries were non-strings; the value was dropped`
            : `${invalid} non-string entr${invalid === 1 ? "y" : "ies"} dropped`);
      }
    }
  }
  if (raw.should_continue !== undefined && typeof raw.should_continue !== "boolean") {
    sink?.push("should_continue", "invalid_value", "dropped",
      "expected a boolean; normalized to true (core validation rejects it)");
  }
  if (raw.outcome !== undefined &&
      raw.outcome !== "success" && raw.outcome !== "partial" &&
      raw.outcome !== "failed" && raw.outcome !== "blocked") {
    sink?.push("outcome", "invalid_enum", "dropped",
      "expected success | partial | failed | blocked; the value was dropped (core validation rejects it)");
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
  if (raw.subtask_boundary !== undefined &&
      typeof raw.subtask_boundary !== "boolean") {
    sink?.push("subtask_boundary", "invalid_value", "dropped",
      "expected a boolean; normalized to false");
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
  let contextRequest: SelfEvaluation["context_request"];
  if (raw.context_request !== undefined) {
    if (raw.context_request === "fresh_invocation" &&
        raw.should_continue !== false) {
      contextRequest = "fresh_invocation";
    } else {
      sink?.push("context_request", "invalid_value", "dropped",
        "expected \"fresh_invocation\" with should_continue=true; the value " +
        "was dropped (core validation rejects it)");
    }
  }

  return makeSelfEvaluation({
    outcome:
      raw.outcome === "success" || raw.outcome === "partial" ||
      raw.outcome === "failed" || raw.outcome === "blocked"
        ? raw.outcome
        : "failed",
    output_summary: typeof raw.output_summary === "string" ? raw.output_summary : "",
    constraint_violations: constraintViolations,
    should_continue: typeof raw.should_continue === "boolean" ? raw.should_continue : true,
    discovered_constraints: boundedStringArray(
      raw.discovered_constraints,
      facts?.maxDiscoveredConstraints ?? 50,
      500,
      sink,
      "discovered_constraints"),
    emerged_subtasks: boundedEmergedSubtasks(raw.emerged_subtasks, sink),
    execution_report: executionReport,
    retracted_constraints: retractedConstraints,
    wrong_assumptions: wrongAssumptions,
    open_questions: openQuestions,
    resolved_open_question_ids: resolvedOpenQuestionIds,
    worker_results: workerResults,
    subtask_boundary:
      typeof raw.subtask_boundary === "boolean" ? raw.subtask_boundary : false,
    subtask_boundary_label: boundedString(
      raw.subtask_boundary_label, 200, sink, "subtask_boundary_label") ?? "",
    subgoal_updates: parseSubGoalUpdates(raw.subgoal_updates, sink),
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
    retroactiveClaims: parseRetroactiveClaims(raw.retroactiveClaims, sink),
    no_change_reason: noChangeReason || undefined,
    memory_patch: parseLoopMemoryPatch(raw.memory_patch, sink),
    context_request: contextRequest,
  });
}

/** v3.9.1: normalization result used by the submission boundary. */
export interface NormalizationResult {
  evaluation: SelfEvaluation;
  diagnostics: SubmissionDiagnostic[];
  submittedFields: string[];
}

/** Normalize a raw submission and report every lossy decision. Unknown and
 *  retired fields are diagnosed and dropped; they are never silently accepted. */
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
      retiredFieldDetail(key) ?? "not a declared evaluation field; it was dropped",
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
