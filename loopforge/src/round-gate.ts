/** v4.1.5 — the ONE round gate.
 *
 *  A committed round is judged by one machine fact only:
 *
 *  - `required_command_failed`: the Agent declares success while a required
 *    after-phase command it configured did not pass.
 *
 *  Everything else is a recorded fact on a read surface or belongs to the
 *  Agent. There is no user-gate approval, no rejection counter, no stall rule
 *  and no automatic termination: every repairable finding returns a retry and
 *  the Agent decides whether to continue, ask the operator or stop.
 *
 *  Nothing here is a verdict on the Agent's work: a finding names the machine
 *  fact that contradicts a declaration.
 */

import type {
  EnforcementResult,
  MachineObservation,
  SelfEvaluation,
  VerificationFlag,
} from "./protocol.js";
import { makeEnforcementResult, makeVerificationFlag } from "./protocol.js";
import { effectiveSuccess } from "./round-outcome.js";

export const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";

/** v4.1.5: the stable checklist of round-gate checks. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export const ROUND_GATE_CHECKS = [CHECK_REQUIRED_COMMAND_FAILED] as const;

export type RoundGateCheck = (typeof ROUND_GATE_CHECKS)[number];

/** The ONE actionable instruction per check. The retry prompt renders it
 *  beside the finding; no other surface restates the fix text. */
export const ROUND_GATE_ACTIONS: Readonly<Record<RoundGateCheck, string>> = {
  [CHECK_REQUIRED_COMMAND_FAILED]:
    "Re-run the required verification command and report its actual output; " +
    "do not report success while the evidence contradicts it.",
};

/** The action for a check, or null when the check has none (never widened
 *  into a generic fallback: an unmapped finding is a code defect). */
export function roundGateActionFor(check: string): string | null {
  return (ROUND_GATE_ACTIONS as Record<string, string>)[check] ?? null;
}

/** The escalation sentence rendered on a successive rejection. It replaces
 *  the old automatic-termination threat: a repeated machine fact is a reason
 *  to seek external input, not a reason for LoopForge to stop the loop. */
export const ESCALATION_NOTICE =
  "🆘 This attempt has already been rejected. State the machine fact and what " +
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
  if (!effectiveSuccess(selfEval)) return null;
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
      field: "outcome",
      check: CHECK_REQUIRED_COMMAND_FAILED,
      detail: `Agent claims success but required command "${name}" ${String(observation.status)}${exitCode}`,
      ref: name,
    });
  }
  return null;
}

/** Evaluate the round gate. A finding describes the machine fact that
 *  contradicted the declaration; every finding is retryable and nothing
 *  automatically terminates the loop. */
export function evaluateRoundGate(input: RoundGateInput): {
  findings: VerificationFlag[];
  decision: EnforcementResult;
} {
  const findings: VerificationFlag[] = [];
  const requiredFailure = checkRequiredCommandFailed(
    input.selfEval,
    input.afterEvidence,
  );
  if (requiredFailure) findings.push(requiredFailure);

  const fired = findings.find((finding) =>
    ROUND_GATE_CHECKS.includes(finding.check as RoundGateCheck));
  if (!fired) {
    return {
      findings,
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
    findings,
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
      " — a machine/protocol decision, not a judgment of your reasoning. " +
      `Redo round ${currentRound} without advancing and resubmit with the new ` +
      "`submissionHandle`.",
    ...(reasonIsFinding ? [] : [`Reason: ${enforceResult.reason}`]),
    ...(enforceResult.fix_instructions
      ? [`Required fix: ${enforceResult.fix_instructions}`]
      : []),
    "To dispute a finding, name the machine fact you dispute; the gate " +
      "re-evaluates facts, not explanations.",
  ].join("\n");
}
