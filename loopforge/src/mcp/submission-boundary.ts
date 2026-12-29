/** Validate before attempting lease acquisition, observation or advancement. */
import { identifyNewEntries } from "../memory-patch.js";
import type { LoopStore } from "../loop-store.js";
import type { LoopMemoryPatch } from "../protocol.js";
import type { CommittedHistory } from "../history.js";
import { loadCommittedHistory } from "../history.js";
import {
  evaluationContractIssues,
  normalizeSelfEvaluation,
} from "../self-eval.js";
import type { SubmissionDiagnostic } from "../protocol.js";
import {
  emptyLoopMemoryView,
  memoryFrame,
  validateLoopMemoryPatch,
} from "../loop-memory.js";
import { isRecord } from "../token-utils.js";
import type { AdvanceResult } from "./round-lifecycle.js";

/** What the submission boundary needs from a session. Structural, so both the
 *  session manager and the boundary can pass their own view of it. */
export interface CompileContextSession {
  loopId: string;
  currentRound: number;
  roundSnapshot?: {
    attempt?: number;
    /** v4.1.4: the held round's dreams, the same list the prompt compiled
     *  with. The evaluation patch is validated against the fold that
     *  includes them. */
    dreams?: LoopMemoryPatch[];
    sources?: import("../protocol.js").RoundSources;
    beforeEvidence?: readonly unknown[];
  } | null;
}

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
  "Supply an evaluation object with decision. Include next_context for continue or blocker for blocked.";

/** Check the decision and the entire patch against committed and held memory
 * before any write. Optional reporting defects are returned as diagnostics. */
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
  const input = Object.hasOwn(submission, "memory_patch")
    ? { ...submission, memory_patch: identifyNewEntries(submission.memory_patch) } : submission;
  const contractIssues = evaluationContractIssues(input);
  if (contractIssues.length > 0) {
    const memoryContractIssues = contractIssues.filter((issue) =>
      issue.path === "memory_patch" || issue.path.startsWith("memory_patch."));
    const missing = contractIssues
      .filter((issue) => issue.code === "required")
      .map((issue) => issue.path);
    const invalid = contractIssues
      .filter((issue) => issue.code !== "required")
      .map((issue) => ({ field: issue.path, expected: issue.detail }));
    return {
      ok: false,
      stopDetail: "Correct the evaluation fields in details.diagnostics and " +
        "retry in this round.",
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
          diagnostics: contractIssues.map(({ path, code, detail }) =>
            rejectedDiagnostic(path, code, detail)),
        },
      },
    };
  }
  // Preserve the raw field manifest. No edit means no targets to resolve.
  const normalized = normalizeSelfEvaluation(input);
  const patch = normalized.evaluation.memory_patch;
  if (!Object.keys(patch).length) return { ok: true, ...normalized };

  const referenceHistory = session
    ? history ?? loadCommittedHistory(store, session.loopId)
    : undefined;
  // v4.1.2: the patch is validated against the same committed branch the
  // prompt was compiled from. The no-baseline contract already passed above;
  // this arm checks targets, source positions and handoff eligibility.
  const memoryIssues = validateLoopMemoryPatch(
    patch,
    session && referenceHistory
      ? memoryFrame(referenceHistory, { until: session.currentRound,
          heldDreams: session.roundSnapshot?.dreams, held: session.roundSnapshot ?? undefined })
      : emptyLoopMemoryView(),
    { allowRemove: true, continuing: submission.decision === "continue" },
  ).issues;
  if (memoryIssues.length > 0) {
    return {
      ok: false,
      stopDetail:
        "memory_patch is malformed or over its limits. Fix the entries and " +
        "retry in this round.",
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
  return { ok: true, ...normalized };
}