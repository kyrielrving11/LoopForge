/** Structured self-evaluation parsing and normalization — pure functions.
 * The MCP boundary validates required fields before these helpers run.
 */

import {
  isNextContext,
  type LoopMemoryPatch,
  type TerminalPatch,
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
  MEMORY_PATCH_GUIDANCE,
  submittedFieldPaths,
  unknownTopLevelFields,
} from "./submission-guidance.js";
import {
  DIAG_ALL_ENTRIES_DROPPED,
} from "./submission-diagnostics.js";
import { isRecord } from "./token-utils.js";
import { isDeepStrictEqual } from "node:util";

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

/** Parse WorkerResult[] from a raw JSON array.
 *  v3.7.1: `outcome` is the single fact. An entry without a valid outcome
 *  is dropped (not derived, not defaulted) — the array stays informational:
 *  absent/empty arrays are accepted unchanged, so a round without any
 *  delegation can never be rejected over worker fields. */
export function parseWorkerResults(
  raw: unknown,
  sink?: DiagnosticSink,
): import("./protocol.js").WorkerResult[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    sink?.push("worker_results", "not_array", "dropped",
      "expected an array of worker reports; the value was dropped");
    return [];
  }
  const valid = raw.filter((v: unknown) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
    const w = v as Record<string, unknown>;
    return (w.agentId === undefined || typeof w.agentId === "string") &&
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
        : `${invalid} report${invalid === 1 ? "" : "s"} with invalid task, summary, outcome or supplied agentId dropped`);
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
      ...(typeof w.agentId === "string" && w.agentId.trim() ? { agentId: w.agentId.slice(0, 200) } : {}),
      subTask: ((w.subTask as string).slice(0, 500)),
      resultSummary: ((w.resultSummary as string).slice(0, 1000)),
      outcome: w.outcome as "success" | "partial" | "failed",
    };
  });
}

/** v4.1.2: one no-baseline evaluation-contract defect. `code: "required"`
 *  means the field is absent; every other code is a value/shape defect. */
export interface EvaluationContractIssue {
  path: string;
  code: string;
  detail: string;
}

export const BLOCKER_MAX = 500;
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
  const decision = raw.decision;
  if (!Object.hasOwn(raw, "decision")) {
    push("decision", "required", "decision is required");
  } else if (decision !== "continue" && decision !== "complete" && decision !== "blocked") {
    push("decision", "invalid_value", "continue | complete | blocked");
  }
  // Never downgrade another write path to an optional report. Accepting
  // this evaluation could retire the only attempt able to perform it.
  for (const key of ["recovery", "target_checkpoint_id", "currentUserInstruction", "evaluation"]) {
    if (!Object.hasOwn(raw, key)) continue;
    const correction = key === "currentUserInstruction"
      ? "Send currentUserInstruction alone at the top level. Review the refreshed work before evaluating."
      : key === "evaluation"
        ? "Use one evaluation object at the top level."
        : "Use top-level recovery with target_checkpoint_id and reason instead of evaluation.";
    push(key, "invalid_relation", `${correction} The round has not advanced.`);
  }
  // Dropping an edit as an unknown report could commit the round and retire its author.
  for (const key of MEMORY_PATCH_GUIDANCE.shape.rootFields) {
    if (!Object.hasOwn(raw, key)) continue;
    push(key, "invalid_relation", (key === "show_next" || key === "opening") && decision !== "continue"
      ? `Omit ${key} when stopping. Only continue accepts evaluation.memory_patch.${key}.`
      : `Move ${key} to evaluation.memory_patch.${key}. The round has not advanced.`);
  }
  if (Object.hasOwn(raw, "memory_patch")) {
    for (const issue of loopMemoryStructureIssues(raw.memory_patch)) {
      push(issue.path, issue.code, issue.detail);
    }
  }
  if (decision === "continue") {
    if (isRecord(raw.memory_patch) && isRecord(raw.memory_patch.opening) && raw.memory_patch.opening.scope === "held") {
      push("memory_patch.opening", "invalid_relation", "held requires Dream");
    }
    if (!Object.hasOwn(raw, "next_context")) {
      push("next_context", "required", "continue requires next_context");
    } else if (!isNextContext(raw.next_context)) {
      push("next_context", "invalid_value", "same_invocation | fresh_invocation");
    }
  } else {
    if ("next_context" in raw) {
      push("next_context", "invalid_value", "only continue accepts next_context");
    }
    if (isRecord(raw.memory_patch) && "opening" in raw.memory_patch) {
      push("memory_patch.opening", "invalid_relation", "no opening on a terminal decision");
    }
    if (isRecord(raw.memory_patch) && "show_next" in raw.memory_patch) {
      push("memory_patch.show_next", "invalid_relation", "only continue can request a successor display");
    }
  }
  if (decision === "blocked") {
    if (!Object.hasOwn(raw, "blocker")) {
      push("blocker", "required", "blocked requires a specific blocker");
    } else if (typeof raw.blocker !== "string" || !raw.blocker.trim() ||
        raw.blocker.trim().length > BLOCKER_MAX) {
      push("blocker", "invalid_value", "expected 1–500 UTF-16 code units after trimming");
    }
  } else if ("blocker" in raw) {
    push("blocker", "invalid_value", "only blocked accepts blocker");
  }
  return issues;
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
): SelfEvaluation {
  const contractIssues = evaluationContractIssues(raw);
  if (contractIssues.length > 0) {
    throw new EvaluationContractError(contractIssues);
  }
  const workerResults = parseWorkerResults(raw.worker_results, sink);

  if (raw.output_summary !== undefined && typeof raw.output_summary !== "string") {
    sink?.push("output_summary", "invalid_value", "dropped",
      "expected a string; the value was dropped");
  }
  const memoryPatch = Object.hasOwn(raw, "memory_patch") ? parseLoopMemoryPatch(raw.memory_patch, sink) : {};
  if (!memoryPatch) {
    // The contract check above guarantees this is unreachable; fail loudly
    // rather than fabricating a no-op.
    throw new EvaluationContractError([{
      path: "memory_patch",
      code: "invalid_value",
      detail: "a valid memory_patch is required",
    }]);
  }

  const report = {
    ...(typeof raw.output_summary === "string" ? { output_summary: raw.output_summary } : {}),
    ...(Array.isArray(raw.worker_results) ? { worker_results: workerResults } : {}),
  };
  if (raw.decision === "continue" && isNextContext(raw.next_context)) {
    return { ...report, decision: "continue", next_context: raw.next_context, memory_patch: memoryPatch };
  }
  const terminal: TerminalPatch = memoryPatch as TerminalPatch;
  if (raw.decision === "blocked" && typeof raw.blocker === "string") {
    const blocker = raw.blocker.trim();
    if (blocker !== raw.blocker) {
      sink?.push("blocker", "trimmed", "normalized", "outer whitespace removed");
    }
    return { ...report, decision: "blocked", blocker, memory_patch: terminal };
  }
  return { ...report, decision: "complete", memory_patch: terminal };
}

/** Stored documents must already be canonical. Never repair persisted input on read. */
export function isStoredEvaluation(raw: unknown): raw is SelfEvaluation {
  return isRecord(raw) && Object.hasOwn(raw, "memory_patch") && !evaluationContractIssues(raw).length &&
    isDeepStrictEqual(raw, buildSelfEvaluation(raw));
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
): NormalizationResult {
  const collector = new DiagnosticsCollector();
  const evaluation = buildSelfEvaluation(raw, collector);
  for (const key of unknownTopLevelFields(raw)) {
    collector.push(
      key,
      "unknown_field",
      "dropped",
      "not a declared evaluation field; it was dropped",
    );
  }
  return {
    evaluation,
    diagnostics: collector.finish(),
    submittedFields: submittedFieldPaths(raw),
  };
}
// Free-text inference is intentionally absent. Invalid core fields are
// rejected before round advancement and may be resubmitted with the same
// roundId without changing session, gate, metric, or vault state.
