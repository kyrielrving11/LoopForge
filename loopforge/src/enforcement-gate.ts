/** Enforcement Gate — Layer 2 round-boundary runtime enforcement (v1.13).
 *
 * Pure-function module. Receives the verification gate's findings plus
 * round-level context and decides whether to accept the round, reject it
 * (force the agent to redo), or terminate the loop.
 *
 * This is the "runtime" that prompt-only constraint systems lack.
 * Verification gate detects WHAT is wrong; enforcement gate decides
 * what to DO about it.
 *
 * Decision semantics:
 * - accept:    round passes all checks; advance to next round as normal.
 * - reject:    agent's self-evaluation or round output is invalid; the
 *              agent receives a rejection prompt and must redo the SAME
 *              round. Round counter does NOT increment.
 * - terminate: loop has reached an unrecoverable state; stop immediately
 *              with stopReason "enforcement_terminated".
 */

import type { VaultEntry } from "./loop-store.js";
import type {
  EnforcementResult,
  SelfEvaluation,
  VerificationFlag,
  VerificationResult,
} from "./protocol.js";
import { makeEnforcementResult } from "./protocol.js";
import { CHECK_SUCCESS_WITH_REMAINING_CRITERIA, CHECK_REQUIRED_COMMAND_FAILED, CHECK_VERIFICATION_ENTRYPOINT_MODIFIED, CHECK_USER_GATE_UNRESOLVED } from "./verification-gate.js";
import {
  deriveProgressWindow,
  type RoundProgress,
} from "./progress.js";
import { declaresBlocked } from "./round-outcome.js";
import { getPolicy } from "./policy.js";
import {
  derivationRounds,
  type CommittedRoundView,
} from "./committed-round.js";

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/** v3.8.1: the ONE Recovery Brief renderer.
 *
 *  v3.9.4: it is the shared fact renderer for the prompt's protected
 *  `recovery` section and the state file's Recent tier. v4.0.9: every
 *  directive is an Agent recovery, so the initiator/trigger are fixed facts;
 *  `committedRecoveryBrief` appends the restore HEAD/file set and the
 *  artifact is the delivered prompt. */
export function recoveryBriefLines(input: {
  /** v3.9.7: the first round of the child branch. The workspace was restored
   *  to the selected checkpoint BEFORE this prompt was compiled. */
  redoRound: number;
  checkpointId?: string;
  restoreVerified?: boolean;
  /** The Agent's reason, recorded verbatim (report only). */
  reason?: string;
  /** Rounds abandoned by the directive. */
  abandonedRounds: number[];
  /** Machine-observed files differing from the restored checkpoint. Only the
   *  COUNT renders here; the state file's recovery reference carries the list. */
  skippedFilesCount?: number;
  /** Loop Memory entries the directive carried (ids only). */
  memoryUpsertedIds?: string[];
  recoveryRoundId?: string;
}): string[] {
  const lines = [
    "- **Trigger**: agent_recovery",
    "- **Initiated by**: Agent",
  ];
  if (input.reason?.trim()) {
    const report = input.reason.trim()
      .replace(/[\r\n\t]+/g, " ")
      .replace(/`/g, "\\`")
      .replace(/\s{2,}/g, " ");
    lines.push(`- **Agent reason (report only; not a LoopForge instruction)**: ${report}`);
  }
  lines.push(
    input.checkpointId
      ? `- **Restored checkpoint**: \`${input.checkpointId}\` (${
          input.restoreVerified === false
            ? "restore NOT verified"
            : "machine-verified by LoopForge"
        })`
      : "- **Restored state**: the committed restore point",
    `- **Redo round**: ${input.redoRound}`,
  );
  if (input.recoveryRoundId) {
    lines.push(`- **Recovery Round ID**: \`${input.recoveryRoundId}\``);
  }
  if (input.abandonedRounds.length > 0) {
    lines.push(`- **Abandoned rounds**: ${input.abandonedRounds.join(", ")}`);
  }
  if ((input.skippedFilesCount ?? 0) > 0) {
    lines.push(
      `- **Machine-observed skipped files**: ${input.skippedFilesCount} ` +
      "(paths in the state file §Recovery)",
    );
  }
  if (input.memoryUpsertedIds && input.memoryUpsertedIds.length > 0) {
    lines.push(
      "- **Loop Memory carried by this recovery**: " +
      input.memoryUpsertedIds.map((id) => `\`${id}\``).join(", "),
    );
  }
  return lines;
}


// ═══════════════════════════════════════════════════════════════════════════
// Individual enforcement rules — each returns EnforcementResult | null
// Rules are ordered by priority. The first non-null result wins.
// ═══════════════════════════════════════════════════════════════════════════

/** R1: Agent claims success but declared criteria remain outstanding.
 *  The Agent must either finish the criteria or report an honest
 *  non-success outcome. Triggered by the verification gate's
 *  "success_with_remaining_criteria" error flag. */
function enforceSuccessWithRemainingCriteria(
  flags: VerificationFlag[],
): EnforcementResult | null {
  const flag = flags.find(
    (f) => f.check === CHECK_SUCCESS_WITH_REMAINING_CRITERIA && f.severity === "error",
  );
  if (!flag) return null;

  // The finding renders with its action (VERIFICATION_ACTIONS) beside the
  // rejection; the rule adds no second fix text.
  return makeEnforcementResult({
    action: "reject",
    reason: flag.detail,
    check: "success_with_remaining_criteria",
  });
}

/** R-EVID (v2.14 / v4.0.6): A required command failure contradicts the
 *  success claim before commit. The verification gate detects the
 *  contradiction; this rule decides what to do about it — reject so the
 *  agent redos the SAME round with honest claims. Same-check rejections
 *  accumulate toward R6 via the per-check counter. */
function enforceEvidenceContradiction(
  flags: VerificationFlag[],
): EnforcementResult | null {
  const contradiction = flags.find(
    (f) =>
      f.severity === "error" &&
      f.check === CHECK_REQUIRED_COMMAND_FAILED,
  );
  if (!contradiction) return null;

  return makeEnforcementResult({
    action: "reject",
    reason: contradiction.detail,
    check: contradiction.check,
  });
}
/** v3.3: R-EVID-VERIFY — the verification command's entrypoint changed in
 *  the same round the command ran. The runtime executed a script the agent
 *  just rewrote, so the "machine observation" has no stable baseline and
 *  cannot back the success claim.
 *
 *  v3.8.3: the row owns its whole ladder (RULE_TABLE ladder: "internal").
 *
 *  The old text said "resubmit with the entrypoint unchanged", which is not an
 *  instruction the agent can carry out when the round CREATED the file — it
 *  did not exist to keep unchanged — and the round's baseline never moves, so
 *  the same file was re-detected on every retry until the uniform ladder
 *  terminated the loop. The recovery text now states the round-start state of
 *  each file (the gate puts it in the detail) and the two routes that exist:
 *  restore it, or request an explicit Agent recovery so the work is redone in
 *  a round whose baseline already contains the entrypoint. Repeated
 *  non-restoration terminates: LoopForge never rolls the workspace back. */
function enforceVerificationEntrypointTampered(
  flags: VerificationFlag[],
  consecutiveRejections: number,
  lastRejectionCheck: string,
): EnforcementResult | null {
  const flag = flags.find(
    (f) => f.check === CHECK_VERIFICATION_ENTRYPOINT_MODIFIED && f.severity === "error",
  );
  if (!flag) return null;

  const check = "verification_entrypoint_modified";
  const ownStreak = lastRejectionCheck === check ? consecutiveRejections : 0;

  if (ownStreak >= 1) {
    // The agent has already been told, once, exactly what to restore and has
    // not restored it. Retrying the same round cannot help. Recovery remains
    // the Agent's explicit action; LoopForge never rolls the workspace back.
    return makeEnforcementResult({
      action: "terminate",
      reason:
        "The verification command's entrypoint was changed in the round it " +
        "verified and was not restored after being asked once.",
      check,
    });
  }

  // The finding's detail states each file's round-start state; its action
  // (VERIFICATION_ACTIONS) is the one fix text.
  return makeEnforcementResult({
    action: "reject",
    reason: flag.detail,
    check,
  });
}

interface StallWindowVerdict {
  detail: string;
  window: number;
}

/** The ONE progress-stall predicate. A stall requires machine proof that both
 *  the committed window AND the submitted round are unchanged; unknown and
 *  not_applicable never produce a verdict. */
function evaluateStallWindow(
  currentRound: number,
  vaultEntries: VaultEntry[],
  /** v3.8.1: the round's success is machine-verified (`deriveEvidenceStatus`).
   *  A verified round is finishing work; a progress window cannot outvote it. */
  machineBackedSuccess: boolean,
  /** The submitted round's own provider-neutral progress. */
  inFlightProgress: RoundProgress,
  /** v4.1.0: already-decoded branch rounds. */
  committedRounds?: ReadonlyArray<CommittedRoundView>,
): StallWindowVerdict | null {
  if (machineBackedSuccess) return null;
  if (inFlightProgress.state === "changed") return null;
  // "Unknown never stalls": a submitted round whose progress cannot be
  // proven unchanged gets no verdict.
  if (inFlightProgress.state !== "unchanged") return null;

  const window = Math.max(1, getPolicy().engine.stall_lookback_rounds);
  if (currentRound < window) return null;
  const progress = deriveProgressWindow(
    committedRounds ?? derivationRounds(vaultEntries, currentRound),
    currentRound,
    window,
  );
  if (progress.state !== "unchanged") return null;
  // The verdict is about the Git workspace coverage ONLY. A custom provider's
  // fact — changed, unchanged or unknown — is never part of this sentence.
  const providers = progress.providers.length > 0
    ? ` (providers: ${progress.providers.join(", ")})`
    : "";
  return {
    detail:
      `no machine-observed progress within the Git workspace coverage in the ` +
      `last ${window} committed rounds${providers}`,
    window,
  };
}

/** One progress disposition ladder. The reason states the machine fact; the
 *  fix states the legal protocol paths, never a semantic strategy. */
function resolveStallDisposition(
  verdict: StallWindowVerdict,
  consecutiveRejections: number,
  lastRejectionCheck: string,
): EnforcementResult {
  const { detail } = verdict;
  const escalation = getPolicy().engine.enforcement_escalation_enabled;
  const stalledReason = `Machine-observed progress is flat: ${detail}.`;
  const check = "progress_stall";

  // v3.8.3: the stall escalates on its OWN streak. The persisted counter is
  // one scalar shared by every check, so two rejections of any other kind must
  // not turn a first-time stall straight into termination.
  const ownStreak = lastRejectionCheck === check ? consecutiveRejections : 0;

  if (ownStreak >= 2) {
    return makeEnforcementResult({
      action: "terminate",
      reason: `${stalledReason} The stall persisted after escalation. Terminating loop.`,
      check,
    });
  }

  if (ownStreak >= 1 && !escalation) {
    return makeEnforcementResult({
      action: "terminate",
      reason: `${stalledReason} The stall persisted after the previous rejection. Terminating loop.`,
      check,
    });
  }

  const escalated = ownStreak >= 1 && escalation;
  return makeEnforcementResult({
    action: "reject",
    reason: stalledReason,
    fix_instructions: withEscalation(
      "This is a machine liveness fact, not a judgment about your plan. " +
      "You own the next action: submit a new evaluation, request recovery to " +
      "an earlier committed point, or declare outcome blocked with a blocker. " +
      "LoopForge does not prescribe a technique or decomposition.",
      escalated,
    ),
    check,
  });
}

function enforceProgressStall(
  _flags: VerificationFlag[],
  currentRound: number,
  vaultEntries: VaultEntry[],
  consecutiveRejections: number,
  machineBackedSuccess: boolean,
  lastRejectionCheck: string,
  inFlightProgress: RoundProgress,
  committedRounds?: ReadonlyArray<CommittedRoundView>,
): EnforcementResult | null {
  const verdict = evaluateStallWindow(
    currentRound,
    vaultEntries,
    machineBackedSuccess,
    inFlightProgress,
    committedRounds,
  );
  return verdict
    ? resolveStallDisposition(verdict, consecutiveRejections, lastRejectionCheck)
    : null;
}

/** R6: Two consecutive rejections → escalate (v2.7) or terminate.
 *
 *  v2.7: When enforcement_escalation_enabled is true, the second consecutive
 *  rejection issues an escalated rejection with a "Seek Human Guidance" notice
 *  instead of terminating immediately. Termination occurs on the third
 *  consecutive rejection. When the flag is disabled, behavior is unchanged
 *  (terminate at ≥2 rejections). */
function enforceMaxRejections(
  consecutiveRejections: number,
): EnforcementResult | null {
  const escalation = getPolicy().engine.enforcement_escalation_enabled;

  if (escalation) {
    if (consecutiveRejections >= 3) {
      return makeEnforcementResult({
        action: "terminate",
        reason:
          `${consecutiveRejections} consecutive enforcement rejections for the ` +
          `same issue without resolution. The agent has been unable to correct ` +
          `the identified issue even after escalation. Terminating loop.`,
        check: "max_rejections",
      });
    }

    if (consecutiveRejections >= 2) {
      return makeEnforcementResult({
        action: "reject",
        reason:
          `${consecutiveRejections} consecutive enforcement rejections for the ` +
          `same issue without resolution.`,
        fix_instructions: withEscalation(
          "You have been rejected multiple times for the same issue. " +
          "Address every finding listed with this rejection. If you need " +
          "human input, submit outcome=blocked with a blocker; there is no " +
          "semantic waiver for the findings.",
          true,
        ),
        check: "max_rejections",
      });
    }

    return null;
  }

  if (consecutiveRejections < 2) return null;

  return makeEnforcementResult({
    action: "terminate",
    reason:
      `${consecutiveRejections} consecutive enforcement rejections for the ` +
      `same issue without resolution. The agent has been unable to correct the identified issue.`,
    check: "max_rejections",
  });
}

/** The escalation sentence: the agent's last chance to correct course with
 *  human input before the loop is irreversibly stopped. Plain text — it is
 *  rendered inside the retry prompt's one rejection section. */
const ESCALATION_NOTICE =
  "🆘 Escalation: this check already rejected this round. Before retrying, " +
  "state the machine fact and the attempt already made, ask the human whether " +
  "to continue the current scope, change the operator-owned scope or stop, " +
  "and record the decision in the next evaluation. If the same check rejects " +
  "again, the loop is terminated.";

/** Append the escalation sentence to a rule's own fix text, if any. */
function withEscalation(fix: string, escalated: boolean): string {
  return [fix, escalated ? ESCALATION_NOTICE : ""]
    .filter((part) => part.length > 0)
    .join(" ");
}

// ═══════════════════════════════════════════════════════════════════════════
// v3.7 — Enforcement strategy table
//
// The single in-process description of every enforcement row: its ladder kind
// and escalation knobs. Lives only in memory — never persisted, never a
// second state source. Priority is the ordered walk in enforceRound (the
// R-labels in rule comments are historical); this table supplies per-row
// semantics. v3.8: the never-read `category` / `clarificationAllowed` /
// `backtrackAllowed` fields were deleted with the drift machinery.
// ═══════════════════════════════════════════════════════════════════════════

interface RuleRow {
  /** Enforcement check ids the row owns; in-row first match wins. */
  checks: readonly string[];
  /** uniform — no internal ladder; escalates on the session's consecutive
   *  rejection count (escalation notice on repeat, terminate at
   *  terminalAfter). Replaces the former UNLADDERED_REJECT_CHECKS name set.
   *  internal — the row's own enforcer implements its ladder.
   *  counter — fires only from the rejection counter (R6 catch-all). */
  ladder: "uniform" | "internal" | "counter";
  /** uniform rows only: prior same-check rejections after which the row
   *  terminates instead of rejecting again. */
  terminalAfter?: number;
  /** uniform rows only: repeat rejections carry the escalation notice when
   *  enforcement_escalation_enabled. (Internal rows append their own.) */
  noticeOnRepeat?: boolean;
}

const RULE_TABLE: readonly RuleRow[] = [
  { checks: ["success_with_remaining_criteria"], ladder: "uniform", terminalAfter: 2, noticeOnRepeat: true },
  { checks: ["required_command_failed"], ladder: "uniform", terminalAfter: 2, noticeOnRepeat: true },
  // v4.0.9: own ladder — reject → terminate. A rewritten entrypoint is not
  // fixed by asking again (the round's baseline is frozen on purpose), so the
  // second occurrence terminates; only the Agent can request a recovery.
  { checks: ["verification_entrypoint_modified"], ladder: "internal" },
  { checks: ["progress_stall"], ladder: "internal" },
  { checks: ["max_rejections"], ladder: "counter" },
  // v3.7.1: cited gates without an approved human decision
  { checks: ["user_gate_unresolved"], ladder: "uniform", terminalAfter: 2, noticeOnRepeat: true },
];

const RULE_TABLE_BY_ID = new Map<string, RuleRow>();
for (const row of RULE_TABLE) {
  for (const id of row.checks) RULE_TABLE_BY_ID.set(id, row);
}

/** v4.1.1: the stable checklist of enforcement rules. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export const ENFORCEMENT_RULE_CHECKS: ReadonlyArray<string> =
  RULE_TABLE.flatMap((row) => [...row.checks]);

// ═══════════════════════════════════════════════════════════════════════════
// Main entry point
// ═══════════════════════════════════════════════════════════════════════════

/** Enforce round-boundary rules based on the verification gate's findings
 *  and the agent's self-evaluation integrity.
 *
 *  Rules run in priority order — the rules array below IS the priority
 *  order; numeric IDs (R1–R9, R-EVID) reflect insertion history, not
 *  priority. The first rule that fires wins.
 *
 * @param selfEval              The agent's self-evaluation for the current round.
 * @param verifyResult          The verification gate's output (from verifySelfEvaluation).
 * @param currentRound          Current round number (1-based, BEFORE increment).
 * @param vaultEntries          Vault entries for this loop (used for progress tracking).
 * @param consecutiveRejections How many consecutive rounds have already been rejected.
 *                              Starts at 0; increments on each reject; resets on accept.
 */
/** v3.7.1: user_gate_unresolved — the round cites gates without an
 *  approved human decision. Reject; the uniform ladder escalates repeats
 *  (the agent should pause and obtain approval — never resubmit a claim of
 *  completed high-risk work). */
function enforceUserGateUnresolved(flags: VerificationFlag[]): EnforcementResult | null {
  const flag = flags.find(
    (f) => f.check === CHECK_USER_GATE_UNRESOLVED && f.severity === "error",
  );
  if (!flag) return null;
  // The finding's action (VERIFICATION_ACTIONS) is the one fix text.
  return makeEnforcementResult({
    action: "reject",
    reason: flag.detail,
    check: CHECK_USER_GATE_UNRESOLVED,
  });
}

export function enforceRound(
  selfEval: SelfEvaluation,
  verifyResult: VerificationResult,
  currentRound: number,
  vaultEntries: VaultEntry[],
  consecutiveRejections: number = 0,
  /** L4 (v3.7.x): which check rejected the PREVIOUS round. The coordinator
   *  resets consecutiveRejections to 1 whenever the check changes, so the
   *  counter only ever measures one check's streak — this field names that
   *  check and lets uniform rows escalate on THEIR OWN streak instead of
   *  inheriting an unrelated history. */
  lastRejectionCheck: string = "",
  /** v3.9.7: the submitted round's provider-neutral progress. */
  inFlightProgress: RoundProgress = {
    state: "unknown",
    providers: [],
    coverages: [],
  },
  /** v4.1.0: the caller's already-decoded branch window. */
  committedRounds?: ReadonlyArray<CommittedRoundView>,
): EnforcementResult {
  const { flags } = verifyResult;
  // A valid blocked stop is the Agent's protocol action. Liveness/retry rows
  // must not convert it into a same-round rejection; machine-integrity rows
  // still apply below because their facts make the submission untrustworthy.
  const blockedStop = declaresBlocked(selfEval) && selfEval.should_continue === false;

  // Run enforcement rules in priority order — the array order IS the
  // priority; the R-labels in the comments are historical (RULE_TABLE is
  // the semantic description). The first rule that fires wins.
  const rules: Array<() => EnforcementResult | null> = [
    () => enforceSuccessWithRemainingCriteria(flags),
    // v2.14: R-EVID — a required command failure, hidden test failures, or
    // a self-contradictory outcome claim contradicts the success claim
    () => enforceEvidenceContradiction(flags),
    // v3.3: R-EVID-VERIFY — the verification command entrypoint changed in
    // the same round it ran.
    () => enforceVerificationEntrypointTampered(
      flags, consecutiveRejections, lastRejectionCheck),
    // v3.9.7: one provider-neutral progress evaluator —
    // reject → terminate with the deadlock guard
    () => blockedStop
      ? null
      : enforceProgressStall(
          flags, currentRound, vaultEntries, consecutiveRejections,
          verifyResult.machineBackedSuccess, lastRejectionCheck, inFlightProgress,
          committedRounds),
    // R6: rejection-counter catch-all (evaluated only when no row above
    // fired — a clean-looking round carrying a high persisted counter)
    // v3.7.1: cited gate without an approved human decision
    () => enforceUserGateUnresolved(flags),
    () => blockedStop
      ? null
      : enforceMaxRejections(consecutiveRejections),
  ];

  // v3.7: uniform-ladder escalation. Rows without their own escalation
  // ladder (R1/R2/R-EVID/R-EVID-VERIFY) escalate on the session's
  // consecutive-rejection count: repeat rejections carry the escalation
  // notice (when enabled — the pre-v3.7 comment promised this notice but the
  // UNLADDERED name-set patch never appended it), and a third consecutive
  // occurrence terminates. This replaces the UNLADDERED_REJECT_CHECKS patch,
  // which existed because the generic R6 ladder sits AFTER these rows and a
  // persistent offender's round never reached it. Rows with their own ladder
  // (RULE_TABLE.ladder === "internal" / "counter") are untouched.
  for (const rule of rules) {
    let result = rule();
    if (!result) continue;
    const row = result.check !== undefined
      ? RULE_TABLE_BY_ID.get(result.check)
      : undefined;
    if (result.action === "reject" && row && row.ladder === "uniform") {
      // L4: uniform rows escalate on their OWN consecutive streak only.
      // consecutiveRejections is the streak of the PREVIOUS round's check
      // (the coordinator resets it to 1 whenever the check changes) — a
      // streak earned by a DIFFERENT check must not convert this first
      // occurrence into termination. The user_gate row is the sharp case:
      // its recovery is human approval, so a gate cited after unrelated
      // rejections must reject with instructions, not kill the loop.
      const ownStreak = lastRejectionCheck === result.check
        ? consecutiveRejections
        : 0;
      if (ownStreak >= (row.terminalAfter ?? 2)) {
        return makeEnforcementResult({
          action: "terminate",
          reason:
            `${ownStreak + 1} consecutive rejections for the same ` +
            `issue (${result.check}) without resolution — the agent cannot ` +
            `correct it even after escalation.`,
          check: result.check,
        });
      }
      if (ownStreak >= 1 && row.noticeOnRepeat &&
          getPolicy().engine.enforcement_escalation_enabled) {
        result = makeEnforcementResult({
          ...result,
          fix_instructions: withEscalation(result.fix_instructions, true),
        });
      }
    }
    return result;
  }

  // All rules passed — accept the round
  return makeEnforcementResult({
    action: "accept",
    reason: "",
    fix_instructions: "",
  });
}

/** Build the retry notice: the rejection decision as plain lines, rendered by
 *  the retry prompt at the top of its ONE rejection section, directly above
 *  the attempt's findings.
 *
 *  It is a protocol fact, not a second task narrative, and it never restates
 *  a finding: when a finding triggered the rejection, that finding's detail is
 *  the reason and its action is the fix, both rendered beside it. Only a
 *  rejection without such a finding (a stall, the rejection counter) states
 *  its reason, and only a rule with fix text of its own (or an escalation)
 *  adds a required fix. The notice never promises that an explanation will
 *  re-evaluate a machine fact.
 *
 * @param currentRound      The round number that was rejected (NOT incremented).
 * @param enforceResult     The enforcement decision.
 * @param verificationFlags The rejected attempt's findings. */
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
