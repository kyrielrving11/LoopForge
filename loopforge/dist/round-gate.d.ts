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
import type { EnforcementResult, MachineObservation, SelfEvaluation, VerificationFlag } from "./protocol.js";
export declare const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";
export declare const CHECK_USER_GATE_UNRESOLVED = "user_gate_unresolved";
/** v4.1.4: the stable checklist of round-gate checks. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export declare const ROUND_GATE_CHECKS: readonly ["required_command_failed", "user_gate_unresolved"];
export type RoundGateCheck = (typeof ROUND_GATE_CHECKS)[number];
/** The ONE actionable instruction per check. The retry prompt renders it
 *  beside the finding; no other surface restates the fix text. */
export declare const ROUND_GATE_ACTIONS: Readonly<Record<RoundGateCheck, string>>;
/** The action for a check, or null when the check has none (never widened
 *  into a generic fallback: an unmapped finding is a code defect). */
export declare function roundGateActionFor(check: string): string | null;
/** The escalation sentence: the Agent's last chance to correct course with
 *  human input before the loop is irreversibly stopped. Plain text — it is
 *  rendered inside the retry prompt's one rejection section. */
export declare const ESCALATION_NOTICE: string;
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
/** Evaluate the round gate. The findings describe the machine facts that
 *  contradicted the declaration; the decision applies the ONE ladder. */
export declare function evaluateRoundGate(input: RoundGateInput): {
    findings: VerificationFlag[];
    decision: EnforcementResult;
};
/** Build the retry notice: the rejection decision as plain lines, rendered by
 *  the retry prompt at the top of its ONE rejection section, directly above
 *  the attempt's findings.
 *
 *  It is a protocol fact, not a second task narrative, and it never restates
 *  a finding: when a finding triggered the rejection, that finding's detail is
 *  the reason and its action is the fix, both rendered beside it. Only an
 *  escalation adds a required fix. */
export declare function buildRejectionPrompt(currentRound: number, enforceResult: EnforcementResult, verificationFlags?: ReadonlyArray<VerificationFlag>): string;
//# sourceMappingURL=round-gate.d.ts.map