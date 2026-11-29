/** In-process policy effectiveness metrics with no runtime dependency.
 *
 *  v4.0.3: Agent claims and machine-backed success are separate counters.
 *  Evidence posture counts come from the persisted posture, never from a
 *  read-time re-derivation. Git file/head facts use the shared union selector.
 */

import type { RoundProcessResult } from "./round-coordinator.js";
import type { CommittedHistory } from "./history.js";
import { deriveFieldAccounting } from "./field-accounting.js";
import {
  classifyLoopMemoryPatch,
  deriveLoopMemory,
  recoveryLoopMemoryBase,
  survivingMemoryDirectives,
  type LoopMemoryPatchClassification,
} from "./loop-memory.js";
import { REQUIRED_SELF_EVALUATION_FIELDS } from "./submission-guidance.js";
import type {
  EvidencePostureStatus,
  FilesReconciliation,
  ObservationStatus,
} from "./protocol.js";

/** Mechanical Loop Memory maintenance, derived ONLY from committed current-
 *  branch patches. It is a read-only projection: no counter is persisted and
 *  no content is judged. Counts are a deterministic prefix when
 *  `projectionIncomplete` is true; they are never a complete ledger then. */
export interface LoopMemoryMetrics {
  /** True when legacy/undecodable/missing/non-composing committed memory facts
   *  prevent a complete replay. The global projectionIncomplete flag is NOT
   *  set by a memory-only gap. */
  projectionIncomplete: boolean;
  projectionError: string | null;
  /** Committed evaluation patches on the current branch. */
  evaluationPatches: number;
  /** Committed, surviving rollback-directive patches on the current branch. */
  recoveryPatches: number;
  /** Zero-operation patch: {} / empty arrays. */
  emptyPatches: number;
  /** Declared operations but zero state change (e.g. same-text upsert only). */
  noEffectPatches: number;
  /** At least one operation changed the current state. */
  effectivePatches: number;
  addedEntries: number;
  rewrittenEntries: number;
  /** Entry-level same-id/same-text upserts; may coexist with an effective patch. */
  noOpUpserts: number;
  removedEntries: number;
}

export interface PolicyMetricsSnapshot {
  loopId?: string;
  /** The durable history window was incomplete and durable counters are partial. */
  projectionIncomplete: boolean;
  projectionError: string | null;
  roundAttempts: number;
  committedRounds: number;
  rejectedAttempts: number;
  terminatedRounds: number;
  stoppedRounds: number;
  replayedTransactions: number;
  /** Rounds whose Agent-declared outcome is `success` (claim only). */
  agentClaimedSuccessRounds: number;
  /** Rounds whose persisted posture has machineBackedSuccess=true. */
  machineBackedSuccessRounds: number;
  /** Rounds whose verification gate verdict was `contradicted`. */
  gateContradictedRounds: number;
  /** Per-status counts from the committed posture. */
  evidenceStatusCounts: Record<EvidencePostureStatus, number>;
  /** Per-status counts of after-phase observations. */
  observationStatusCounts: Record<ObservationStatus, number>;
  verificationFlags: Record<string, number>;
  enforcementReasons: Record<string, number>;
  evidenceOutcomesByProvider: Record<string, number>;
  evidenceCaptures: number;
  evidenceAvailable: number;
  evidenceUnavailable: number;
  evidenceFailures: number;
  evidenceTimeouts: number;
  evidenceLatencyMs: number;
  evidenceLatencyAvgMs: number;
  /** Persistence errors — vault writes that failed silently. */
  vaultWriteErrors: number;
  /** Per-reason breakdown of persistence failures. */
  vaultWriteReasons: Record<string, number>;
  levels: Record<string, number>;
  /** v3.9.1: file-delta / Git boundary counts, all derived from the shared
   *  round delta. Display only — never a gate. */
  filesChangedRounds: number;
  filesChangedTotal: number;
  /** v4.0.3: rounds whose persisted workspace boundary is `unknown`. */
  workspaceUnknownRounds: number;
  headMoveRounds: number;
  /** Optional-field counts (core fields excluded). */
  attemptedFieldUsage: Record<string, number>;
  retainedFieldUsage: Record<string, number>;
  fieldAccountingRounds: number;
  fieldAccountingIncompleteRounds: number;
  /** v3.9.2: read-only file-report reconciliation counts. */
  filesReconciliation: Record<FilesReconciliation["status"], number>;
  /** v4.1.3: mechanical Loop Memory maintenance from committed facts. `null`
   *  means this snapshot was not derived from committed history (for example
   *  the public live-only collector); it is never reported as an all-zero
   *  complete block. */
  loopMemory: LoopMemoryMetrics | null;
  /** v4.1.0: null when the durable projection is incomplete. Unknown is never
   *  reported as 0 (which would read as "every attempt was rejected"). */
  acceptanceRate: number | null;
  /** v4.1.0: null when the durable projection is incomplete. */
  evidenceAvailabilityRate: number | null;
}

type MutableMetrics = Omit<
  PolicyMetricsSnapshot,
  "acceptanceRate" | "evidenceAvailabilityRate" | "evidenceLatencyAvgMs"
>;

function zeroPostureCounts(): Record<EvidencePostureStatus, number> {
  return {
    verified: 0,
    insufficient: 0,
    contradicted: 0,
    unknown: 0,
    not_applicable: 0,
  };
}

function zeroObservationCounts(): Record<ObservationStatus, number> {
  return {
    observed: 0,
    passed: 0,
    failed: 0,
    timeout: 0,
    unavailable: 0,
    error: 0,
    aborted: 0,
  };
}

function zeroLoopMemoryMetrics(): LoopMemoryMetrics {
  return {
    projectionIncomplete: false,
    projectionError: null,
    evaluationPatches: 0,
    recoveryPatches: 0,
    emptyPatches: 0,
    noEffectPatches: 0,
    effectivePatches: 0,
    addedEntries: 0,
    rewrittenEntries: 0,
    noOpUpserts: 0,
    removedEntries: 0,
  };
}

function markLoopMemoryIncomplete(
  metrics: LoopMemoryMetrics,
  reason: string,
): void {
  if (metrics.projectionIncomplete) return;
  metrics.projectionIncomplete = true;
  metrics.projectionError = reason;
}

function addLoopMemoryClassification(
  metrics: LoopMemoryMetrics,
  classification: LoopMemoryPatchClassification,
  source: "evaluation" | "recovery",
): void {
  const operations = classification.upsertedIds.length +
    classification.noOpUpsertIds.length +
    classification.removedIds.length;
  const effectiveOperations = classification.upsertedIds.length +
    classification.removedIds.length;
  if (source === "evaluation") metrics.evaluationPatches++;
  else metrics.recoveryPatches++;
  if (operations === 0) metrics.emptyPatches++;
  else if (effectiveOperations === 0) metrics.noEffectPatches++;
  else metrics.effectivePatches++;
  metrics.addedEntries += classification.addedIds.length;
  metrics.rewrittenEntries += classification.rewrittenIds.length;
  metrics.noOpUpserts += classification.noOpUpsertIds.length;
  metrics.removedEntries += classification.removedIds.length;
}

/** The ONE Loop Memory metrics derivation. It reads the same committed views
 *  and baselines receipts use; a memory-only gap marks the block incomplete and
 *  never the global projection flag. */
function deriveLoopMemoryMetrics(
  loopId: string,
  history: CommittedHistory,
): LoopMemoryMetrics {
  const metrics = zeroLoopMemoryMetrics();
  if (history.legacyRounds.length > 0) {
    markLoopMemoryIncomplete(
      metrics,
      `${history.legacyRounds.length} legacy round(s) are not decoded`,
    );
  }
  for (const round of history.rounds) {
    if (round.loopId !== loopId) continue;
    const patch = round.evaluation?.memory_patch;
    if (!round.evaluation || !patch) {
      markLoopMemoryIncomplete(
        metrics,
        `round ${round.round} has no decodable evaluation/memory_patch`,
      );
      continue;
    }
    try {
      const before = deriveLoopMemory(history, round.round);
      const classification = classifyLoopMemoryPatch(
        before, patch, { allowRemove: true });
      addLoopMemoryClassification(metrics, classification, "evaluation");
    } catch (error) {
      markLoopMemoryIncomplete(
        metrics,
        `round ${round.round}: ${error instanceof Error ? error.message : String(error)}`,
      );
      // A non-composing fold makes later evaluation baselines unreliable.
      break;
    }
  }
  for (const directive of survivingMemoryDirectives(history)) {
    if (directive.loopId !== loopId) continue;
    const recovery = directive.recovery;
    const patch = recovery?.memory_patch;
    if (!recovery || !patch) {
      markLoopMemoryIncomplete(
        metrics,
        `rollback directive at round ${directive.round} has no memory_patch`,
      );
      continue;
    }
    try {
      const before = recoveryLoopMemoryBase(history, recovery);
      const classification = classifyLoopMemoryPatch(
        before, patch, { allowRemove: false });
      addLoopMemoryClassification(metrics, classification, "recovery");
    } catch (error) {
      markLoopMemoryIncomplete(
        metrics,
        `rollback directive at round ${directive.round}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
      break;
    }
  }
  return metrics;
}

function empty(loopId?: string): MutableMetrics {
  return {
    loopId,
    projectionIncomplete: false,
    projectionError: null,
    roundAttempts: 0,
    committedRounds: 0,
    rejectedAttempts: 0,
    terminatedRounds: 0,
    stoppedRounds: 0,
    replayedTransactions: 0,
    agentClaimedSuccessRounds: 0,
    machineBackedSuccessRounds: 0,
    gateContradictedRounds: 0,
    evidenceStatusCounts: zeroPostureCounts(),
    observationStatusCounts: zeroObservationCounts(),
    verificationFlags: {},
    enforcementReasons: {},
    evidenceOutcomesByProvider: {},
    evidenceCaptures: 0,
    evidenceAvailable: 0,
    evidenceUnavailable: 0,
    evidenceFailures: 0,
    evidenceTimeouts: 0,
    evidenceLatencyMs: 0,
    vaultWriteErrors: 0,
    vaultWriteReasons: {},
    levels: {},
    filesChangedRounds: 0,
    filesChangedTotal: 0,
    workspaceUnknownRounds: 0,
    headMoveRounds: 0,
    attemptedFieldUsage: {},
    retainedFieldUsage: {},
    fieldAccountingRounds: 0,
    fieldAccountingIncompleteRounds: 0,
    filesReconciliation: {
      match: 0,
      mismatch: 0,
      unknown: 0,
      not_applicable: 0,
    },
    // A live-only collector has not derived committed Loop Memory facts.
    loopMemory: null,
  };
}

function increment(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

export class PolicyMetricsCollector {
  private readonly loops = new Map<string, MutableMetrics>();
  private aggregate = empty();

  private targets(loopId?: string): MutableMetrics[] {
    if (!loopId) return [this.aggregate];
    let metric = this.loops.get(loopId);
    if (!metric) {
      metric = empty(loopId);
      this.loops.set(loopId, metric);
    }
    return [this.aggregate, metric];
  }

  recordRound(loopId: string, result: RoundProcessResult, replayed = false): void {
    for (const metric of this.targets(loopId)) {
      if (replayed) {
        metric.replayedTransactions++;
        continue;
      }
      metric.roundAttempts++;
      if (result.action === "reject") metric.rejectedAttempts++;
      // Only continue/stop decisions commit a round outcome — terminates never
      // commit and Agent recovery directives are rollbacks whose redo replaces the
      // round document.
      else if (result.action === "continue" || result.action === "stop") {
        metric.committedRounds++;
      }
      if (result.action === "terminate") metric.terminatedRounds++;
      if (result.action === "stop") metric.stoppedRounds++;
      if (result.agentOutcome === "success") metric.agentClaimedSuccessRounds++;
      if (result.gateContradicted) metric.gateContradictedRounds++;
      const posture = result.evidencePosture;
      if (posture) {
        if (posture.machineBackedSuccess) metric.machineBackedSuccessRounds++;
        increment(metric.evidenceStatusCounts, posture.status);
      }
      for (const flag of result.verificationFlags) {
        increment(metric.verificationFlags, flag.check);
      }
      if (result.action === "reject" || result.action === "terminate") {
        const reason = result.rejectionCheck ?? result.enforcementReason;
        if (reason) increment(metric.enforcementReasons, reason);
      }
    }
  }

  recordEvidence(
    provider: string,
    outcome: "available" | "unavailable" | "failure" | "timeout",
    latencyMs: number,
    loopId?: string,
    /** v4.0.3: the observation's own status, when the provider returned one.
     *  `evidenceAvailable` counts ONLY `observed`/`passed`; a failed/error/
     *  aborted observation is not "available evidence" merely because the
     *  provider call itself succeeded. */
    observationStatus?: ObservationStatus,
  ): void {
    for (const metric of this.targets(loopId)) {
      metric.evidenceCaptures++;
      metric.evidenceLatencyMs += Math.max(0, latencyMs);
      if (observationStatus !== undefined) {
        if (observationStatus === "observed" || observationStatus === "passed") {
          metric.evidenceAvailable++;
        } else if (observationStatus === "unavailable") {
          metric.evidenceUnavailable++;
        } else if (observationStatus === "timeout") {
          metric.evidenceTimeouts++;
        } else {
          // failed / error / aborted: observed, but not a passing observation.
          metric.evidenceFailures++;
        }
      } else {
        if (outcome === "available") metric.evidenceAvailable++;
        if (outcome === "unavailable") metric.evidenceUnavailable++;
        if (outcome === "failure") metric.evidenceFailures++;
        if (outcome === "timeout") metric.evidenceTimeouts++;
      }
      increment(metric.evidenceOutcomesByProvider, `${provider}:${outcome}`);
    }
  }

  recordVaultWriteError(reason: string, loopId?: string): void {
    for (const metric of this.targets(loopId)) {
      metric.vaultWriteErrors++;
      increment(metric.vaultWriteReasons, reason);
    }
  }

  recordStrategy(loopId: string, level?: string): void {
    for (const metric of this.targets(loopId)) {
      if (level) increment(metric.levels, level);
    }
  }

  snapshot(loopId?: string): PolicyMetricsSnapshot {
    const source = loopId ? this.loops.get(loopId) ?? empty(loopId) : this.aggregate;
    return snapshotFrom(source);
  }

  reset(loopId?: string): void {
    if (loopId) {
      this.loops.delete(loopId);
      return;
    }
    this.loops.clear();
    this.aggregate = empty();
  }
}

/** Render a mutable counter set as a public snapshot with derived rates. */
function snapshotFrom(source: MutableMetrics): PolicyMetricsSnapshot {
  const attempts = source.roundAttempts;
  const evidence = source.evidenceCaptures;
  // A partial durable projection cannot support a rate: the missing rounds
  // might have changed either numerator or denominator. `null` is unknown and
  // never reads as a numeric pass/fail.
  const incomplete = source.projectionIncomplete;
  return {
    ...source,
    evidenceStatusCounts: { ...source.evidenceStatusCounts },
    observationStatusCounts: { ...source.observationStatusCounts },
    verificationFlags: { ...source.verificationFlags },
    enforcementReasons: { ...source.enforcementReasons },
    evidenceOutcomesByProvider: { ...source.evidenceOutcomesByProvider },
    levels: { ...source.levels },
    filesReconciliation: { ...source.filesReconciliation },
    loopMemory: source.loopMemory ? { ...source.loopMemory } : null,
    acceptanceRate: incomplete
      ? null
      : attempts === 0 ? 0 : source.committedRounds / attempts,
    evidenceAvailabilityRate: incomplete
      ? null
      : evidence === 0 ? 0 : source.evidenceAvailable / evidence,
    evidenceLatencyAvgMs: evidence === 0 ? 0 : source.evidenceLatencyMs / evidence,
  };
}

/** v2.12: Derive a metrics snapshot from durable vault entries. Committed
 *  round decisions, verification flags and prompt levels are replayed into the
 *  same counters the live collector maintains. */
export function derivePolicyMetrics(
  loopId: string,
  history: CommittedHistory,
): PolicyMetricsSnapshot {
  const metric = empty(loopId);
  metric.projectionIncomplete = !history.governance.valid;
  metric.projectionError = history.governance.invalidReason;
  // v4.1.3: a memory-only gap stays inside the block; the global
  // projectionIncomplete/rates keep their governance/history meaning.
  metric.loopMemory = deriveLoopMemoryMetrics(loopId, history);
  let rejectedAttempts = 0;
  for (const event of history.governance.valid ? history.governanceEvents : []) {
    if (event.loopId !== loopId) continue;
    if (event.kind === "enforcement_rejected") {
      rejectedAttempts++;
      increment(metric.enforcementReasons, event.checkId);
    } else if (event.kind === "enforcement_terminated") {
      metric.terminatedRounds++;
      increment(metric.enforcementReasons, event.checkId ?? event.stopReason);
    }
  }
  metric.rejectedAttempts = rejectedAttempts;
  for (const round of history.rounds) {
    if (round.loopId !== loopId) continue;
    const result = round.result;
    if (!result) continue;
    metric.committedRounds++;
    if (result.action === "stop") metric.stoppedRounds++;
    // v4.0.6: `agentOutcome` is always present on a committed evaluation.
    if (result.agentOutcome === "success") {
      metric.agentClaimedSuccessRounds++;
    }
    if (result.gateContradicted === true) metric.gateContradictedRounds++;
    const posture = round.evidencePosture;
    if (posture) {
      increment(metric.evidenceStatusCounts, posture.status);
      if (posture.machineBackedSuccess) metric.machineBackedSuccessRounds++;
      if (posture.workspace.status === "unknown") metric.workspaceUnknownRounds++;
    }
    for (const observation of round.afterEvidence) {
      increment(metric.observationStatusCounts, observation.status);
    }
    for (const flag of round.verificationFlags) {
      increment(metric.verificationFlags, flag.check);
    }
    if ((result.action === "reject" || result.action === "terminate") &&
        typeof result.rejectionCheck === "string" && result.rejectionCheck.length > 0) {
      increment(metric.enforcementReasons, result.rejectionCheck);
    }
    if (round.promptArtifact?.level) {
      increment(metric.levels, round.promptArtifact.level);
    }
    // v4.1.0: every Git-derived metric comes from the PERSISTED
    // EvidencePosture, which the coordinator derived once at commit time.
    // A status/metrics read no longer replays any historical observation
    // delta — in particular it resolves ZERO boundary objects.
    if (posture?.workspace.status === "observed" &&
        posture.workspace.changedPathCount > 0) {
      metric.filesChangedRounds++;
      metric.filesChangedTotal += posture.workspace.changedPathCount;
    }
    if (posture?.workspace.headMoved === true) {
      metric.headMoveRounds++;
    }
    if (posture?.files) {
      metric.filesReconciliation[posture.files.reconciliation]++;
    }
    for (const path of round.submittedFields) {
      if (!REQUIRED_SELF_EVALUATION_FIELDS.has(path)) {
        increment(metric.attemptedFieldUsage, path);
      }
    }
    const accounting = deriveFieldAccounting({
      submittedFields: round.submittedFields,
      normalizationDiagnostics: round.normalizationDiagnostics,
      evaluation: round.evaluation,
    });
    if (accounting.incomplete) {
      metric.fieldAccountingIncompleteRounds++;
    } else {
      metric.fieldAccountingRounds++;
      for (const path of accounting.retained) {
        if (!REQUIRED_SELF_EVALUATION_FIELDS.has(path)) {
          increment(metric.retainedFieldUsage, path);
        }
      }
    }
  }
  metric.roundAttempts =
    metric.committedRounds + rejectedAttempts + metric.terminatedRounds;
  return snapshotFrom(metric);
}

/** v2.12: Fold live in-process observations over a vault-derived snapshot
 *  without double-counting committed rounds. Only non-durable fields are
 *  overlaid: evidence captures, vault write errors, replays, rejections. */
export function mergePolicyMetrics(
  derived: PolicyMetricsSnapshot,
  live: PolicyMetricsSnapshot,
): PolicyMetricsSnapshot {
  const merged: MutableMetrics = {
    loopId: derived.loopId,
    projectionIncomplete: derived.projectionIncomplete,
    projectionError: derived.projectionError,
    roundAttempts: derived.roundAttempts,
    committedRounds: derived.committedRounds,
    rejectedAttempts: derived.rejectedAttempts,
    terminatedRounds: derived.terminatedRounds,
    stoppedRounds: derived.stoppedRounds,
    replayedTransactions: live.replayedTransactions,
    agentClaimedSuccessRounds: derived.agentClaimedSuccessRounds,
    machineBackedSuccessRounds: derived.machineBackedSuccessRounds,
    gateContradictedRounds: derived.gateContradictedRounds,
    evidenceStatusCounts: { ...derived.evidenceStatusCounts },
    observationStatusCounts: { ...derived.observationStatusCounts },
    verificationFlags: { ...derived.verificationFlags },
    enforcementReasons: { ...derived.enforcementReasons },
    evidenceOutcomesByProvider: { ...live.evidenceOutcomesByProvider },
    evidenceCaptures: live.evidenceCaptures,
    evidenceAvailable: live.evidenceAvailable,
    evidenceUnavailable: live.evidenceUnavailable,
    evidenceFailures: live.evidenceFailures,
    evidenceTimeouts: live.evidenceTimeouts,
    evidenceLatencyMs: live.evidenceLatencyMs,
    vaultWriteErrors: live.vaultWriteErrors,
    vaultWriteReasons: { ...live.vaultWriteReasons },
    levels: { ...derived.levels },
    filesChangedRounds: derived.filesChangedRounds,
    filesChangedTotal: derived.filesChangedTotal,
    workspaceUnknownRounds: derived.workspaceUnknownRounds,
    headMoveRounds: derived.headMoveRounds,
    attemptedFieldUsage: { ...derived.attemptedFieldUsage },
    retainedFieldUsage: { ...derived.retainedFieldUsage },
    fieldAccountingRounds: derived.fieldAccountingRounds,
    fieldAccountingIncompleteRounds: derived.fieldAccountingIncompleteRounds,
    filesReconciliation: { ...derived.filesReconciliation },
    // Only the committed-history derivation owns this block; the live
    // collector never contributes or overwrites a count.
    loopMemory: derived.loopMemory ? { ...derived.loopMemory } : null,
  };
  return snapshotFrom(merged);
}

export const policyMetrics = new PolicyMetricsCollector();

export function getPolicyMetrics(loopId?: string): PolicyMetricsSnapshot {
  return policyMetrics.snapshot(loopId);
}

export function resetPolicyMetrics(loopId?: string): void {
  policyMetrics.reset(loopId);
}
