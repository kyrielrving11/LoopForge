/** v4.1.4 — the ONE round gate.
 *
 *  A committed round is judged by two facts only:
 *
 *  - `required_command_failed`: the Agent declares success while a required
 *    after-phase command it configured did not pass.
 *  - `user_gate_unresolved`: the round cites a high-risk action without an
 *    approved human decision (opt-in with `policy.gate.enabled`).
 *
 *  Everything else the old enforcement layer policed — entrypoint changes,
 *  test-file changes, reported-file reconciliation, duplicate discoveries,
 *  fresh retractions, unbacked success claims, stall windows and the
 *  rejection counter — is now a recorded fact on a read surface or is gone.
 *  Nothing here is a verdict on the Agent's work: a finding names the machine
 *  fact that contradicts a declaration.
 *
 *  ONE ladder serves both checks, counted on the check's OWN streak:
 *
 *    1st occurrence  -> reject the attempt (same-round retry)
 *    2nd occurrence  -> reject with the escalation notice (fresh invocation;
 *                       `REJECTION_ESCALATION_THRESHOLD` drives the boundary)
 *    3rd occurrence  -> terminate the loop
 *
 *  A clean retry is always accepted: there is no catch-all rejection counter.
 */

import type { VaultEntry } from "./loop-store.js";
import type {
  EnforcementResult,
  MachineObservation,
  SelfEvaluation,
  VerificationFlag,
} from "./protocol.js";
import { makeEnforcementResult, makeVerificationFlag } from "./protocol.js";
import { getPolicy } from "./policy.js";
import { effectiveSuccess } from "./round-outcome.js";

export const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";
export const CHECK_USER_GATE_UNRESOLVED = "user_gate_unresolved";

/** v4.1.4: the stable checklist of round-gate checks. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export const ROUND_GATE_CHECKS = [
  CHECK_REQUIRED_COMMAND_FAILED,
  CHECK_USER_GATE_UNRESOLVED,
] as const;

export type RoundGateCheck = (typeof ROUND_GATE_CHECKS)[number];

/** The ONE actionable instruction per check. The retry prompt renders it
 *  beside the finding; no other surface restates the fix text. */
export const ROUND_GATE_ACTIONS: Readonly<Record<RoundGateCheck, string>> = {
  [CHECK_REQUIRED_COMMAND_FAILED]:
    "Re-run the required verification command and report its actual output; " +
    "do not report success while the evidence contradicts it.",
  [CHECK_USER_GATE_UNRESOLVED]:
    "The round cites a high-risk action without an approved human decision. " +
    "Run loopforge_gate_check, present the approval question, call " +
    "loopforge_gate_resolve after the human decides, and resubmit with the " +
    "approved gate id in evaluation.gate_ids. Do not claim the action is done " +
    "while it is unapproved.",
};

/** The action for a check, or null when the check has none (never widened
 *  into a generic fallback: an unmapped finding is a code defect). */
export function roundGateActionFor(check: string): string | null {
  return (ROUND_GATE_ACTIONS as Record<string, string>)[check] ?? null;
}

/** The escalation sentence: the Agent's last chance to correct course with
 *  human input before the loop is irreversibly stopped. Plain text — it is
 *  rendered inside the retry prompt's one rejection section. */
export const ESCALATION_NOTICE =
  "🆘 Escalation: this check already rejected this round. Before retrying, " +
  "state the machine fact and the attempt already made, ask the human whether " +
  "to continue the current scope, change the operator-owned scope or stop, " +
  "and record the decision in the next evaluation. If the same check rejects " +
  "again, the loop is terminated.";

/** The persisted rejection streak this gate reads. It names the check that
 *  rejected the previous attempt and how many consecutive times it has done
 *  so; a different check starts its own streak. */
export interface RejectionStreak {
  checkId: string | null;
  consecutive: number;
}

export interface RoundGateInput {
  selfEval: SelfEvaluation;
  /** This round's after-phase observations, in capture order. */
  afterEvidence: ReadonlyArray<MachineObservation>;
  /** Gate records (task_type gate_opened / gate_decision) live outside the
   *  round history; the caller passes them in explicitly. */
  gateEntries: VaultEntry[];
  rejectionStreak: RejectionStreak;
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

/** Opt-in round blocking for the gate layer. For every gate id the round
 *  cites (gate_ids), the gate_opened record must exist, must be a USER gate,
 *  and must have an approved gate_decision. Error flags list every failing id
 *  with a reason. Entirely skipped when the feature is disabled. */
function checkUserGateUnresolved(
  selfEval: SelfEvaluation,
  gateEntries: VaultEntry[],
): VerificationFlag | null {
  if (!getPolicy().gate.enabled) return null;
  const cited = (selfEval.gate_ids ?? []).filter((id) => typeof id === "string");
  if (cited.length === 0) return null;

  const opened = new Set<string>();
  const userKind = new Set<string>();
  const approved = new Set<string>();
  for (const entry of gateEntries) {
    if (entry.task_type === "gate_opened" && typeof entry.gate_id === "string") {
      opened.add(entry.gate_id);
      // A gate is only ever opened from a structured GateActionDescriptor;
      // the recorded kind is the classifier.
      if (entry.gate_structured === true && entry.gate_kind === "user") {
        userKind.add(entry.gate_id);
      }
    }
    if (entry.task_type === "gate_decision" && entry.approved === true &&
        typeof entry.gate_id === "string") {
      approved.add(entry.gate_id);
    }
  }

  const failures: string[] = [];
  for (const gateId of cited) {
    if (!opened.has(gateId)) failures.push(`${gateId} (not_found)`);
    else if (!userKind.has(gateId)) failures.push(`${gateId} (not_user_gate)`);
    else if (!approved.has(gateId)) failures.push(`${gateId} (not_approved)`);
  }
  if (failures.length === 0) return null;
  return makeVerificationFlag({
    severity: "error",
    field: "evaluation",
    check: CHECK_USER_GATE_UNRESOLVED,
    detail:
      `The round cites gates without an approved human decision: ` +
      `${failures.join("; ")}. Obtain approval via loopforge_gate_check / ` +
      `loopforge_gate_resolve before claiming the action is done.`,
  });
}

/** Evaluate the round gate. The findings describe the machine facts that
 *  contradicted the declaration; the decision applies the ONE ladder. */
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
  const gateFailure = checkUserGateUnresolved(input.selfEval, input.gateEntries);
  if (gateFailure) findings.push(gateFailure);

  // The decision uses the first check in the stable order that fired.
  const fired = [...ROUND_GATE_CHECKS]
    .map((check) => findings.find((finding) => finding.check === check))
    .find((finding) => finding !== undefined);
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

  const ownStreak = input.rejectionStreak.checkId === fired.check
    ? input.rejectionStreak.consecutive
    : 0;
  if (ownStreak >= 2) {
    return {
      findings,
      decision: makeEnforcementResult({
        action: "terminate",
        reason:
          `${ownStreak + 1} consecutive rejections for the same issue ` +
          `(${fired.check}) without resolution — the agent cannot correct it ` +
          "even after escalation.",
        check: fired.check,
      }),
    };
  }
  return {
    findings,
    decision: makeEnforcementResult({
      action: "reject",
      reason: fired.detail,
      fix_instructions: ownStreak >= 1 ? ESCALATION_NOTICE : "",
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
 *  the reason and its action is the fix, both rendered beside it. Only an
 *  escalation adds a required fix. */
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
