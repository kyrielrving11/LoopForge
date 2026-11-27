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
import type { MachineObservation } from "./protocol.js";
import type { GitDeltaState, ObservationDelta } from "./evidence-provider.js";
import { afterObservations, gitDeltaState } from "./evidence-provider.js";
import { deriveFilesReconciliation } from "./files-reconciliation.js";
import { isPassedAfterObservation } from "./evidence-provider.js";
import type { EntrypointDrift } from "./evidence-provider.js";
import { deriveConfiguredCapability, getPolicy, isVerificationConfigured } from "./policy.js";
import type {
  ExecutionReport,
  SelfEvaluation,
  VerificationFlag,
  VerificationResult,
} from "./protocol.js";
import { makeVerificationFlag, makeVerificationResult } from "./protocol.js";
import {
  isRecord,
  deriveConstraintId,
  deriveCriterionId,
  isCriterionId,
  normalizeText,
} from "./token-utils.js";
import {
  derivationRounds,
  type CommittedRoundView,
} from "./committed-round.js";
import { claimedRemainingCriteria, effectiveSuccess } from "./self-eval.js";
import { declaresBlocked } from "./round-outcome.js";

// ═══════════════════════════════════════════════════════════════════════════
// v2.12: Check-name constants — single source of truth so the enforcement
// gate and audit can reference checks without string-literal drift.
//
// v3.7: every check belongs to one of four verification domains (CHECK_DOMAIN
// below). The flag set was converged from 27 to 24:
// - progress_regression removed — self-report-only decoration; machine-side
//   progress policing lives in the enforcement gate's progress stall row.
// - empty_change_with_passing removed — success without machine backing is
//   already covered by the success-evidence arms below.
// - success_claim_conflict merged into outcome_success_contradiction.
// ═══════════════════════════════════════════════════════════════════════════

export const CHECK_SUCCESS_WITH_REMAINING_CRITERIA = "success_with_remaining_criteria";
export const CHECK_SUCCESS_WITHOUT_VERIFIED_EVIDENCE = "success_without_verified_evidence";
export const CHECK_DUPLICATE_CONSTRAINT_DISCOVERY = "duplicate_constraint_discovery";
export const CHECK_RECURRING_VIOLATION = "recurring_violation";
export const CHECK_RETRACT_FRESH_CONSTRAINT = "retract_fresh_constraint";
export const CHECK_EVIDENCE_INTEGRITY = "evidence_integrity";
export const CHECK_REQUIRED_COMMAND_FAILED = "required_command_failed";
/** v3.3: Verification domain integrity — a command entrypoint (run-tests.sh,
 *  package.json, …) changed in the same round the command ran. The runtime
 *  executed a script the agent just rewrote, so the observation has no
 *  stable baseline: error. Test-file changes are normal dev activity (TDD):
 *  warn-only, see CHECK_TEST_FILES_MODIFIED. */
export const CHECK_VERIFICATION_ENTRYPOINT_MODIFIED = "verification_entrypoint_modified";
/** v3.3: Test files changed in the same round a verification command passed.
 *  Warn-only — the command result stays usable. */
export const CHECK_TEST_FILES_MODIFIED = "test_files_modified";
/** v3.7.1: A cited gate (evaluation.gate_ids) is not approved. Opt-in:
 *  checked ONLY when policy.gate.enabled — citations are meaningless when
 *  the gate layer is off. Error → enforcement rejects the round. */
export const CHECK_USER_GATE_UNRESOLVED = "user_gate_unresolved";

// ═══════════════════════════════════════════════════════════════════════════
// v3.7: Four-domain membership map — the single source for docs, tests, and
// any consumer that needs the domain of a check id. Grouping is semantic
// only: run order and verdict aggregation live in verifySelfEvaluation.
// ═══════════════════════════════════════════════════════════════════════════

export type VerificationDomain =
  /** The declaration is self-consistent (and consistent with committed facts). */
  | "evaluation_consistency"
  /** Machine evidence and the agent's claims about it. */
  | "evidence_integrity"
  /** Opt-in gate-layer governance (cited-gate authorization). */
  | "governance"
  /** Workspace restore after an Agent recovery. Machine-side progress enforcement
   *  (the stall evaluator) lives in the enforcement gate, not here. */
  | "progress_recovery";

export const CHECK_DOMAIN: Readonly<Record<string, VerificationDomain>> = {
  // ── evaluation_consistency ────────────────────────────────────────────────
  [CHECK_SUCCESS_WITH_REMAINING_CRITERIA]: "evaluation_consistency",
  [CHECK_DUPLICATE_CONSTRAINT_DISCOVERY]: "evaluation_consistency",
  [CHECK_RECURRING_VIOLATION]: "evaluation_consistency",
  [CHECK_RETRACT_FRESH_CONSTRAINT]: "evaluation_consistency",
  // ── evidence_integrity ────────────────────────────────────────────────────
  [CHECK_SUCCESS_WITHOUT_VERIFIED_EVIDENCE]: "evidence_integrity",
  [CHECK_EVIDENCE_INTEGRITY]: "evidence_integrity",
  [CHECK_REQUIRED_COMMAND_FAILED]: "evidence_integrity",
  [CHECK_VERIFICATION_ENTRYPOINT_MODIFIED]: "evidence_integrity",
  [CHECK_TEST_FILES_MODIFIED]: "evidence_integrity",
  // ── governance ───────────────────────────────────────────────────────────
  // v3.7.1: cited-gate authorization conformance (opt-in blocking layer).
  [CHECK_USER_GATE_UNRESOLVED]: "governance",
  // ── progress_recovery ─────────────────────────────────────────────────────
};

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════


// v3.2: Runtime evidence status — the machine-verification capability model.
// Derived from the already-collected provider deltas plus the agent's own
// claims; the agent supplies NO new fields.
// ═══════════════════════════════════════════════════════════════════════════

export interface EvidenceStatus {
  /** Whether this round produced a machine-verified observation. */
  providerStatus: "verified" | "unavailable" | "absent";
  /** Applicability vs observability of the Git change set. */
  gitChangeState: GitDeltaState["state"];
  /** A passed after-phase command snapshot exists. */
  commandVerified: boolean;
}

/** v3.3: Detect verification-domain tampering for a command observation.
 *  entrypointModified — a workspace file the command depends on changed this
 *  round: the runtime executed a script the agent just rewrote, so the
 *  "machine observation" has no stable baseline. testFilesModified — the
 *  round changed test files (isTestFile): normal in TDD, so warn-only; the
 *  command result stays usable. Pure derivation — no fs access.
 *
 *  v3.8.3: two arms, unioned.
 *  - `drifted` comes from the trusted round-start baseline captured when the
 *    round was prepared (`captureEntrypointTrust`). It is absolute — current
 *    content vs round-start content — so it survives a re-derived baseline
 *    and sees entrypoints git cannot (gitignored files are in no git diff).
 *  - the git-delta arm is unchanged.
 *  The drift arm does not depend on git: when the baseline exists the fact is
 *  observable, and failing open on an observable fact is not fail-open, it is
 *  a hole. */
function commandTampered(
  observation: MachineObservation,
  git: GitDeltaState,
  drifted: ReadonlySet<string>,
): { entrypointModified: boolean; testFilesModified: boolean } {
  const entrypoints = observation.kind === "command"
    ? observation.data.entrypointFiles ?? []
    : [];
  // The absolute entrypoint-trust arm always runs; the Git arm runs only when
  // the change set is observed. An unknown boundary is not an empty one.
  const gitFiles = git.state === "observed" ? git.changedFiles : null;
  const entrypointModified = entrypoints.some(
    (file) => drifted.has(file) || (gitFiles?.has(file) ?? false),
  );
  const testFilesModified = git.state === "observed"
    ? [...git.changedFiles].some((file) => isTestFile(file))
    : false;
  return { entrypointModified, testFilesModified };
}

/** v3.8: The single machine-backed predicate lives in evidence-provider.ts.
 *  This wrapper resolves the round's Git state once for a collection. */
function passedAfterCommand(
  deltas: ReadonlyArray<ObservationDelta>,
  drifted: ReadonlySet<string>,
): MachineObservation | null {
  const git = gitDeltaState(deltas);
  return afterObservations(deltas)
    .find((observation) => isPassedAfterObservation(observation, git, drifted)) ?? null;
}

/** v3.2: Derive the machine-verification status of a round. The verification
 *  capability is modeled explicitly (verified / unavailable / absent) instead
 *  of letting evidence-dependent checks silently disappear when snapshots are
 *  missing — the fix for the "weakest when it matters most" gap. */
export function deriveEvidenceStatus(
  selfEval: SelfEvaluation,
  evidenceDeltas: ReadonlyArray<ObservationDelta>,
  /** v4.1.0: the round-start entrypoint baseline drift. A passed command whose
   *  entrypoint was rewritten is not a machine observation, even when Git
   *  cannot see the file (gitignored workspace CLIs). */
  drifted: ReadonlySet<string> = new Set(),
): EvidenceStatus {
  const git = gitDeltaState(evidenceDeltas);
  const command = passedAfterCommand(evidenceDeltas, drifted);
  const commandVerified = command !== null;

  // v3.3: git observation alone is no longer "verified" — the machine seeing
  // file changes is not the machine verifying success. Only a passed
  // after-phase command (observed by the runtime itself) upgrades a round.
  // Any other delta presence is "unavailable": the machine saw activity
  // (or nothing at all this round) but could not verify the success claim,
  // so R8 warns and trust drops (v3.6: merged success_unverified semantics).
  const providerStatus: EvidenceStatus["providerStatus"] = evidenceDeltas.length === 0
    ? "absent"
    : commandVerified
      ? "verified"
      : "unavailable";

  return {
    providerStatus,
    gitChangeState: git.state,
    commandVerified,
  };
}

/** Whether a changed path looks like a test file. */
function isTestFile(path: string): boolean {
  return /\.(test|spec)\.[a-z0-9]+$/i.test(path) ||
    /(^|[\/])tests?[\/]/i.test(path) ||
    /_test\.[a-z0-9]+$/i.test(path);
}

// ═══════════════════════════════════════════════════════════════════════════
// Individual checks — each returns a VerificationFlag or null
// ═══════════════════════════════════════════════════════════════════════════

function checkSuccessWithRemainingCriteria(
  selfEval: SelfEvaluation,
): VerificationFlag | null {
  if (!effectiveSuccess(selfEval)) return null;

  const remaining = claimedRemainingCriteria(selfEval.execution_report);
  if (remaining.length === 0) return null;

  return makeVerificationFlag({
    severity: "error",
    field: "outcome",
    check: CHECK_SUCCESS_WITH_REMAINING_CRITERIA,
    detail:
      `outcome=success but ${remaining.length} criteria remain unmet: ` +
      remaining.slice(0, 3).join("; "),
  });
}
function checkSuccessWithoutVerifiedEvidence(
  selfEval: SelfEvaluation,
  status: EvidenceStatus,
): VerificationFlag | null {
  if (!effectiveSuccess(selfEval)) return null;

  // v3.9.1: report-coverage arm. A missing/empty execution_report is a
  // REPORTING GAP, never an acceptance gate: 3.9.1 does not reject a round
  // because an optional field was not filled. The machine-evidence arm below
  // remains the verification fact, and the warn still keeps success out of
  // the success trajectory (shouldPushSuccess keys on this check).
  const ev = selfEval.execution_report;
  if (!ev) {
    return makeVerificationFlag({
      severity: "warn",
      field: "outcome",
      check: CHECK_SUCCESS_WITHOUT_VERIFIED_EVIDENCE,
      detail: "outcome=success but no execution_report was provided. The report " +
        "is expected but missing; this is a reporting gap, not by itself a " +
        "rejection. No machine evidence backs the claim.",
    });
  }

  // Claims arm (v3.6).
  if (status.providerStatus === "verified") return null;
  // M2 (v3.7.x): the no_change_reason escape is only honest when machine
  // verification was STRUCTURALLY impossible. With an enabled verification
  // command configured, the runtime had a machine-verifiable path for this
  // round — a declared reason cannot waive it (that would let an agent
  // dodge the configured verification by writing a sentence, even while git
  // observed real file changes). Verification-less policies (the default:
  // commands: []) keep the escape: there is genuinely nothing to run.
  // v4.1.1: the ONE predicate (enabled + after-capable), shared with the
  // hashed capability and the persisted posture fact.
  const verificationConfigured = isVerificationConfigured();
  const noChange = !verificationConfigured &&
    typeof selfEval.no_change_reason === "string" &&
    selfEval.no_change_reason.trim().length > 0;
  // v3.8: an unbacked success claim is "机器观察不足", not a contradiction —
  // the round COMMITS with the claim recorded as insufficient, and the
  // success stays out of the success trajectory (shouldPushSuccess keys on
  // this warn). The bounded verification-debt row is what eventually acts on
  // a persistent pattern. `no_change_reason` stays info, and only works when
  // machine verification was structurally impossible (no enabled command).
  // A success claim with NO execution_report at all is the other arm and is
  // also a warn: report coverage never decides acceptance.
  const severity: VerificationFlag["severity"] = noChange ? "info" : "warn";
  return makeVerificationFlag({
    severity,
    field: "outcome",
    check: CHECK_SUCCESS_WITHOUT_VERIFIED_EVIDENCE,
    detail: noChange
      ? "success with zero verified claims (no_change_reason declared)"
      : `success declared but no machine-verified observation this round (providerStatus: ${status.providerStatus})`,
  });
}

function checkDuplicateConstraintDiscovery(
  selfEval: SelfEvaluation,
  prevSelfEval: SelfEvaluation | null,
  olderViolations: string[],
): VerificationFlag | null {
  const discovered = selfEval.discovered_constraints;
  if (!discovered || discovered.length === 0) return null;

  // Collect all previously-known constraints
  const known = new Set<string>();
  for (const v of olderViolations) known.add(normalizeText(v));

  if (prevSelfEval) {
    for (const d of prevSelfEval.discovered_constraints ?? []) {
      known.add(normalizeText(d));
    }
    // Also treat previous violations as implicitly discovered
    for (const v of prevSelfEval.constraint_violations) {
      known.add(normalizeText(v));
    }
  }

  for (const d of discovered) {
    if (known.has(normalizeText(d))) {
      return makeVerificationFlag({
        severity: "warn",
        field: "discovered_constraints",
        check: CHECK_DUPLICATE_CONSTRAINT_DISCOVERY,
        detail: `Constraint "${d}" was already known from a previous round`,
      });
    }
  }

  return null;
}

function checkRecurringViolation(
  selfEval: SelfEvaluation,
  prevSelfEval: SelfEvaluation | null,
  committedRounds: ReadonlyArray<CommittedRoundView>,
  currentRound: number,
): VerificationFlag | null {
  const currViols = selfEval.constraint_violations;
  if (!currViols || currViols.length === 0) return null;

  // Build the violation history: [round N-2, round N-1, round N]
  const violationsByRound: string[][] = [];

  // Round N-2 violations come from the committed round's own evaluation.
  if (currentRound >= 3) {
    const nMinus2 = committedRounds.find(
      (view) => view.round === currentRound - 2,
    );
    const viols = nMinus2?.constraintViolations ?? [];
    if (viols.length) {
      violationsByRound.push(viols.map((v) => normalizeText(v)));
    }
  }

  // Round N-1 violations from prevSelfEval
  if (prevSelfEval) {
    const prevViols = prevSelfEval.constraint_violations;
    violationsByRound.push(prevViols.map((v) => normalizeText(v)));
  }

  // Round N violations from current selfEval
  violationsByRound.push(currViols.map((v) => normalizeText(v)));

  // Need at least 3 rounds of data
  if (violationsByRound.length < 3) return null;

  // Check each current violation against the previous 2 rounds
  const [rNMinus2, rNMinus1, rN] = violationsByRound.slice(-3);
  for (const v of rN) {
    if (rNMinus1.includes(v) && rNMinus2.includes(v)) {
      return makeVerificationFlag({
        severity: "error",
        field: "constraint_violations",
        check: CHECK_RECURRING_VIOLATION,
        detail:
          `Constraint violation "${v}" has appeared in 3 consecutive rounds ` +
          `(rounds ${currentRound - 2}–${currentRound}) without resolution`,
      });
    }
  }

  return null;
}

function checkRetractFreshConstraint(
  selfEval: SelfEvaluation,
  prevSelfEval: SelfEvaluation | null,
  currentRound: number,
): VerificationFlag | null {
  const retracted = selfEval.retracted_constraints;
  if (!retracted || retracted.length === 0) return null;
  if (!prevSelfEval) return null;

  const discoveries = prevSelfEval.discovered_constraints ?? [];
  const lastRoundDiscoveries = new Set(
    discoveries.map((discovery) => normalizeText(discovery)),
  );
  const discoveryIds = new Set(
    discoveries.map((discovery) => deriveConstraintId(discovery)),
  );

  for (const r of retracted) {
    if (lastRoundDiscoveries.has(normalizeText(r)) || discoveryIds.has(r)) {
      return makeVerificationFlag({
        severity: "warn",
        field: "retracted_constraints",
        check: CHECK_RETRACT_FRESH_CONSTRAINT,
        detail:
          `Retracting constraint "${r}" that was just discovered in round ` +
          `${currentRound - 1} — may indicate rapid flip-flopping`,
      });
    }
  }

  return null;
}

/** v1.18: Cross-validate agent-reported files_changed against git evidence
 *  from the configured evidence providers (MachineObservation array). */
function checkEvidenceIntegrity(
  selfEval: SelfEvaluation,
  evidenceDeltas: ReadonlyArray<ObservationDelta>,
  /** v3.9.4: whether the raw submission named
   *  `execution_report.files_changed`. The receipt uses the SAME manifest, so
   *  the two projections can never disagree about an omitted report. */
  filesReported: boolean,
): VerificationFlag | null {
  const reconciliation = deriveFilesReconciliation(
    selfEval.execution_report ?? null,
    evidenceDeltas,
    { attempted: filesReported },
  );
  if (reconciliation.status !== "mismatch") return null;

  const parts: string[] = [];
  if (reconciliation.unreported.length > 0) {
    parts.push(`unreported: [${reconciliation.unreported.join(", ")}]`);
  }
  if (reconciliation.unconfirmed.length > 0) {
    parts.push(`unconfirmed: [${reconciliation.unconfirmed.join(", ")}]`);
  }
  return makeVerificationFlag({
    severity: "warn",
    field: "files_changed",
    check: CHECK_EVIDENCE_INTEGRITY,
    detail: `Agent files_changed doesn't match evidence: ${parts.join("; ")}`,
  });
}

/** A required, explicitly configured verification command is authoritative
 * when the Agent claims success. Optional commands remain observational. */
function checkRequiredCommandEvidence(
  selfEval: SelfEvaluation,
  evidenceDeltas: ReadonlyArray<ObservationDelta>,
): VerificationFlag | null {
  if (!effectiveSuccess(selfEval)) return null;
  for (const snapshot of afterObservations(evidenceDeltas)) {
    if (snapshot.kind !== "command") continue;
    if (snapshot.phase !== "after" || snapshot.data.required !== true) continue;
    const status = snapshot.status;
    if (status === "passed") continue;
    const name = snapshot.data.commandId;
    const exitCode = typeof snapshot.data.exitCode === "number"
      ? ` (exit ${snapshot.data.exitCode})`
      : "";
    return makeVerificationFlag({
      severity: "error",
      field: "execution_report",
      check: CHECK_REQUIRED_COMMAND_FAILED,
      detail: `Agent claims success but required command "${name}" ${String(status)}${exitCode}`,
      ref: name,
    });
  }
  return null;
}

/** v3.3: Verification domain integrity — command entrypoints and test files
 *  changed in the same round the command ran. Entrypoint modification
 *  invalidates the machine observation (error: the runtime executed a script
 *  the agent just rewrote). Test-file changes are normal dev activity (warn:
 *  confirm the tests still verify the task claims). Fail-open when the git
 *  snapshot is missing or the command has no resolvable entrypoint. */
function checkVerificationDomainIntegrity(
  evidenceDeltas: ReadonlyArray<ObservationDelta>,
  drift: EntrypointDrift[],
): VerificationFlag | null {
  const git = gitDeltaState(evidenceDeltas);
  // v3.8.3: no git observation is no longer automatically silent — the
  // trusted baseline answers "did the entrypoint change this round?" without
  // git, so the drift arm still runs below.
  if (git.state === "not_applicable" && drift.length === 0) return null;
  const observations = afterObservations(evidenceDeltas);
  const drifted = new Set(drift.map((entry) => entry.file));
  // v3.8.1: EVERY after-phase command is scanned for a tampered entrypoint
  // before the test-file warn may answer for one of them. `testFilesModified`
  // is derived from the git file set alone, so it is true for every command as
  // soon as the round touched a test file; answering with that warn on the
  // first command in array order meant a rewritten verification entrypoint
  // produced no error flag at all, and the enforcement row that reacts to it
  // never fired. The verdict depended on observation order.
  for (const snapshot of observations) {
    if (!isRecord(snapshot.data) || snapshot.kind !== "command") continue;
    if (snapshot.phase !== "after") continue;
    if (!commandTampered(snapshot, git, drifted).entrypointModified) continue;
    // v3.8.3: the detail states the round-start state of each changed
    // entrypoint, because "unchanged" is not an instruction the agent can act
    // on for a file the round CREATED — the enforcement row renders the two
    // recovery routes from this, and the flag stays a fact rather than advice.
    const changed = drift.filter((entry) =>
      (snapshot.data.entrypointFiles ?? []).includes(entry.file));
    return makeVerificationFlag({
      severity: "error",
      field: "execution_report",
      check: CHECK_VERIFICATION_ENTRYPOINT_MODIFIED,
      detail:
        `Verification command "${snapshot.data.commandId}" entrypoint changed this round — ` +
        "its result cannot be trusted as machine evidence. " +
        (changed.length > 0
          ? "At round start: " + changed.map((entry) =>
              entry.roundStart === "absent"
                ? `"${entry.file}" did not exist`
                : `"${entry.file}" was present`).join("; ") + "."
          : ""),
      ref: snapshot.data.commandId,
    });
  }
  // Only when NO entrypoint was tampered does the test-file warn stand in.
  for (const snapshot of observations) {
    if (!isRecord(snapshot.data) || snapshot.kind !== "command") continue;
    if (snapshot.phase !== "after") continue;
    if (!commandTampered(snapshot, git, drifted).testFilesModified) continue;
    return makeVerificationFlag({
      severity: "warn",
      field: "execution_report",
      check: CHECK_TEST_FILES_MODIFIED,
      detail:
        `Test files changed in the same round command "${snapshot.data.commandId}" passed — ` +
        "confirm the tests still verify the task claims.",
      ref: snapshot.data.commandId,
    });
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// v3.8 — Round Contract checks (all silent when no contract is declared)
//
// The item model moved closure to the runtime: an item is verified only when
// its bound commands were observed passing (untampered, same config) in the
// claiming round. A claimed-but-unbacked item is therefore `insufficient`
// (recorded, never a rejection), and a premature closure is structurally
// impossible. The checks below only surface state the agent must see.
// ═══════════════════════════════════════════════════════════════════════════

/** v3.8.3: The round's out-of-scope files — the ONE derivation, shared by the
 *  drift check below and the blocked-waiver test in RoundCoordinator. The two
 *  must agree on the set, or a round could be waived for a drift the gate
 *  still reports (or the reverse).
 *
 *  Git diff files are the machine-authoritative "what actually changed" set.
 *  Empty when there is nothing to compare: no active contract, no declared
 *  scope, or no git observation (cannot observe → fail open). */
// Main entry point
// ═══════════════════════════════════════════════════════════════════════════

/** Verify a SelfEvaluation against the loop's cross-round lineage.
 *
 * @param selfEval             The agent's self-evaluation for the current round.
 * @param currentRound         The current round number (1-based).
 * @param vaultEntries         Vault entries for this loop (committed lineage
 *                             entries AND :feedback entries — the feedback
 *                             entries feed the ACTIVE-contract derivation).
 * @param prevSelfEval         The agent's self-evaluation from the previous round
 *                             (null for round 1).
 * @param evidenceDeltas       The derived per-provider before→after deltas.
 *                             Evidence checks read `after`; file checks read
 *                             `changedFiles`. Defaults to an empty array. */
/** v3.7.1: Opt-in round blocking for the gate layer. For every gate id the
 *  round cites (gate_ids), the gate_opened record must exist, must be a
 *  USER gate, and must have an approved gate_decision. Error flags list
 *  every failing id with a reason. Entirely skipped when the feature is
 *  disabled — there is nothing to cite against. */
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
      // v4.0.9: a gate is only ever opened from a structured
      // GateActionDescriptor; the recorded kind is the classifier.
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

export function verifySelfEvaluation(
  selfEval: SelfEvaluation,
  currentRound: number,
  vaultEntries: VaultEntry[],
  prevSelfEval: SelfEvaluation | null = null,
  evidenceDeltas: ReadonlyArray<ObservationDelta> = [],
  /** v3.7.1: gate records (task_type gate_opened / gate_decision) live
   *  outside the round prefix — the caller passes them in explicitly. */
  /** v3.7.1: gate records (task_type gate_opened / gate_decision) live
   *  outside the round prefix — the caller passes them in explicitly. */
  gateEntries: VaultEntry[] = [],
  /** v3.8.3: entrypoint files that no longer match the trusted round-start
   *  baseline. Derived by the caller (it needs the in-flight trust map and
   *  filesystem access); this function stays a pure function of its inputs. */
  entrypointDrift: EntrypointDrift[] = [],
  /** v3.9.4: whether the raw submission attempted
   *  `execution_report.files_changed` (from the persisted submittedFields
   *  manifest). Undefined falls back to "an execution report exists". */
  filesReported?: boolean,
  maxRounds: number = Number.POSITIVE_INFINITY,
  /** v4.1.0: the caller's already-decoded branch window. When absent, this
   *  gate decodes once (library/test callers). */
  decodedRounds?: ReadonlyArray<CommittedRoundView>,
): VerificationResult {
  const flags: VerificationFlag[] = [];
  const filesReportedForGate =
    filesReported ?? (selfEval.execution_report != null);

  const committedRounds = decodedRounds ?? derivationRounds(vaultEntries, currentRound);
  const olderViolations: string[] = [];
  for (const view of committedRounds) {
    for (const v of view.constraintViolations ?? []) olderViolations.push(v);
  }
  // v3.2: Runtime machine-verification status (git observed / command passed /
  // absent). v3.6: feeds the merged R8 check (providerStatus lens) that
  // never self-skips.
  const evidenceStatus = deriveEvidenceStatus(
    selfEval,
    evidenceDeltas,
    new Set(entrypointDrift.map((entry) => entry.file)),
  );

  // Run all checks. A check may return several flags; the list is never
  // truncated at the first problem.
  const checks: Array<() => VerificationFlag | VerificationFlag[] | null> = [
    () => checkSuccessWithRemainingCriteria(selfEval),
    // v2.12/v3.6/v3.7: the single success-evidence semantic — empty/missing-
    // evidence arm (ex-R3) + claims arm (providerStatus lens, tamper-aware)
    () => checkSuccessWithoutVerifiedEvidence(selfEval, evidenceStatus),
    () => checkDuplicateConstraintDiscovery(selfEval, prevSelfEval, olderViolations),
    () => checkRecurringViolation(selfEval, prevSelfEval, committedRounds, currentRound),
    () => checkRetractFreshConstraint(selfEval, prevSelfEval, currentRound),
    // v1.18: Cross-validate agent-reported files_changed against git evidence
    () => checkEvidenceIntegrity(selfEval, evidenceDeltas, filesReportedForGate),
    () => checkRequiredCommandEvidence(selfEval, evidenceDeltas),
    // v3.3: Verification domain integrity — command entrypoint / test files
    // changed in the same round the command ran
    () => checkVerificationDomainIntegrity(evidenceDeltas, entrypointDrift),
    // v3.7.1: opt-in gate-layer blocking (skipped when disabled)
    () => checkUserGateUnresolved(selfEval, gateEntries),
  ];

  for (const run of checks) {
    const result = run();
    if (Array.isArray(result)) flags.push(...result);
    else if (result) flags.push(result);
  }

  // Determine verdict from the most severe flag present
  const hasError = flags.some((f) => f.severity === "error");
  const hasWarn = flags.some((f) => f.severity === "warn");

  let verdict: VerificationResult["verdict"];
  if (hasError) {
    verdict = "contradicted";
  } else if (hasWarn) {
    verdict = "suspect";
  } else {
    verdict = "trusted";
  }

  // v3.8.1: the machine-backed-success fact rides along with the result —
  // ONE derivation (`deriveEvidenceStatus`), so the progress evaluator reads
  // the same fact instead of inventing a second one. A round the machine
  // verified is the loop FINISHING; a motion window says nothing about it,
  // and the old self-reported `>= 0.95` guard said it with the agent's own
  // number.
  const machineBackedSuccess = effectiveSuccess(selfEval) &&
    evidenceStatus.providerStatus === "verified";

  return makeVerificationResult({ verdict, flags, machineBackedSuccess });
}
