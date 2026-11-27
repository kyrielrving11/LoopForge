/** Verification Gate — Layer 1 cross-round consistency checks.
 *
 * Pure-function module. Validates an agent's SelfEvaluation against the
 * loop's own lineage before it enters the compiler.
 *
 * Verdict semantics:
 * - trusted:      all checks passed; flags are informational only.
 * - suspect:      one or more warn-level flags; flags become warnings in
 *                 the next prompt so the agent can clarify.
 * - contradicted: one or more error-level flags; the success flag for
 *                 this round is excluded from the success trend (NOT
 *                 modified). Flags become hard constraints — the agent
 *                 must respond in the next round.
 *
 * v3.7: every check belongs to one of four verification domains (CHECK_DOMAIN
 * below): evaluation consistency / evidence integrity / governance /
 * progress & recovery. A domain describes a check's semantic job — it never
 * changes run order or verdict aggregation.
 */
import type { VaultEntry } from "./loop-store.js";
import type { GitDeltaState, ObservationDelta } from "./evidence-provider.js";
import type { EntrypointDrift } from "./evidence-provider.js";
import type { SelfEvaluation, VerificationResult } from "./protocol.js";
import { type CommittedRoundView } from "./committed-round.js";
export declare const CHECK_SUCCESS_WITH_REMAINING_CRITERIA = "success_with_remaining_criteria";
export declare const CHECK_SUCCESS_WITHOUT_VERIFIED_EVIDENCE = "success_without_verified_evidence";
export declare const CHECK_DUPLICATE_CONSTRAINT_DISCOVERY = "duplicate_constraint_discovery";
export declare const CHECK_RETRACT_FRESH_CONSTRAINT = "retract_fresh_constraint";
export declare const CHECK_EVIDENCE_INTEGRITY = "evidence_integrity";
export declare const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";
/** v3.3: Verification domain integrity — a command entrypoint (run-tests.sh,
 *  package.json, …) changed in the same round the command ran. The runtime
 *  executed a script the agent just rewrote, so the observation has no
 *  stable baseline: error. Test-file changes are normal dev activity (TDD):
 *  warn-only, see CHECK_TEST_FILES_MODIFIED. */
export declare const CHECK_VERIFICATION_ENTRYPOINT_MODIFIED = "verification_entrypoint_modified";
/** v3.3: Test files changed in the same round a verification command passed.
 *  Warn-only — the command result stays usable. */
export declare const CHECK_TEST_FILES_MODIFIED = "test_files_modified";
/** v3.7.1: A cited gate (evaluation.gate_ids) is not approved. Opt-in:
 *  checked ONLY when policy.gate.enabled — citations are meaningless when
 *  the gate layer is off. Error → enforcement rejects the round. */
export declare const CHECK_USER_GATE_UNRESOLVED = "user_gate_unresolved";
export type VerificationDomain =
/** The declaration is self-consistent (and consistent with committed facts). */
"evaluation_consistency"
/** Machine evidence and the agent's claims about it. */
 | "evidence_integrity"
/** Opt-in gate-layer governance (cited-gate authorization). */
 | "governance"
/** Workspace restore after an Agent recovery. Machine-side progress enforcement
 *  (the stall evaluator) lives in the enforcement gate, not here. */
 | "progress_recovery";
export declare const CHECK_DOMAIN: Readonly<Record<string, VerificationDomain>>;
export interface EvidenceStatus {
    /** Whether this round produced a machine-verified observation. */
    providerStatus: "verified" | "unavailable" | "absent";
    /** Applicability vs observability of the Git change set. */
    gitChangeState: GitDeltaState["state"];
    /** A passed after-phase command snapshot exists. */
    commandVerified: boolean;
}
/** v3.2: Derive the machine-verification status of a round. The verification
 *  capability is modeled explicitly (verified / unavailable / absent) instead
 *  of letting evidence-dependent checks silently disappear when snapshots are
 *  missing — the fix for the "weakest when it matters most" gap. */
export declare function deriveEvidenceStatus(selfEval: SelfEvaluation, evidenceDeltas: ReadonlyArray<ObservationDelta>,
/** v4.1.0: the round-start entrypoint baseline drift. A passed command whose
 *  entrypoint was rewritten is not a machine observation, even when Git
 *  cannot see the file (gitignored workspace CLIs). */
drifted?: ReadonlySet<string>): EvidenceStatus;
/** Verify a SelfEvaluation against the loop's cross-round lineage.
 *
 *  @param selfEval      The agent's self-evaluation for the current round.
 *  @param currentRound  The current round number (1-based).
 *  @param evidenceDeltas The derived per-provider before→after deltas.
 *                       Evidence checks read `after`; file checks read
 *                       `changedFiles`. Defaults to an empty array. */
export declare function verifySelfEvaluation(selfEval: SelfEvaluation, currentRound: number, vaultEntries: VaultEntry[], prevSelfEval?: SelfEvaluation | null, evidenceDeltas?: ReadonlyArray<ObservationDelta>,
/** v3.7.1: gate records (task_type gate_opened / gate_decision) live
 *  outside the round prefix — the caller passes them in explicitly. */
/** v3.7.1: gate records (task_type gate_opened / gate_decision) live
 *  outside the round prefix — the caller passes them in explicitly. */
gateEntries?: VaultEntry[],
/** v3.8.3: entrypoint files that no longer match the trusted round-start
 *  baseline. Derived by the caller (it needs the in-flight trust map and
 *  filesystem access); this function stays a pure function of its inputs. */
entrypointDrift?: EntrypointDrift[],
/** v3.9.4: whether the raw submission attempted
 *  `execution_report.files_changed` (from the persisted submittedFields
 *  manifest). Undefined falls back to "an execution report exists". */
filesReported?: boolean, maxRounds?: number,
/** v4.1.0: the caller's already-decoded branch window. When absent, this
 *  gate decodes once (library/test callers). */
decodedRounds?: ReadonlyArray<CommittedRoundView>): VerificationResult;
//# sourceMappingURL=verification-gate.d.ts.map