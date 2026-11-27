/** v2.12/v4.0.3: Read-only, replayable end-of-loop audit — the verification
 *  view.
 *
 *  Positioning vs loopforge_replay: replay is the factual timeline (what
 *  happened per round); audit is the assessment layer (which claims are
 *  machine-verified, which gates were decided, is the sequence intact).
 *  Everything is derived from committed vault entries — audit never writes.
 *
 *  v4.0.3: every round reports the SAME persisted evidence posture. A claim is
 *  `verified` only when a machine criterion fact backs its criterion; Agent
 *  reports never upgrade themselves. `evidenceVerdict` is the terminal
 *  posture, while `verdict` is the verification view over structure + posture.
 */

import type { LoopStore } from "./loop-store.js";
import { eventSequence, StorageCorruptionError } from "./loop-store.js";
import { auditOrder } from "./cognitive-governance.js";
import type { VaultEntry } from "./loop-store.js";
import {
  deriveCriterionId,
  entryRound,
  isCriterionId,
  isRecord,
} from "./token-utils.js";
import { deriveCommittedSubmissionView } from "./submission-receipt.js";
import type {
  EvidencePosture,
  EvidencePostureStatus,
  FilesReconciliation,
  SubmissionDiagnostic,
} from "./protocol.js";
import type { SubmissionReceipt } from "./protocol.js";
import { getPolicy } from "./policy.js";
import type { CommittedHistory } from "./history.js";

export interface AuditRound {
  round: number;
  /** v4.0.3: Agent claim; never a machine verdict. */
  agentSuccessClaim: boolean;
  agentOutcome: string;
  /** v4.0.6: the Agent's blocker text, verbatim (report only). */
  blocker: string | null;
  /** v4.0.6: the Agent's committed working-objective refinement, if any. */
  objectiveRefinement: string | null;
  machineBackedSuccess: boolean;
  evidencePosture: EvidencePosture | null;
  claims: Array<{
    text: string;
    status: "verified" | "unverified" | "claim_only";
  }>;
  checks: Array<{ check: string; severity: string; verdict: "failed" | "warn" | "info" }>;
  /** v4.1.1: the Operator-binding acceptance committed with this round. */
  acceptance: EvidencePosture["acceptance"];
  /** v4.0.3: committed recovery material that history can still discover. */
  checkpoints: Array<{
    checkpoint_id: string;
    role: "before" | "mid";
    round: number;
    content_hash: string;
  }>;
  restore: {
    directive_transaction_id: string;
    redo_round: number;
    verified_at: number;
  } | null;
  restore_verified: boolean;
  /** v3.9.1/v4.0.3: compact submission accounting. */
  submission: {
    record: SubmissionReceipt["record"];
    entered_history: boolean;
    diagnostics: SubmissionDiagnostic[];
    saved_not_expanded: string[];
    effects: SubmissionReceipt["effects"];
    verification: {
      evidence_posture: EvidencePosture;
      checks: SubmissionReceipt["verification"]["checks"];
    };
    files_reconciliation: FilesReconciliation;
    recovery_checkpoint: SubmissionReceipt["recovery_checkpoint"] | null;
    prompt: { level: string; dropped_sections: string[] } | null;
  };
}

export interface AuditGate {
  gateId: string;
  kind: "user" | "agent";
  actionHash: string;
  approved: boolean;
  decidedAt: string;
  round: number;
}

/** v4.1.1: the Operator-binding acceptance summary over the whole loop. Only
 *  BOUND criteria count as completion evidence; an unbound criterion is a
 *  claim-only row. */
export interface AuditAcceptanceSummary {
  criteria: Array<{
    id: string;
    status: "verified" | "insufficient" | "contradicted";
    commands: string[];
    round: number;
  }>;
  bound: number;
  verified: number;
  insufficient: number;
  contradicted: number;
}

export interface AuditResult {
  loopId: string;
  /** Verification-view verdict: `passed` requires the structure to be intact
   *  AND the terminal evidence posture to be verified/not_applicable. */
  verdict: "passed" | "incomplete" | "contradicted";
  /** v4.0.3: the terminal posture itself, unmodified. */
  evidenceVerdict: EvidencePostureStatus | null;
  rounds: AuditRound[];
  /** v3.9.6: committed rollback directives — events, never normal rounds. */
  rollbacks: Array<{
    round: number;
    transactionId: string;
    redoRound: number;
    targetCheckpointId: string;
    reason: string;
    observedSkippedFiles: string[];
    reportedSkippedFiles: string[];
    skippedFiles: string[];
    abandonedRounds: number[];
    failedRounds: number[];
    /** v4.0.3: Agent reports preserved by the rollback. */
    preservedDiscoveries: string[];
    approaches: string[];
    wrongAssumptions: string[];
  }>;
  gates: AuditGate[];
  unresolvedUserGates: string[];
  /** v4.1.1: the Operator-binding acceptance — the primary completion basis
   *  for bound criteria. */
  acceptance: AuditAcceptanceSummary;
  /** Advisory second axis: criterion claims, not the completion signal.
   *  `verified` counts bound criteria with a verified machine fact;
   *  `claim_only` counts unbound criteria (they can never be machine-evidenced). */
  criteria: {
    declared: number;
    bound: number;
    verified: number;
    claim_only: number;
  };
  sequenceComplete: boolean;
  /** False when no LoopStore was provided (sequence/provenance degraded). */
  provenanceAvailable: boolean;
  /** v4.0.9: committed loop-level decisions, derived from the same history
   *  window as every other read surface. */
  governance: {
    valid: boolean;
    invalidReason: string | null;
    terminal: CommittedHistory["governance"]["terminal"];
    rejection: CommittedHistory["governance"]["rejection"];
    events: CommittedHistory["governanceEvents"];
    unavailable: CommittedHistory["governanceUnavailable"];
  };
  /** v3.8: rounds whose persisted transaction carries a legacy schema
   *  version. They are NOT part of history (the version break is hard) — this
   *  list makes the loss visible instead of letting the loop look complete. */
  legacyRounds: number[];
}

/** v4.0.9: structured gate records store the canonical JSON of the
 *  GateActionDescriptor. Audit displays the descriptor's description; the
 *  recorded `gate_kind` — not this text — drives classification. */
function displayGateAction(entry: VaultEntry, fallback: string): string {
  const raw = typeof entry.gate_action === "string" ? entry.gate_action : "";
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { description?: unknown };
    if (typeof parsed.description === "string" && parsed.description) {
      return parsed.description;
    }
  } catch {
    // Not canonical JSON: display the recorded text verbatim.
  }
  return raw;
}

/** Build the audit from the ONE committed-history window. Pure, read-only.
 *  The caller supplies the same `CommittedHistory` compile reads; audit never
 *  decodes a second copy.
 *  @param store Optional LoopStore — when provided, sequence integrity is
 *  checked and provenanceAvailable becomes true. */
export function buildAudit(
  loopId: string,
  history: CommittedHistory,
  store?: LoopStore,
): AuditResult {
  // A multi-loop entry list must not leak another loop's gates into this
  // audit. A loop-scoped loader supplies an already-scoped window; this
  // filter keeps direct callers isolated too.
  const loopEntries = history.entries.filter((entry) =>
    entry.loop_id === loopId ||
    String(entry.task_id ?? "").startsWith(`loop:${loopId}:`));
  const ordered = auditOrder(loopEntries);
  const views = history.rounds;
  const rollbacks = history.directives;
  // v4.1.1: the Operator bindings are immutable for the loop; the latest
  // committed acceptance carries them. Only BOUND criteria can be machine
  // facts.
  const operatorAcceptance =
    views.find((view) => view.operatorAcceptance !== null)?.operatorAcceptance ??
    null;
  const boundIds = new Set(
    (operatorAcceptance?.criterion_bindings ?? []).map((binding) =>
      deriveCriterionId(binding.criterion)),
  );
  // Carry each criterion's latest machine fact forward round by round, so a
  // claim is judged against the facts available at ITS round.
  const carriedFacts = new Map<string, { status: string; round: number }>();
  const factsByRound = new Map<number, Map<string, { status: string; round: number }>>();
  for (const view of views) {
    const acceptance = view.evidencePosture?.acceptance;
    if (acceptance) {
      for (const criterion of acceptance.criteria) {
        carriedFacts.set(criterion.id, {
          status: criterion.status,
          round: view.evidencePosture!.round,
        });
      }
    }
    factsByRound.set(view.round, new Map(carriedFacts));
  }

  const rounds: AuditRound[] = [];
  for (const view of views) {
    const round = view.round;
    const factsUpToNow = factsByRound.get(round) ?? new Map();
    const receipt = deriveCommittedSubmissionView(view, views, rollbacks);
    rounds.push({
      round,
      agentSuccessClaim: view.agentSuccessClaim,
      agentOutcome: view.agentOutcome ?? "unknown",
      blocker: view.evaluation?.blocker ?? null,
      objectiveRefinement: view.objectiveRefinement ?? null,
      machineBackedSuccess: view.evidencePosture?.machineBackedSuccess ?? false,
      evidencePosture: view.evidencePosture,
      claims: (view.executionReport?.claims ?? [])
        .filter((claim) => claim.id.startsWith("cr-") && claim.outcome === "met")
        .map((claim) => {
          const id = isCriterionId(claim.id)
            ? claim.id
            : deriveCriterionId(claim.id);
          if (!boundIds.has(id)) {
            return { text: claim.id, status: "claim_only" as const };
          }
          return {
            text: claim.id,
            status: factsUpToNow.get(id)?.status === "verified"
              ? "verified" as const
              : "unverified" as const,
          };
        }),
      checks: view.verificationFlags.map((flag) => ({
        check: flag.check,
        severity: flag.severity,
        verdict: flag.severity === "error" ? "failed" as const : flag.severity as "warn" | "info",
      })),
      acceptance: view.evidencePosture?.acceptance ?? null,
      checkpoints: [
        ...(view.beforeCheckpoint ? [view.beforeCheckpoint] : []),
        ...view.checkpoints,
      ].map((ref) => ({
        checkpoint_id: ref.checkpointId,
        role: ref.role,
        round: ref.round,
        content_hash: ref.contentHash,
      })),
      restore: view.restore
        ? {
            directive_transaction_id: view.restore.directiveTransactionId,
            redo_round: view.restore.redoRound,
            verified_at: view.restore.verifiedAt,
          }
        : null,
      restore_verified: view.restore !== null,
      submission: {
        record: receipt.record,
        entered_history: receipt.entered_history,
        diagnostics: receipt.diagnostics,
        saved_not_expanded: receipt.reports
          .filter((report) => report.handling === "saved_not_expanded")
          .map((report) => report.path),
        effects: receipt.effects,
        verification: {
          evidence_posture: receipt.verification.evidence_posture,
          checks: receipt.verification.checks,
        },
        files_reconciliation: receipt.files_reconciliation,
        recovery_checkpoint: receipt.recovery_checkpoint ?? null,
        prompt: receipt.prompt
          ? {
              level: receipt.prompt.level,
              dropped_sections: receipt.prompt.dropped_sections,
            }
          : null,
      },
    });
  }

  // ── Operator acceptance axis — the verification skeleton for bound
  //    criteria ──────────────────────────────────────────────────────────
  const latestAcceptance = [...views].reverse()
    .find((view) => view.evidencePosture?.acceptance)?.evidencePosture
    ?.acceptance ?? null;
  const acceptanceSummary: AuditAcceptanceSummary = {
    criteria: (latestAcceptance?.criteria ?? []).map((criterion) => {
      const fact = carriedFacts.get(criterion.id);
      return {
        id: criterion.id,
        status: criterion.status,
        commands: [...criterion.commands],
        round: fact?.round ?? 0,
      };
    }),
    bound: latestAcceptance?.criteria.length ?? 0,
    verified: latestAcceptance?.verifiedCount ?? 0,
    insufficient: latestAcceptance?.insufficientCount ?? 0,
    contradicted: latestAcceptance?.contradictedCount ?? 0,
  };

  // ── Gates: latest decision wins; opened-without-decision stays open ────
  const decisionsByGate = new Map<string, AuditGate>();
  const openedGates = new Map<string, {
    description: string;
    kind: "user" | "agent" | null;
    round: number;
  }>();
  for (const entry of ordered) {
    const gateId = String(entry.gate_id ?? "");
    if (!gateId) continue;
    if (entry.task_type === "gate_decision" && isRecord(entry.gate_decision)) {
      const decision = entry.gate_decision as Record<string, unknown>;
      decisionsByGate.set(gateId, {
        gateId,
        kind: decision.kind === "agent" ? "agent" : "user",
        actionHash: typeof decision.actionHash === "string" ? decision.actionHash : "",
        approved: decision.approved === true,
        decidedAt: typeof decision.decidedAt === "string" ? decision.decidedAt : "",
        round: entryRound(entry),
      });
    } else if (entry.task_type === "gate_opened") {
      openedGates.set(gateId, {
        description: displayGateAction(entry, gateId),
        // v4.0.9: the recorded structured kind is the only classification
        // source. A record without one is not counted as a user gate.
        kind: entry.gate_kind === "user"
          ? "user"
          : entry.gate_kind === "agent" ? "agent" : null,
        round: entryRound(entry),
      });
    }
  }
  const gates = [...decisionsByGate.values()];
  const unresolvedUserGates: string[] = [];
  for (const [gateId, opened] of openedGates) {
    if (decisionsByGate.has(gateId)) continue;
    if (opened.kind === "user") {
      unresolvedUserGates.push(`${gateId} (round ${opened.round}): ${opened.description}`);
    }
  }

  // ── Sequence integrity (P0) ────────────────────────────────────────────
  let sequenceComplete = true;
  let provenanceAvailable = store !== undefined;
  if (store) {
    try {
      const sequences = eventSequence(store, loopId);
      const max = sequences.length > 0 ? Math.max(...sequences) : 0;
      sequenceComplete = sequences.length === max;
    } catch (error) {
      sequenceComplete = false;
      if (!(error instanceof StorageCorruptionError)) throw error;
    }
  }

  // ── Criteria accounting: the objective declares; only BOUND criteria can
  //    be machine-evidenced. Everything else is claim-only. ────────────────
  const declaredIds = new Set(
    (operatorAcceptance?.success_criteria ?? []).map(deriveCriterionId),
  );
  const verifiedBound = [...boundIds].filter((id) =>
    carriedFacts.get(id)?.status === "verified");

  // v4.0.3: the terminal posture is a fact; the verdict is the verification
  // view over structure + posture, never a copy of the Agent's claim.
  const lastView = views.length > 0 ? views[views.length - 1] : undefined;
  const terminalPosture = lastView?.evidencePosture?.status ?? null;
  const terminalAcceptance = lastView?.evidencePosture?.acceptance ?? null;
  let verdict: AuditResult["verdict"] = "passed";
  if (rounds.some((round) => round.checks.some((check) => check.verdict === "failed")) ||
      acceptanceSummary.contradicted > 0 ||
      terminalPosture === "contradicted") {
    verdict = "contradicted";
  } else if (
    !history.governance.valid ||
    history.governance.terminal !== null ||
    unresolvedUserGates.length > 0 ||
    (terminalAcceptance !== null &&
      (terminalAcceptance.insufficientCount > 0 ||
        terminalAcceptance.contradictedCount > 0)) ||
    terminalPosture === "insufficient" ||
    terminalPosture === "unknown"
  ) {
    verdict = "incomplete";
  }

  return {
    loopId,
    verdict,
    evidenceVerdict: terminalPosture,
    rounds,
    rollbacks: rollbacks.map((view) => ({
      round: view.round,
      transactionId: view.transactionId ?? view.roundId,
      redoRound: view.recovery?.target.redo_round ?? 0,
      targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
      reason: view.recovery?.reason ?? "",
      observedSkippedFiles: [...(view.recovery?.observed_skipped_files ??
        view.recovery?.skipped_files ?? [])],
      reportedSkippedFiles: [...(view.recovery?.reported_skipped_files ?? [])],
      skippedFiles: [...(view.recovery?.skipped_files ?? [])],
      abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
      failedRounds: [...(view.recovery?.failed_rounds ?? [])],
      preservedDiscoveries: [...(view.recovery?.skipped_discoveries ?? [])],
      approaches: [...(view.recovery?.approaches ?? [])],
      wrongAssumptions: [...(view.recovery?.wrong_assumptions ?? [])],
    })),
    gates,
    unresolvedUserGates,
    acceptance: acceptanceSummary,
    criteria: {
      declared: declaredIds.size,
      bound: boundIds.size,
      verified: verifiedBound.length,
      claim_only: Math.max(0, declaredIds.size - boundIds.size),
    },
    sequenceComplete,
    provenanceAvailable,
    governance: {
      valid: history.governance.valid,
      invalidReason: history.governance.invalidReason,
      terminal: history.governance.terminal,
      rejection: history.governance.rejection,
      events: history.governanceEvents,
      unavailable: history.governanceUnavailable,
    },
    legacyRounds: history.legacyRounds.map((item) => item.round),
  };
}
