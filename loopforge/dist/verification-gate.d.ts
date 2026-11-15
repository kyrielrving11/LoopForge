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
 * below): evaluation consistency / evidence integrity / plan & contract /
 * progress & recovery. A domain describes a check's semantic job — it never
 * changes run order or verdict aggregation. Round Contract checks are further
 * framed as declaration / execution / closure stages in their doc comments.
 */
import type { VaultEntry } from "./loop-store.js";
import type { GitDeltaState, ObservationDelta } from "./evidence-provider.js";
import type { EntrypointDrift } from "./evidence-provider.js";
import type { SelfEvaluation, VerificationResult } from "./protocol.js";
import { type CommittedRoundView } from "./committed-round.js";
import { type ActiveContractView } from "./round-contract.js";
import { type RoundFacts } from "./round-facts.js";
export declare const CHECK_SUCCESS_WITH_REMAINING_CRITERIA = "success_with_remaining_criteria";
export declare const CHECK_SUCCESS_WITHOUT_VERIFIED_EVIDENCE = "success_without_verified_evidence";
export declare const CHECK_RETROACTIVE_CLAIM_BAD_ROUND = "retroactive_claim_bad_round";
export declare const CHECK_RETROACTIVE_CLAIM_UNVERIFIED = "retroactive_claim_unverified";
export declare const CHECK_DUPLICATE_CONSTRAINT_DISCOVERY = "duplicate_constraint_discovery";
export declare const CHECK_RECURRING_VIOLATION = "recurring_violation";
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
export declare const CHECK_CRITERIA_CLAIMS_UNVERIFIED = "criteria_claims_unverified";
/** v3.8: Contract items claimed met but not machine-verified this round.
 *  The round commits; the debt is surfaced and the enforcement gate's
 *  verification-debt row handles a persistent pattern. */
export declare const CHECK_CONTRACT_ITEMS_UNVERIFIED = "contract_items_unverified";
/** The round's actual git changes include files outside the ACTIVE
 *  contract's declared scope. Warn; v3.8: not waivable by explanation — the
 *  enforcement gate rejects, and repeated drift terminates. */
export declare const CHECK_ROUND_SCOPE_DRIFT = "round_scope_drift";
/** v3.5/v4.0.6: The ACTIVE contract is still open (not completed, not
 *  blocked) while a different contract was proposed WITHOUT `supersedes`.
 *  Error: a different slice is never silently saved and ignored. To replace
 *  the active slice, add `round_contract.supersedes` naming it. */
export declare const CHECK_CONTRACT_PREMATURE = "contract_premature";
/** v4.0.6: A continuing round with contract capability and a successor
 *  available would leave the next round without an active contract. The final
 *  configured round has no successor consumer and is exempt. */
export declare const CHECK_CONTRACT_REQUIRED = "contract_required";
/** v4.0.6: A successor proposal repeats the closed contract's ACCEPTANCE ITEMS
 *  verbatim (only work_item/scope changed). Error: a successor must bring
 *  genuinely new acceptance conditions, or it would re-verify the old slice. */
export declare const CHECK_CONTRACT_SUCCESSOR_UNCHANGED = "contract_successor_unchanged";
/** v3.7.1: A cited gate (evaluation.gate_ids) is not approved. Opt-in:
 *  checked ONLY when policy.gate.enabled — citations are meaningless when
 *  the gate layer is off. Error → enforcement rejects the round. */
export declare const CHECK_USER_GATE_UNRESOLVED = "user_gate_unresolved";
export type VerificationDomain =
/** The declaration is self-consistent (and consistent with committed facts). */
"evaluation_consistency"
/** Machine evidence and the agent's claims about it. */
 | "evidence_integrity"
/** Plan conformance: the Round Contract declaration/execution/closure
 *  checks, scope containment, and cited-gate authorization. (The
 *  intent/sub-goal "plan drift" checks this once named were deleted in
 *  v3.8 — drift is not a machine fact.) */
 | "plan_contract"
/** Workspace restore after an Agent recovery. Machine-side progress enforcement
 *  (the stall evaluator) lives in the enforcement gate, not here. */
 | "progress_recovery";
export declare const CHECK_DOMAIN: Readonly<Record<string, VerificationDomain>>;
/** Normalize a contract scope entry: backslashes → forward slashes, strip
 *  leading "./", trim, strip trailing slashes. "." / "./" / "" normalize to
 *  "" = the repository root (everything is in scope). */
export declare function normalizeScopeEntry(path: string): string;
/** Whether a git-diff file path falls inside any declared scope entry:
 *  exact file match, or the file lives under a declared directory. The ""
 *  entry (repo root) matches everything. Git paths are always workspace-
 *  relative with forward slashes. */
export declare function isFileInScope(file: string, scope: string[]): boolean;
/** Git-diff files outside the declared scope (the round_scope_drift signal). */
export declare function collectOutOfScopeFiles(files: string[], scope: string[]): string[];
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
/** v3.8.3: The round's out-of-scope files — the ONE derivation, shared by the
 *  drift check below and the blocked-waiver test in RoundCoordinator. The two
 *  must agree on the set, or a round could be waived for a drift the gate
 *  still reports (or the reverse).
 *
 *  Git diff files are the machine-authoritative "what actually changed" set.
 *  Empty when there is nothing to compare: no active contract, no declared
 *  scope, or no git observation (cannot observe → fail open). */
export declare function roundDriftFiles(activeContract: ActiveContractView | null, evidenceDeltas: ReadonlyArray<ObservationDelta>): string[] | null;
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
filesReported?: boolean,
/** v4.0.3: the ONE `RoundFacts` bundle the coordinator derived before
 *  verification. When supplied, the gate consumes it instead of deriving
 *  the active contract / item statuses a second time. The fallback exists
 *  for direct library callers and unit tests; it calls the same derivation
 *  function, so there is still exactly one rule. */
facts?: RoundFacts, maxRounds?: number,
/** v4.1.0: the caller's already-decoded branch window. When absent, this
 *  gate decodes once (library/test callers). */
decodedRounds?: ReadonlyArray<CommittedRoundView>): VerificationResult;
//# sourceMappingURL=verification-gate.d.ts.map