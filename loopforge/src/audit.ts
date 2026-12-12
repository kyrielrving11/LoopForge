/** v2.12 / v4.1.5: Read-only, replayable end-of-loop audit.
 *
 *  Positioning vs loopforge_replay: replay is the factual timeline (what
 *  happened per round); audit adds record integrity and the loop-level facts
 *  that are not round rows (operator assistance, terminal reason). Everything
 *  is derived from committed vault entries — audit never writes.
 *
 *  v4.1.4: the audit no longer judges the work. `integrity` answers one
 *  question — is the committed record itself intact (valid governance
 *  projection, complete round sequence, readable governance documents)?
 *  Command failures, entrypoint changes and the termination reason are listed
 *  as FACTS and never change `integrity`. Agent claims are listed verbatim as
 *  declarations.
 */

import { deriveCommittedSubmissionView } from "./submission-receipt.js";
import { committedMemoryEffects } from "./loop-memory.js";
import type {
  EvidencePosture,
  SubmissionDiagnostic,
} from "./protocol.js";
import type { SubmissionReceipt } from "./protocol.js";
import type { CommittedHistory } from "./history.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";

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

export interface AuditResult {
  loopId: string;
  /** Record integrity only. `broken` iff the governance projection is
   *  invalid, the round sequence is incomplete, or a governance document is
   *  unreadable. Command failures and entrypoint changes never change it. */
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
  /** Committed loop-level decisions, derived from the same history window as
   *  every other read surface. */
  governance: {
    valid: boolean;
    invalidReason: string | null;
    terminal: CommittedHistory["governance"]["terminal"];
    events: CommittedHistory["governanceEvents"];
    unavailable: CommittedHistory["governanceUnavailable"];
  };
  /** Rounds whose persisted transaction carries a legacy schema version. They
   *  are NOT part of history (the version break is hard) — this list makes the
   *  loss visible instead of letting the loop look complete. */
  legacyRounds: number[];
  /** v4.1.5: operator-assistance exchanges and their used-by-round link. Read
   *  from the same Vault window; never round history or machine evidence. */
  operatorAssistance: ReturnType<typeof deriveOperatorAssistanceAudit>;
}

/** Build the audit from the ONE committed-history window. Pure, read-only.
 *  v4.1.7: sequence completeness is structural (the directory references
 *  dense, validated segments), so the audit no longer takes a store. */
export function buildAudit(
  loopId: string,
  history: CommittedHistory,
): AuditResult {
  // A multi-loop entry list must not leak another loop's entries into this
  // audit. A loop-scoped loader supplies an already-scoped window; this
  // filter keeps direct callers isolated too.
  const loopEntries = history.entries.filter((entry) =>
    entry.loop_id === loopId ||
    String(entry.task_id ?? "").startsWith(`loop:${loopId}:`));
  const views = history.rounds;
  const rollbacks = history.directives;
  // ONE replay for every receipt effect; a non-composing fold throws here,
  // exactly as the per-view receipt did.
  const memoryEffects = committedMemoryEffects(history);

  const rounds: AuditRound[] = [];
  const commandFailures: AuditResult["commandFailures"] = [];
  const entrypointChanges: AuditResult["entrypointChanges"] = [];
  for (const view of views) {
    const round = view.round;
    const receipt = deriveCommittedSubmissionView(view, views, rollbacks, {
      memoryEffect: memoryEffects.get(view) ?? null,
    });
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

  // ── Record integrity: structure only. ──────────────────────────────────
  const integrity: AuditResult["integrity"] =
    history.governance.valid &&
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
    commandFailures,
    entrypointChanges,
    governance: {
      valid: history.governance.valid,
      invalidReason: history.governance.invalidReason,
      terminal: history.governance.terminal,
      events: history.governanceEvents,
      unavailable: history.governanceUnavailable,
    },
    legacyRounds: history.legacyRounds.map((item) => item.round),
    operatorAssistance: deriveOperatorAssistanceAudit(
      loopEntries,
      views,
      history.governance.terminal !== null,
    ),
  };
}
