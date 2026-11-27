/** The ONE actionable instruction table for verification checks.
 *
 *  It is also the only fix text for a rejection that a finding triggered: the
 *  enforcement rule names the check, and the retry prompt renders this action
 *  beside the finding once. Kept separate from the prompt assembler so the evaluation-field guidance
 *  can quote the same action without depending on a renderer. Keys are the
 *  plain check-name strings (NOT imported from verification-gate.ts — it
 *  already imports loop-compiler, which imports the prompt layer, so
 *  importing back would cycle). Full coverage of every CHECK_* constant is
 *  enforced by a test that iterates the verification-gate module's CHECK_
 *  exports; a new constant can never silently lack an action entry.
 */

export const VERIFICATION_ACTIONS: Readonly<Record<string, string>> = {
  success_with_remaining_criteria:
    "Complete the remaining criteria before declaring outcome=success, or declare partial/failed and report what remains.",
  success_without_verified_evidence:
    "Back the success claim with machine-observable evidence (a passed after-phase command). no_change_reason is honored only when no enabled verification command is configured.",
  duplicate_constraint_discovery:
    "Update the existing constraint entry instead of duplicating it.",
  retract_fresh_constraint:
    "The target was discovered in the previous round. Retraction is resolved against the active Agent-discovered set; the report remains in the committed record.",
  // 3.9.3: the reported-vs-observed fix is spelled out. The committed flag
  // already carries the `unreported` / `unconfirmed` path sets; this is the
  // action that turns the receipt's mismatch into a correct next report.
  evidence_integrity:
    "Report only the net boundary change: add every machine-observed path you omitted, remove every path the machine did not observe, and include deletions.",
  required_command_failed:
    "Re-run the required verification command and report its actual output; do not report success while the evidence contradicts it.",
  verification_entrypoint_modified:
    "Restore each entrypoint file to its round-start state (remove a file created this round), or use recovery/rollback so it is part of the starting state. Re-running on a rewritten entrypoint cannot verify this round; never rewrite the verification script to make it pass.",
  test_files_modified:
    "Re-run the verification command after the test-file changes and report the fresh output.",
  // v3.7.1 — opt-in gate layer: cited gates need an approved human decision
  user_gate_unresolved:
    "The round cites a high-risk action without an approved human decision. Run loopforge_gate_check, present the approval question, call loopforge_gate_resolve after the human decides, and resubmit with the approved gate id in evaluation.gate_ids. Do not claim the action is done while it is unapproved.",
};

/** Fallback for unmapped check names (forward-compat with future checks). */
const VERIFICATION_ACTION_FALLBACK =
  "Re-examine the flagged claim and correct your evaluation before resubmitting.";

export function verificationActionFor(check: string): string {
  return VERIFICATION_ACTIONS[check] ?? VERIFICATION_ACTION_FALLBACK;
}
