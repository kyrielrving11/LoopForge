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
import type { EnforcementResult, MachineObservation, SelfEvaluation, VerificationFlag } from "./protocol.js";
export declare const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";
/** v4.1.5: the stable checklist of round-gate checks. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export declare const ROUND_GATE_CHECKS: readonly ["required_command_failed"];
export type RoundGateCheck = (typeof ROUND_GATE_CHECKS)[number];
/** The ONE actionable instruction per check. The retry prompt renders it
 *  beside the finding; no other surface restates the fix text. */
export declare const ROUND_GATE_ACTIONS: Readonly<Record<RoundGateCheck, string>>;
/** The action for a check, or null when the check has none (never widened
 *  into a generic fallback: an unmapped finding is a code defect). */
export declare function roundGateActionFor(check: string): string | null;
/** The escalation sentence rendered on a successive rejection. It replaces
 *  the old automatic-termination threat: a repeated machine fact is a reason
 *  to seek external input, not a reason for LoopForge to stop the loop. */
export declare const ESCALATION_NOTICE: string;
export interface RoundGateInput {
    selfEval: SelfEvaluation;
    /** This round's after-phase observations, in capture order. */
    afterEvidence: ReadonlyArray<MachineObservation>;
    /** The attempt being evaluated, one-based. It selects the escalation
     *  notice; it never decides termination. */
    attempt: number;
}
/** Evaluate the round gate. A finding describes the machine fact that
 *  contradicted the declaration; every finding is retryable and nothing
 *  automatically terminates the loop. */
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
 *  the reason and its action is the fix, both rendered beside it. */
export declare function buildRejectionPrompt(currentRound: number, enforceResult: EnforcementResult, verificationFlags?: ReadonlyArray<VerificationFlag>): string;
//# sourceMappingURL=round-gate.d.ts.map