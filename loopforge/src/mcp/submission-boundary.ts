/** The runtime's submission boundary — every check a submission must pass
 *  before a round may advance.
 *
 *  v3.8.1: it lives here, not in the MCP tool handler. `SessionManager` is the
 *  runtime's public entry point (`index.ts` exports it) and `RoundLifecycle`
 *  is internal, so a boundary in the transport meant a library caller, a
 *  future CLI command, or any direct `mgr.advance()` got NONE of it. The
 *  handler now only maps the result onto its tool envelope.
 *
 *  The placement is also what makes the ordering invariants hold. v4.0.0:
 *  `SessionManager` validates the `submissionHandle` (shape, session, exact
 *  held snapshot) BEFORE this boundary and before its queue/lease heartbeat.
 *  A stale handle short-circuits; only a matching handle's payload is judged
 *  here. AGENTS.md's durable-effect invariant is unchanged: an invalid
 *  evaluation must not save session state, write the Vault, run verification
 *  or enforcement gates, increment rejection state, or record metrics. The
 *  whole boundary still runs before the session queue and before the lease
 *  heartbeat.
 *
 *  This module derives the reference spaces the boundary reads from the same
 *  committed history window the prompt was compiled from, so the prompt and
 *  the boundary cannot disagree about them.
 */

import type { LoopStore } from "../loop-store.js";
import type { LoopMemoryPatch, OperatorAcceptance } from "../protocol.js";
import type { CommittedHistory } from "../history.js";
import { historyWindow, loadCommittedHistory } from "../history.js";
import {
  evaluationContractIssues,
  normalizeSelfEvaluation,
  successClaimConflict,
} from "../self-eval.js";
import type { SubmissionDiagnostic } from "../protocol.js";
import {
  emptyLoopMemoryView,
  evaluationMemoryBase,
  validateLoopMemoryPatch,
} from "../loop-memory.js";
import {
  deriveCriterionId,
  isRecord,
  uniqueNormalized,
} from "../token-utils.js";
import { latestObjective } from "../loop-compiler.js";
import {
  deriveConstraintProvenance,
  resolveConstraintRetractions,
  type ConstraintProvenance,
} from "../constraint-lifecycle.js";
import { getPolicy } from "../policy.js";
import type { AdvanceResult } from "./round-lifecycle.js";

/** What the submission boundary needs from a session. Structural, so both the
 *  session manager and the boundary can pass their own view of it. */
export interface CompileContextSession {
  loopId: string;
  currentRound: number;
  maxRounds?: number;
  roundSnapshot?: {
    attempt?: number;
    operatorAcceptance?: OperatorAcceptance;
    compiled?: { constraintsActive: string[]; constraintsRetired: string[] };
    /** v4.1.4: the held round's dreams, the same list the prompt compiled
     *  with. The evaluation patch is validated against the fold that
     *  includes them. */
    dreams?: LoopMemoryPatch[];
  } | null;
}

/** The reference spaces a submission is judged against, derived from the SAME
 *  committed history window the prompt was compiled from. One store read and
 *  one derivation; a space is `null` only when it cannot be observed. */
interface SubmissionReferenceFacts {
  criteria: ReadonlyArray<{ id: string; text: string }> | null;
  /** The current prompt's active constraints with derived provenance. */
  constraints: ReadonlyArray<{ text: string; provenance: ConstraintProvenance }> | null;
  /** Retractions already committed on the current branch. */
  previouslyRetired: ReadonlyArray<string>;
}

function referenceFactsFor(
  history: CommittedHistory,
  session: CompileContextSession,
): SubmissionReferenceFacts {
  try {
    const entries = history.entries;
    const windowRounds = historyWindow(history, session.currentRound);
    // v3.9.6: the held acceptance is the operator fact. Committed objective
    // lineage is the fallback for a snapshot that predates it — never a
    // second compile of mutable session state.
    const objective = session.roundSnapshot?.operatorAcceptance
      ? {
          objective: session.roundSnapshot.operatorAcceptance.task,
          success_criteria: session.roundSnapshot.operatorAcceptance.success_criteria,
          hard_constraints: session.roundSnapshot.operatorAcceptance.hard_constraints,
          created_at_round: 1,
          loop_id: session.loopId,
        }
      : latestObjective(
          session.loopId,
          { results: entries },
          history,
        );
    const criteriaTexts: ReadonlyArray<string> | null =
      objective?.success_criteria ?? null;
    const criteria = criteriaTexts === null
      ? null
      : uniqueNormalized([...criteriaTexts]).map((text) => ({
          id: deriveCriterionId(text),
          text,
        }));

    // The held prompt's compile stamped the exact active set it rendered.
    // This is the same text set the prompt carried; provenance is re-derived
    // from the committed window, never from a second ledger.
    const rawActive = session.roundSnapshot?.compiled?.constraintsActive ?? null;
    const roundOnePlan = session.currentRound === 1
      ? objective?.hard_constraints ?? []
      : [];
    const constraints = rawActive === null
      ? null
      : uniqueNormalized(rawActive).map((text) => ({
          text,
          provenance: deriveConstraintProvenance({
            text,
            objective,
            windowRounds,
            roundOnePlan,
          }),
        }));
    const previouslyRetired = uniqueNormalized(
      windowRounds.flatMap((round) =>
        round.compiledRetirements ?? round.retractedConstraints ?? []),
    );
    return { criteria, constraints, previouslyRetired };
  } catch {
    return {
      criteria: null,
      constraints: null,
      previouslyRetired: [],
    }; // projection degrades gracefully
  }
}

/** The boundary's outcome. `submissionError` is shaped for `AdvanceResult` so
 *  a caller maps it straight onto its error envelope. */
export type SubmissionBoundary =
  | {
      ok: true;
      evaluation: ReturnType<typeof normalizeSelfEvaluation>["evaluation"];
      diagnostics: SubmissionDiagnostic[];
      submittedFields: string[];
    }
  | {
      ok: false;
      stopDetail: string;
      submissionError: NonNullable<AdvanceResult["submissionError"]>;
    };

/** Map a strict boundary error onto the same diagnostic vocabulary, without
 *  persisting it. Strict failures are returned only for that attempt. */
function rejectedDiagnostic(
  path: string,
  code: string,
  detail: string,
): SubmissionDiagnostic {
  return { path, code, handling: "rejected", detail };
}

const EVALUATION_REQUIRED =
  "A structured evaluation object is required. Resubmit the same submissionHandle " +
  "with outcome, should_continue, and memory_patch (plus next_context while " +
  "continuing).";
/** THE submission boundary. Every check runs before anything durable happens.
 *
 *  `memory_patch` is validated against the current branch and rejected whole
 *  on any defect. An evaluation is otherwise normalized leniently by
 *  `buildSelfEvaluation` instead of rejecting a round over a reporting detail.
 *
 *  The criterion reference space is a fact about the loop, not a property of
 *  the payload, so it is `null` — fail open — when it cannot be observed. */
export function validateSubmission(
  store: LoopStore,
  session: CompileContextSession | undefined,
  submission: unknown,
  /** v4.1.0: the request's ONE history snapshot. When absent, this boundary
   *  loads exactly once (library/test callers). */
  history?: CommittedHistory,
): SubmissionBoundary {
  if (!isRecord(submission)) {
    return {
      ok: false,
      stopDetail: EVALUATION_REQUIRED,
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: ["evaluation"],
          invalid: [{ field: "evaluation", expected: "object" }],
          diagnostics: [
            rejectedDiagnostic("evaluation", "invalid_value",
              "expected an evaluation object"),
          ],
        },
      },
    };
  }
  const contractIssues = evaluationContractIssues(submission);
  const isMemoryIssue = (issue: { path: string }): boolean =>
    issue.path === "memory_patch" || issue.path.startsWith("memory_patch.");
  const otherIssues = contractIssues.filter((issue) => !isMemoryIssue(issue));
  const memoryContractIssues = contractIssues.filter(isMemoryIssue);
  if (otherIssues.length > 0 || memoryContractIssues.length > 0) {
    const missing = contractIssues
      .filter((issue) => issue.code === "required")
      .map((issue) => issue.path);
    const invalid = contractIssues
      .filter((issue) => issue.code !== "required")
      .map((issue) => ({ field: issue.path, expected: issue.detail }));
    return {
      ok: false,
      stopDetail: memoryContractIssues.length > 0 && otherIssues.length === 0
        ? "memory_patch is malformed or over its limits. Fix the entries and " +
          "resubmit the same submissionHandle."
        : EVALUATION_REQUIRED,
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing,
          invalid,
          // A memory contract defect keeps its dedicated `memory_errors`
          // shape. The patch is never truncated or partially applied.
          ...(memoryContractIssues.length > 0
            ? { memory_errors: memoryContractIssues }
            : {}),
          diagnostics: [
            ...missing.map((field) =>
              rejectedDiagnostic(field, "required", "core field is required")),
            ...invalid.map((item) =>
              rejectedDiagnostic(item.field, "invalid_value",
                `expected ${item.expected}`)),
          ],
        },
      },
    };
  }
  const referenceHistory = session
    ? history ?? loadCommittedHistory(store, session.loopId)
    : undefined;
  const facts = session && referenceHistory
    ? referenceFactsFor(referenceHistory, session)
    : null;
  // v4.1.2: the patch is validated against the same committed branch the
  // prompt was compiled from. The no-baseline contract already passed above;
  // this arm adds the base-dependent rules (remove existence, produced
  // entry/char ceilings). A defect refuses the round with zero side effects.
  const memoryIssues = validateLoopMemoryPatch(
    submission.memory_patch,
    session && referenceHistory
      ? evaluationMemoryBase(
          referenceHistory,
          session.currentRound,
          session.roundSnapshot?.dreams ?? [],
        )
      : emptyLoopMemoryView(),
    { allowRemove: true },
  ).issues;
  if (memoryIssues.length > 0) {
    return {
      ok: false,
      stopDetail:
        "memory_patch is malformed or over its limits. Fix the entries and " +
        "resubmit the same submissionHandle.",
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: [],
          invalid: [],
          memory_errors: memoryIssues,
          diagnostics: memoryIssues.map((issue) =>
            rejectedDiagnostic(issue.path, issue.code, issue.detail)),
        },
      },
    };
  }
  const retraction = resolveSubmissionRetractions(facts, submission);
  if (retraction.errors.length > 0) {
    return {
      ok: false,
      stopDetail:
        "retracted_constraints may only name active Agent-discovered constraints; " +
        "operator criteria/hard constraints and plan constraints are not retractable. " +
        "Remove them and resubmit the same submissionHandle.",
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: [],
          invalid: [],
          retraction_errors: retraction.errors,
          diagnostics: retraction.errors.map((error) =>
            rejectedDiagnostic(error.field, error.reason, error.detail)),
        },
      },
    };
  }
  const normalized = normalizeSelfEvaluation(submission, {
    knownCriterionRefs: facts?.criteria ?? null,
    maxDiscoveredConstraints:
      getPolicy().evolution.max_discovered_constraints_per_round,
  });
  // v4.1.4 (D8): the success declaration and a remaining criterion claim
  // contradict each other. This runs on the NORMALIZED claims (trimmed,
  // cr-shaped and filtered to the criteria the prompt rendered), so it never
  // fires on a stale or malformed advisory entry. Zero side effects; the same
  // submissionHandle may retry.
  const remainingUnderSuccess = successClaimConflict(normalized.evaluation);
  if (remainingUnderSuccess.length > 0) {
    const detail =
      "outcome=success cannot carry a remaining criterion claim: " +
      remainingUnderSuccess.join(", ");
    return {
      ok: false,
      stopDetail:
        "outcome=success cannot carry remaining criterion claims. Finish the " +
        "criteria, or declare outcome=partial/failed and say what remains; " +
        "resubmit the same submissionHandle.",
      submissionError: {
        code: "evaluation_invalid",
        details: {
          missing: [],
          invalid: [{
            field: "claims",
            expected: "no remaining claim when outcome=success",
          }],
          diagnostics: [rejectedDiagnostic(
            "claims",
            "success_with_remaining_claim",
            detail,
          )],
        },
      },
    };
  }
  return {
    ok: true,
    evaluation: normalized.evaluation,
    // No-op retractions are visible as diagnostics; they never reject and
    // never appear as effective effects.
    diagnostics: [
      ...retraction.noopDiagnostics,
      ...normalized.diagnostics,
    ],
    submittedFields: normalized.submittedFields,
  };
}

function resolveSubmissionRetractions(
  facts: SubmissionReferenceFacts | null,
  submission: Record<string, unknown>,
): {
  errors: Array<{ field: string; reason: string; detail: string }>;
  noopDiagnostics: SubmissionDiagnostic[];
} {
  const targets = Array.isArray(submission.retracted_constraints)
    ? submission.retracted_constraints.filter(
        (item): item is string => typeof item === "string")
    : [];
  if (targets.length === 0 || !facts?.constraints) {
    return { errors: [], noopDiagnostics: [] };
  }
  const newDiscoveries = Array.isArray(submission.discovered_constraints)
    ? submission.discovered_constraints.filter(
        (item): item is string => typeof item === "string")
    : [];
  const resolved = resolveConstraintRetractions({
    targets,
    active: facts.constraints,
    newDiscoveries,
    previouslyRetired: facts.previouslyRetired,
  });
  return {
    errors: resolved.errors.map((error) => ({
      field: "retracted_constraints",
      reason: error.reason,
      detail: error.detail,
    })),
    noopDiagnostics: resolved.noops.map((noop) => ({
      path: "retracted_constraints",
      code: noop.reason,
      handling: "dropped",
      detail: `${noop.target}: ${noop.reason.replace(/_/g, " ")}`,
    })),
  };
}
