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
import type { EnforcementResult, SelfEvaluation, VerificationFlag, VerificationResult } from "./protocol.js";
import { type RoundProgress } from "./progress.js";
import { type CommittedRoundView } from "./committed-round.js";
/** v3.8.1: the ONE Recovery Brief renderer.
 *
 *  v3.9.4: it is the shared fact renderer for the prompt's protected
 *  `recovery` section and the state file's Recent tier. v4.0.9: every
 *  directive is an Agent recovery, so the initiator/trigger are fixed facts;
 *  `committedRecoveryBrief` appends the restore HEAD/file set and the
 *  artifact is the delivered prompt. */
export declare function recoveryBriefLines(input: {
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
}): string[];
/** v4.1.1: the stable checklist of enforcement rules. Tests pin this list so
 *  the rule set can only shrink or be restated deliberately. */
export declare const ENFORCEMENT_RULE_CHECKS: ReadonlyArray<string>;
export declare function enforceRound(selfEval: SelfEvaluation, verifyResult: VerificationResult, currentRound: number, vaultEntries: VaultEntry[], consecutiveRejections?: number,
/** L4 (v3.7.x): which check rejected the PREVIOUS round. The coordinator
 *  resets consecutiveRejections to 1 whenever the check changes, so the
 *  counter only ever measures one check's streak — this field names that
 *  check and lets uniform rows escalate on THEIR OWN streak instead of
 *  inheriting an unrelated history. */
lastRejectionCheck?: string,
/** v3.9.7: the submitted round's provider-neutral progress. */
inFlightProgress?: RoundProgress,
/** v4.1.0: the caller's already-decoded branch window. */
committedRounds?: ReadonlyArray<CommittedRoundView>): EnforcementResult;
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
export declare function buildRejectionPrompt(currentRound: number, enforceResult: EnforcementResult, verificationFlags?: ReadonlyArray<VerificationFlag>): string;
//# sourceMappingURL=enforcement-gate.d.ts.map