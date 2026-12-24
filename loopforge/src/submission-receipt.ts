/** v3.9.1 — the submission receipt.
 *
 * A receipt is a READ-ONLY projection: it compares existing derivations and
 * reports what the transaction actually did. It is never persisted as its own
 * ledger; a committed round's receipt is rebuilt from its transaction snapshot
 * plus the shared `CommittedRoundView` window.
 *
 * The three facts are deliberately separate:
 *   - reports:   what was saved (or dropped/truncated/not applied);
 *   - effects:   which derived state actually changed;
 *   - verification: what the machine observed/verified.
 * A saved report is never a verified fact.
 */

import { newSources } from "./round-sources.js";
import type {
  PromptArtifact,
  RecoveryDirective,
  SelfEvaluation,
  SubmissionDiagnostic,
  SubmissionReceipt,
  SubmissionReceiptSummary,
  SubmissionReportHandling,
} from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
import type { RoundProcessResult } from "./round-coordinator.js";
import {
  evaluationMemoryBase,
  loopMemoryEffect,
  recoveryMemoryEffect,
  type LoopMemoryEffect,
} from "./loop-memory.js";
import {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  rootBranchId,
} from "./round-transaction.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedRoundView } from "./committed-round.js";
import { rollbackEvidencePosture } from "./evidence-posture.js";
import { fieldGuide } from "./submission-guidance.js";
import { effectiveOutcome } from "./self-eval.js";
import { deriveFieldAccounting } from "./field-accounting.js";
import {
  deriveConstraintId,
  normalizeText,
} from "./token-utils.js";

export interface ReceiptFacts {
  /** The next compile's active constraint set, or null when not observed. */
  constraintsActiveAfter: string[] | null;
  /** The next compile's effective retired set, or null when not observed. */
  constraintsRetiredAfter: string[] | null;
}

export interface ReceiptInput {
  snapshot: RoundTransactionSnapshot;
  selfEval: SelfEvaluation;
  pr: RoundProcessResult;
  disposition: SubmissionReceipt["disposition"];
  diagnostics: SubmissionDiagnostic[];
  submittedFields: string[];
  facts: ReceiptFacts;
  nextArtifact?: PromptArtifact | null;
  /** The round delta (already derived) used by the files reconciliation. */
  evidenceDeltas: ObservationDelta[];
  /** The pending rollback directive governing this submission, captured
   *  before a redo commit (it stops being "pending" once the child round
   *  commits). Null/absent for ordinary submissions. */
  recoveryDirective?: RecoveryDirective | null;
  /** v4.0.3: the restore outcome from the run that produced this receipt.
   *  It is the SAME verified-restore fact the top-level `recovery.restore`
   *  reports; a committed redo falls back to its snapshot marker. */
  recoveryRestoreVerified?: boolean;
  /** v4.1.1: what the committed memory_patch changed, or null when none was
   *  submitted or nothing committed. */
  memoryEffect?: LoopMemoryEffect | null;
}

const HANDLING_PRIORITY: Record<SubmissionReportHandling, number> = {
  "not_applied": 6,
  "dropped": 5,
  "truncated": 4,
  "normalized": 3,
  "saved_not_expanded": 2,
  "saved": 1,
};

function stronger(
  left: SubmissionReportHandling,
  right: SubmissionReportHandling,
): SubmissionReportHandling {
  return HANDLING_PRIORITY[right] > HANDLING_PRIORITY[left] ? right : left;
}

function combineDetail(left?: string, right?: string): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return `${left}; ${right}`;
}

function baseReportHandling(
  path: string,
  input: ReceiptInput,
): { handling: SubmissionReportHandling; detail?: string } {
  if (input.disposition === "rejected" || input.disposition === "terminated") {
    return { handling: "not_applied" };
  }
  if (input.disposition === "recovery") {
    return { handling: "not_applied" };
  }
  const guide = fieldGuide(path);
  if (guide?.reportOnly) {
    return {
      handling: "saved_not_expanded",
      detail: "saved as a report; it does not change derived state automatically",
    };
  }
  return { handling: "saved" };
}

/** Build a receipt from explicitly supplied before/after facts. */
export function deriveSubmissionReceipt(input: ReceiptInput): SubmissionReceipt {
  const { selfEval, pr, disposition } = input;
  const enteredHistory = disposition === "accepted" || disposition === "stopped";
  const record: SubmissionReceipt["record"] =
    disposition === "accepted" || disposition === "stopped"
      ? "committed"
      : disposition === "recovery"
        ? "rollback_directive"
        : "none";
  // The redo's checkpoint is the verified restore result. A warn (e.g. the
  // claimed files overlap the skipped set) is guidance, not a failed restore.
  // Present whenever a pre-existing directive governed this submission. A
  // rollback directive's own receipt passes no directive (`recover()`); a redo
  // that itself triggers another rollback still carries the checkpoint it was
  // judged against.
  const recoveryCheckpoint = input.recoveryDirective
    ? {
        checkpoint_id: input.recoveryDirective.target.checkpoint_id,
        redo_round: input.recoveryDirective.target.redo_round,
        reason: input.recoveryDirective.reason,
        restore_verified: input.recoveryRestoreVerified ??
          (input.snapshot.restore?.directiveTransactionId ===
            input.recoveryDirective.transaction_id),
      }
    : null;

  // ── reports ────────────────────────────────────────────────────────────
  const accounting = deriveFieldAccounting({
    submittedFields: input.submittedFields,
    normalizationDiagnostics: input.diagnostics,
    evaluation: selfEval,
  });
  const retained = new Set(accounting.retained);
  const reports = new Map<string, {
    path: string;
    handling: SubmissionReportHandling;
    detail?: string;
  }>();
  for (const path of input.submittedFields) {
    const base = baseReportHandling(path, input);
    const detail = !retained.has(path) && accounting.incomplete &&
        base.handling !== "not_applied"
      ? combineDetail(base.detail, "retention unknown (diagnostics were truncated)")
      : base.detail;
    reports.set(path, {
      path,
      handling: base.handling,
      ...(detail ? { detail } : {}),
    });
  }
  for (const diagnostic of input.diagnostics) {
    if (diagnostic.handling === "rejected") continue;
    const existing = reports.get(diagnostic.path);
    if (existing) {
      // A partial array loss must not downgrade a retained field: the field
      // survived with some entries. Keep its handling and surface the loss as
      // a detail instead.
      if (retained.has(diagnostic.path) && diagnostic.handling === "dropped") {
        existing.detail = combineDetail(existing.detail, diagnostic.detail);
        continue;
      }
      if (existing.handling === "not_applied") {
        existing.detail = diagnostic.detail;
      } else {
        existing.handling = stronger(existing.handling, diagnostic.handling);
        existing.detail = diagnostic.detail;
      }
    } else {
      reports.set(diagnostic.path, {
        path: diagnostic.path,
        handling: diagnostic.handling,
        detail: diagnostic.detail,
      });
    }
  }

  // ── effects ────────────────────────────────────────────────────────────
  const diffApplied = disposition === "accepted" || disposition === "stopped";
  const declared = diffApplied ? [...(selfEval.discovered_constraints ?? [])] : [];
  const rawRetracted = diffApplied
    ? [...(selfEval.retracted_constraints ?? [])]
    : [];
  const activeAfter = input.facts.constraintsActiveAfter;
  const retiredAfter = input.facts.constraintsRetiredAfter;
  const activationObserved = diffApplied && activeAfter !== null;
  const retractionObserved = diffApplied && retiredAfter !== null;
  // Effective retractions come from the next compile — the same resolver the
  // compiler used. Unknown/no-op targets are listed separately, never as
  // "retracted".
  const retracted = retractionObserved ? [...retiredAfter!] : [];
  const retractedKeys = new Set(retracted.map((text) => normalizeText(text)));
  const retractedIds = new Set(retracted.map((text) => deriveConstraintId(text)));
  const notRetracted = retractionObserved
    ? rawRetracted.filter((item) =>
        !retractedKeys.has(normalizeText(item)) &&
        !retractedIds.has(item))
    : [];
  const notExpanded = activationObserved
    ? declared.filter((item) =>
        !activeAfter!.some((active) => normalizeText(active) === normalizeText(item)))
    : [];
  const rollback = pr.action === "recovery"
    ? {
        redo_round: pr.recovery?.target.redo_round ??
          Math.max(1, input.snapshot.round),
        target_checkpoint_id: pr.recovery?.target.checkpoint_id ?? "",
        ...(pr.recovery ? { backup: pr.recovery.backup, directive_transaction_id: pr.recovery.transaction_id } : {}),
        skipped_files: [...(pr.recovery?.skipped_files ?? [])],
        abandoned_rounds: [...(pr.recovery?.abandoned_rounds ?? [])],
        ...(pr.recovery?.reason ? { reason: pr.recovery.reason } : {}),
      }
    : null;
  // ── verification ───────────────────────────────────────────────────────
  // v4.1.4: the receipt reads the ONE observation posture the transaction
  // persisted. An accepted round has no findings; only a rejected/terminated
  // attempt does.
  const posture = pr.evidencePosture;

  return {
    round_id: input.snapshot.roundId,
    attempt: input.snapshot.attempt,
    disposition,
    record,
    entered_history: enteredHistory,
    agent_outcome: effectiveOutcome(selfEval),
    objective_refinement: selfEval.objective_refinement ?? null,
    // v4.0.4: derived read-view field. `loop_stop_reason` is the SAME
    // `pr.stopReason` every other live surface reports; it is not persisted
    // in the receipt and is never a second source.
    loop_stop_reason: pr.stopReason ?? null,
    ...(recoveryCheckpoint ? { recovery_checkpoint: recoveryCheckpoint } : {}),
    reports: [...reports.values()],
    effects: {
      constraints_declared: declared,
      constraints_retracted: retracted,
      constraints_retraction: retractionObserved ? "observed" : "not_observed",
      constraints_not_retracted: notRetracted,
      constraints_activation: activationObserved ? "observed" : "not_observed",
      constraints_active_after: activationObserved ? activeAfter : null,
      constraints_not_expanded: notExpanded,
      memory: input.memoryEffect ?? null,
      rollback,
    },
    verification: {
      evidence_posture: posture,
      // Only a rejected/terminated attempt carries findings.
      checks: (disposition === "rejected" || disposition === "terminated"
        ? pr.verificationFlags ?? []
        : []).map((flag) => ({
          field: flag.field,
          check: flag.check,
          severity: flag.severity,
          detail: flag.detail,
          ...(flag.ref ? { ref: flag.ref } : {}),
        })),
    },
    prompt: input.nextArtifact
      ? {
          level: input.nextArtifact.level,
          dropped_sections: [...input.nextArtifact.droppedSections],
          // v4.0.2: the SAME artifact fact the next prompt was compiled with.
          context_mode: input.nextArtifact.contextMode,
          context_reason: input.nextArtifact.contextReason,
          // v4.0.5: host input this prompt carried, projected from the same
          // artifact; live and committed receipts share this source.
          current_user_instruction:
            input.nextArtifact.currentUserInstruction ?? null,
        }
      : null,
    diagnostics: input.diagnostics,
  };
}

/** v4.1.1: the model-facing summary of a receipt (`SubmissionReceiptSummary`).
 *  A pure projection: it derives nothing and only omits what the next prompt
 *  already shows, what echoes the Agent's own report, and what is empty. */
export function summarizeSubmissionReceipt(
  receipt: SubmissionReceipt,
): SubmissionReceiptSummary {
  const reports = receipt.reports.filter((report) =>
    report.detail !== undefined ||
    (report.handling !== "saved" && report.handling !== "not_applied"));
  const effects = receipt.effects;
  const changed: NonNullable<SubmissionReceiptSummary["effects"]> = {
    ...(effects.constraints_declared.length > 0
      ? { constraints_declared: [...effects.constraints_declared] }
      : {}),
    ...(effects.constraints_retracted.length > 0
      ? { constraints_retracted: [...effects.constraints_retracted] }
      : {}),
    ...(effects.constraints_not_retracted.length > 0
      ? { constraints_not_retracted: [...effects.constraints_not_retracted] }
      : {}),
    ...(effects.constraints_not_expanded.length > 0
      ? { constraints_not_expanded: [...effects.constraints_not_expanded] }
      : {}),
    ...(effects.memory ? { memory: structuredClone(effects.memory) } : {}),
    ...(effects.rollback ? { rollback: structuredClone(effects.rollback) } : {}),
  };
  return {
    round_id: receipt.round_id,
    attempt: receipt.attempt,
    disposition: receipt.disposition,
    ...(receipt.loop_stop_reason
      ? { loop_stop_reason: receipt.loop_stop_reason }
      : {}),
    ...(receipt.recovery_checkpoint
      ? { recovery_checkpoint: { ...receipt.recovery_checkpoint } }
      : {}),
    ...(reports.length > 0
      ? { reports: reports.map((report) => ({ ...report })) }
      : {}),
    ...(Object.keys(changed).length > 0 ? { effects: changed } : {}),
  };
}

/** v4.1.7: a caller that already replayed the history once (audit, explain)
 *  supplies the view's receipt memory effect. `memoryEffect: null` is a real
 *  precomputed "no effect"; omitting the options object keeps the historical
 *  per-view computation path (public API). */
export interface CommittedReceiptOptions {
  memoryEffect?: LoopMemoryEffect | null;
}

/** Rebuild the same receipt from committed history. No new persistence and
 *  no second history: `allViews` is the loader's current-branch evaluation
 *  window. `rollbacks` is the loader's directive chain; it supplies the
 *  directive that governed a redo after that redo has committed. */
export function deriveCommittedSubmissionView(
  view: CommittedRoundView,
  allViews: ReadonlyArray<CommittedRoundView>,
  rollbacks: ReadonlyArray<CommittedRoundView> = [],
  options?: CommittedReceiptOptions,
): SubmissionReceipt {
  const beforeRounds = allViews.filter((item) => item.round < view.round);
  const next = allViews.find((item) => item.round === view.round + 1) ?? null;
  const selfEval = view.evaluation ?? {
    outcome: view.agentOutcome ?? "failed",
    output_summary: "",
    should_continue: view.action === "continue",
    memory_patch: { upsert: [], remove: [] },
  };
  const fallbackPosture = view.evidencePosture ?? {
    // A hand-built view that predates the posture carries no machine claim;
    // a not_applicable posture is the honest projection, never a guess.
    ...rollbackEvidencePosture(view.round),
    kind: "evaluation" as const,
  };
  const pr: RoundProcessResult = view.result ?? {
    action: view.action,
    ...(view.recovery ? { reason: view.recovery.reason, recovery: view.recovery } : {}),
    agentOutcome: view.agentOutcome,
    evidencePosture: fallbackPosture,
  } as RoundProcessResult;
  const disposition: SubmissionReceipt["disposition"] =
    view.kind === "rollback"
      ? "recovery"
      : view.action === "stop"
        ? "stopped"
        : "accepted";
  const submittedFields = view.submittedFields;
  // A rollback directive's own receipt has no checkpoint to report; an
  // evaluation round on the directive's child branch at `redo_round` is the
  // redo that was restored for.
  const recoveryDirective = view.kind === "rollback"
    ? null
    : [...rollbacks].reverse().find((item) =>
        item.recovery !== null && item.recovery !== undefined &&
        item.recovery.target.redo_round === view.round &&
        (!view.branchId || item.recovery.transaction_id === view.branchId),
      )?.recovery ?? null;
  const snapshot: RoundTransactionSnapshot = {
    schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
    sources: view.sources ?? newSources(view.loopId, view.branchId ?? rootBranchId(view.loopId), view.round),
    branchId: view.branchId ?? rootBranchId(view.loopId),
    transactionId: view.transactionId ?? view.roundId,
    kind: view.kind ?? "evaluation",
    roundId: view.roundId,
    loopId: view.loopId,
    round: view.round,
    attempt: view.attempt,
    phase: "committed",
    beforeEvidence: view.beforeEvidence,
    afterEvidence: view.afterEvidence,
    ...(view.beforeCheckpoint ? { beforeCheckpoint: view.beforeCheckpoint } : {}),
    ...(view.checkpoints.length > 0 ? { checkpoints: view.checkpoints } : {}),
    ...(view.restore ? { restore: view.restore } : {}),
    ...(view.operatorAcceptance ? { operatorAcceptance: view.operatorAcceptance } : {}),
    ...(view.compiled ? { compiled: view.compiled } : {}),
    evaluation: view.evaluation ?? undefined,
    // v4.1.4: the synthesized snapshot must carry the committed dreams, or
    // the rebuilt receipt would measure the evaluation against a base that
    // never saw them.
    dreams: view.dreams,
    // v4.1.5: the same artifact reference the committed round carried.
    operatorAssistanceRequestIds: [
      ...(view.promptArtifact?.operatorAssistanceRequestIds ?? []),
    ],
    result: view.result ?? undefined,
    ...(view.normalizationDiagnostics.length > 0
      ? { normalizationDiagnostics: view.normalizationDiagnostics }
      : {}),
    ...(view.submittedFields.length > 0 ? { submittedFields: view.submittedFields } : {}),
    createdAt: 0,
    updatedAt: 0,
  };
  return deriveSubmissionReceipt({
    snapshot,
    selfEval,
    pr,
    disposition,
    diagnostics: view.normalizationDiagnostics,
    submittedFields,
    facts: {
      // A stopped/recovery round has no next compile to attribute an
      // active set to. A continue round uses the next round's stamped set.
      constraintsActiveAfter: disposition === "accepted"
        ? next?.activeConstraints ?? null
        : null,
      constraintsRetiredAfter: disposition === "accepted"
        ? next?.compiledRetirements ?? null
        : null,
    },
    nextArtifact: next?.promptArtifact ?? null,
    evidenceDeltas: view.observationDelta,
    recoveryDirective,
    // A directive's patch is measured against its own recovery base (the fold
    // at its redo round, before it existed); an evaluation's patch against the
    // fold below its round. A caller that already replayed supplies the value.
    memoryEffect: options && "memoryEffect" in options
      ? options.memoryEffect ?? null
      : view.kind === "rollback"
        ? view.recovery
          ? recoveryMemoryEffect({ rounds: allViews, directives: rollbacks }, view.recovery)
          : null
        : loopMemoryEffect(
            evaluationMemoryBase(
              { rounds: beforeRounds, directives: rollbacks },
              view.round,
              view.dreams,
            ),
            view.evaluation?.memory_patch,
          ),
  });
}
