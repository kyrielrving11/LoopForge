/** Only a required after-command can contradict a completion request. */

import type {
  EnforcementResult,
  MachineObservation,
  SelfEvaluation,
  VerificationFlag,
} from "./protocol.js";
import { makeEnforcementResult, makeVerificationFlag } from "./protocol.js";

export const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";

/** v4.1.6: the stable checklist of round-gate checks. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export const ROUND_GATE_CHECKS = [
  CHECK_REQUIRED_COMMAND_FAILED,
] as const;

export type RoundGateCheck = (typeof ROUND_GATE_CHECKS)[number];

/** The ONE actionable instruction per check. The retry prompt renders it
 *  beside the finding; no other surface restates the fix text. */
export const ROUND_GATE_ACTIONS: Readonly<Record<RoundGateCheck, string>> = {
  [CHECK_REQUIRED_COMMAND_FAILED]:
    "Resolve the required command failure before submitting complete. " +
    "Continue work or explain a concrete blocker if progress is impossible.",
};

/** The action for a check, or null when the check has none (never widened
 *  into a generic fallback: an unmapped finding is a code defect). */
export function roundGateActionFor(check: string): string | null {
  return (ROUND_GATE_ACTIONS as Record<string, string>)[check] ?? null;
}

/** The escalation sentence rendered on a successive rejection. It replaces
 *  the old automatic-termination threat: a repeated finding is a reason
 *  to seek external input, not a reason for LoopForge to stop the loop. */
export const ESCALATION_NOTICE =
  "🆘 This attempt has already been rejected. State the finding and what " +
  "you tried. If it cannot be resolved from the workspace and committed " +
  "facts, call loopforge_operator_assist(operation=\"request\") for a durable " +
  "operator answer instead of repeating the same attempt.";

export interface RoundGateInput {
  selfEval: SelfEvaluation;
  /** This round's after-phase observations, in capture order. */
  afterEvidence: ReadonlyArray<MachineObservation>;
  /** The attempt being evaluated, one-based. It selects the escalation
   *  notice; it never decides termination. */
  attempt: number;
}

function checkRequiredCommandFailed(
  selfEval: SelfEvaluation,
  afterEvidence: ReadonlyArray<MachineObservation>,
): VerificationFlag | null {
  if (selfEval.decision !== "complete") return null;
  for (const observation of afterEvidence) {
    if (observation.kind !== "command") continue;
    if (observation.phase !== "after") continue;
    if (observation.data.required !== true) continue;
    if (observation.status === "passed") continue;
    const name = observation.data.commandId;
    const exitCode = typeof observation.data.exitCode === "number"
      ? ` (exit ${observation.data.exitCode})`
      : "";
    return makeVerificationFlag({
      severity: "error",
      field: "decision",
      check: CHECK_REQUIRED_COMMAND_FAILED,
      detail: `Completion requested but required command "${name}" ${String(observation.status)}${exitCode}`,
      ref: name,
    });
  }
  return null;
}

export function evaluateRoundGate(input: RoundGateInput): {
  findings: VerificationFlag[];
  decision: EnforcementResult;
} {
  const fired = checkRequiredCommandFailed(
    input.selfEval,
    input.afterEvidence,
  );
  if (!fired) {
    return {
      findings: [],
      decision: makeEnforcementResult({
        action: "accept",
        reason: "",
        fix_instructions: "",
      }),
    };
  }
  const attempt = Number.isFinite(input.attempt)
    ? Math.max(1, Math.trunc(input.attempt))
    : 1;
  return {
    findings: [fired],
    decision: makeEnforcementResult({
      action: "reject",
      reason: fired.detail,
      // The second and later rejection carries the escalation/assistance
      // notice. The first retry stays a plain in-context repair.
      fix_instructions: attempt >= 2 ? ESCALATION_NOTICE : "",
      check: fired.check,
    }),
  };
}

/** Build the retry notice: the rejection decision as plain lines, rendered by
 *  the retry prompt at the top of its ONE rejection section, directly above
 *  the attempt's findings.
 *
 *  It is a protocol fact, not a second task narrative, and it never restates
 *  a finding: when a finding triggered the rejection, that finding's detail is
 *  the reason and its action is the fix, both rendered beside it. */
export function buildRejectionPrompt(
  currentRound: number,
  enforceResult: EnforcementResult,
  verificationFlags: ReadonlyArray<VerificationFlag> = [],
): string {
  const reasonIsFinding = verificationFlags.some((flag) =>
    flag.check === enforceResult.check && flag.detail === enforceResult.reason);
  return [
    `The enforcement gate rejected round ${currentRound}` +
      (enforceResult.check ? ` (\`${enforceResult.check}\`)` : "") +
      ". Retry this round with the new " +
      "`submissionHandle`.",
    ...(reasonIsFinding ? [] : [`Reason: ${enforceResult.reason}`]),
    ...(enforceResult.fix_instructions
      ? [`Required fix: ${enforceResult.fix_instructions}`]
      : []),
    "To dispute a finding, name the observation or field for the gate to recheck.",
  ].join("\n");
}
