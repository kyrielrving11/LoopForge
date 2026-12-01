/** v2.12 / v4.1.4: Read-only, replayable end-of-loop audit.
 *
 *  Positioning vs loopforge_replay: replay is the factual timeline (what
 *  happened per round); audit adds record integrity and the loop-level facts
 *  that are not round rows (gates, decisions, terminal reason). Everything is
 *  derived from committed vault entries — audit never writes.
 *
 *  v4.1.4: the audit no longer judges the work. `integrity` answers one
 *  question — is the committed record itself intact (valid governance
 *  projection, complete round sequence, readable governance documents)?
 *  Command failures, entrypoint changes, unapproved gates and the termination
 *  reason are listed as FACTS and never change `integrity`. Agent claims are
 *  listed verbatim as declarations.
 */

import type { LoopStore } from "./loop-store.js";
import { eventSequence, StorageCorruptionError } from "./loop-store.js";
import { auditOrder } from "./cognitive-governance.js";
import type { VaultEntry } from "./loop-store.js";
import {
  entryRound,
  isRecord,
} from "./token-utils.js";
import { deriveCommittedSubmissionView } from "./submission-receipt.js";
import type {
  EvidencePosture,
  SubmissionDiagnostic,
} from "./protocol.js";
import type { SubmissionReceipt } from "./protocol.js";
import type { CommittedHistory } from "./history.js";

export interface AuditRound {
  round: number;
  agentOutcome: string;
  /** The Agent's blocker text, verbatim (report only). */
  blocker: string | null;
  /** The Agent's committed working-objective refinement, if any. */
  objectiveRefinement: string | null;
  evidencePosture: EvidencePosture | null;
  /** The Agent's advisory criterion claims, verbatim declarations. */
  claims: Array<{ id: string; outcome: string }>;
  /** v4.1.4: how many dreams this round committed. */
  memoryDreams: number;
  /** Committed recovery material that history can still discover. */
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
  /** Compact submission accounting. */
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

export interface AuditResult {
  loopId: string;
  /** Record integrity only. `broken` iff the governance projection is
   *  invalid, the round sequence is incomplete, or a governance document is
   *  unreadable. Command failures and unapproved gates never change it. */
  integrity: "intact" | "broken";
  rounds: AuditRound[];
  /** Committed rollback directives — events, never normal rounds. */
  rollbacks: Array<{
    round: number;
    transactionId: string;
    redoRound: number;
    targetCheckpointId: string;
    reason: string;
    /** Machine-observed files that differ from the restored checkpoint. */
    skippedFiles: string[];
    abandonedRounds: number[];
    /** Loop Memory ids carried by the directive. */
    memoryUpsertedIds: string[];
  }>;
  gates: AuditGate[];
  unresolvedUserGates: string[];
  /** Observation facts listed for the reader; never verdicts. */
  commandFailures: Array<{
    round: number;
    commandId: string;
    status: string;
    exitCode: number | null;
  }>;
  entrypointChanges: Array<{
    round: number;
    commandId: string;
  }>;
  sequenceComplete: boolean;
  /** False when no LoopStore was provided (sequence/provenance degraded). */
  provenanceAvailable: boolean;
  /** Committed loop-level decisions, derived from the same history window as
   *  every other read surface. */
  governance: {
    valid: boolean;
    invalidReason: string | null;
    terminal: CommittedHistory["governance"]["terminal"];
    rejection: CommittedHistory["governance"]["rejection"];
    events: CommittedHistory["governanceEvents"];
    unavailable: CommittedHistory["governanceUnavailable"];
  };
  /** Rounds whose persisted transaction carries a legacy schema version. They
   *  are NOT part of history (the version break is hard) — this list makes the
   *  loss visible instead of letting the loop look complete. */
  legacyRounds: number[];
}

/** Structured gate records store the canonical JSON of the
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

  const rounds: AuditRound[] = [];
  const commandFailures: AuditResult["commandFailures"] = [];
  const entrypointChanges: AuditResult["entrypointChanges"] = [];
  for (const view of views) {
    const round = view.round;
    const receipt = deriveCommittedSubmissionView(view, views, rollbacks);
    for (const command of view.evidencePosture?.commands ?? []) {
      if (command.status !== "passed") {
        commandFailures.push({
          round,
          commandId: command.commandId,
          status: command.status,
          exitCode: command.exitCode,
        });
      }
      if (command.entrypointChanged === true) {
        entrypointChanges.push({ round, commandId: command.commandId });
      }
    }
    rounds.push({
      round,
      agentOutcome: view.agentOutcome ?? "unknown",
      blocker: view.evaluation?.blocker ?? null,
      objectiveRefinement: view.objectiveRefinement ?? null,
      evidencePosture: view.evidencePosture,
      claims: (view.claims ?? []).map((claim) => ({
        id: claim.id,
        outcome: claim.outcome,
      })),
      memoryDreams: view.dreams.length,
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
        // The recorded structured kind is the only classification source. A
        // record without one is not counted as a user gate.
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

  // ── Sequence integrity ─────────────────────────────────────────────────
  let sequenceComplete = true;
  const provenanceAvailable = store !== undefined;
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

  // ── Record integrity: structure only. ──────────────────────────────────
  const integrity: AuditResult["integrity"] =
    history.governance.valid &&
      sequenceComplete &&
      history.governanceUnavailable.length === 0
      ? "intact"
      : "broken";

  return {
    loopId,
    integrity,
    rounds,
    rollbacks: rollbacks.map((view) => ({
      round: view.round,
      transactionId: view.transactionId ?? view.roundId,
      redoRound: view.recovery?.target.redo_round ?? 0,
      targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
      reason: view.recovery?.reason ?? "",
      skippedFiles: [...(view.recovery?.skipped_files ?? [])],
      abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
      memoryUpsertedIds: (view.recovery?.memory_patch?.upsert ?? [])
        .map((entry) => entry.id),
    })),
    gates,
    unresolvedUserGates,
    commandFailures,
    entrypointChanges,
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
