/** v3.8/v4.0.3: `loopforge explain` — the per-round "why" view.
 *
 * Read-only projection over the shared read model: committed round views,
 * the persisted evidence posture, machine observations, verification flags,
 * checkpoints/restore markers and the committed enforcement result. It never
 * rebuilds history and never writes.
 *
 * v4.0.3: the view exposes the FULL command observations (before and after)
 * with truncation metadata, so replay/explain are the complete-observation
 * read surfaces the prompt intentionally points at.
 */

import { gitRoundFacts } from "./git-facts.js";
import { selectHistory, selectedRequestIds, type HistoryQuerySummary } from "./history-query.js";
import type { HistoryFilter } from "./protocol.js";
import { deriveCommittedSubmissionView } from "./submission-receipt.js";
import { committedMemoryEffects } from "./loop-memory.js";
import type {
  EvidencePosture,
  GitObservation,
  MachineObservation,
  NextContext,
  PromptContextMode,
  PromptContextReason,
  RoundOutcome,
  StopReason,
  SubmissionReceipt,
} from "./protocol.js";
import { renderResultFacts } from "./result-facts.js";
import { formatContextBoundaryLabel } from "./round-guidance.js";
import type { CommittedHistory } from "./history.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";

export interface ExplainObservation {
  providerId: string;
  kind: string;
  phase: string;
  status: string;
  files: string[];
  /** Full machine data. Command observations carry argv/exit/streams/etc. */
  data: Record<string, unknown>;
}

export interface ExplainCheckpoint {
  checkpoint_id: string;
  role: "before" | "mid";
  round: number;
  content_hash: string;
}

export interface ExplainRound {
  round: number;
  roundId: string;
  attempt: number;
  /** Optional transaction/branch identity: a redo may reuse the same numeric
   *  round on a child branch, and these are what distinguish it. */
  branchId?: string;
  transactionId?: string;
  action: string;
  /** v4.0.4: LoopForge's committed terminal reason, when the round stopped the
   *  loop. Renamed from `stopReason` so it cannot be read as the Agent's round
   *  outcome/blocker report. */
  loopStopReason: StopReason | null;
  /** v4.0.6: the Agent-declared outcome (always declared). */
  agentOutcome: RoundOutcome | null;
  /** v4.0.6: the Agent's declared should_continue. */
  agentShouldContinue: boolean | null;
  /** v4.0.3: the ONE persisted observation posture. v4.1.4: it carries
   *  facts only — no status, success boolean or acceptance verdict. */
  evidencePosture: EvidencePosture | null;
  /** v4.0.4: the committed enforcement reason, when one was recorded. */
  enforcementReason: string | null;
  /** v4.0.2: the committed context boundary this round was compiled under.
   *  v4.0.5: `userInstruction` is the host instruction this round's prompt
   *  carried, projected from the same artifact; null means none was given. */
  context: {
    mode: PromptContextMode;
    reason: PromptContextReason;
    userInstruction: string | null;
  } | null;
  /** v4.1.2: the Agent's committed choice for the NEXT round's context (null
   *  on a stopping round). `context` above is THIS round's derived prompt
   *  boundary; this field is the decision that produced the next one. */
  nextContext: NextContext | null;
  /** The agent's own report, quoted back for audit. Present whenever the
   *  committed evaluation exists. */
  report: {
    output_summary: string;
    /** v4.0.6: the working objective the Agent refined this round, verbatim. */
    objective_refinement: string | null;
    /** v4.1.1: the ONE claims channel (`cr-` only). */
    claims: Array<{ id: string; outcome: string }>;
    worker_results: Array<{
      agent_id: string;
      sub_task: string;
      result_summary: string;
      outcome: string;
    }>;
    /** v4.0.3: the remaining Agent report fields, bounded for display. */
    discovered_constraints: string[];
    truncated: Record<string, boolean>;
  } | null;
  /** v4.1.1: the Loop Memory operations this round committed, full text
   *  (Explain is the full-history read surface; replay shows ids only). */
  memoryPatch: {
    upserted: Array<{ id: string; text: string }>;
    removed: string[];
  } | null;
  /** v4.1.4: the dreams committed with this round, in submission order, full
   *  text (Explain is the full-history read surface). */
  memoryDreams: Array<{
    upserted: Array<{ id: string; text: string }>;
    removed: string[];
  }>;
  /** v4.0.2: committed Agent reports, bounded for display. */
  retractedConstraints: string[];
  blocker: string | null;
  /** v4.0.3: BOTH sides of the round boundary, with full command data. */
  observations: {
    before: ExplainObservation[];
    after: ExplainObservation[];
  };
  /** The derived before→after delta — never persisted. */
  observationDelta: Array<{
    providerId: string;
    kind: string;
    changedFiles: string[] | null;
    beforeStatus: string | null;
    afterStatus: string | null;
    progress: {
      kind: "git" | "custom";
      coverage: {
        domain: string;
        object: string;
        scope: string;
        version: number;
      };
      state: "changed" | "unchanged" | "unknown";
      complete: boolean;
      detail?: string;
    } | null;
  }>;
  /** v3.9.1: the Git boundary facts, from the shared union selector. */
  files_changed: string[] | null;
  git_change_state: "not_applicable" | "unknown" | "observed";
  head_before: string | null;
  head_after: string | null;
  git_status: string | null;
  coverage: string | null;
  /** v3.9.7: the committed checkpoints and verified-restore marker. */
  checkpoints: ExplainCheckpoint[];
  restore: {
    directive_transaction_id: string;
    redo_round: number;
    verified_at: number;
  } | null;
  restore_verified: boolean;
  /** v3.9.1: the committed submission's receipt (same derivation as status). */
  submission: SubmissionReceipt;
  /** True when the round committed without a complete observable boundary. */
  evidenceIncomplete: boolean;
  /** Per-field clipping metadata. A true value means the displayed text is a
   *  bounded excerpt, never the committed original. */
  truncated: Record<string, boolean>;
}

/** v4.0.2: display caps for report facts. Committed originals stay in the
 *  transaction; explain is a bounded read-only view. */
function clip(text: string | undefined, maxChars: number): {
  text: string;
  truncated: boolean;
} {
  const value = text ?? "";
  return value.length > maxChars
    ? { text: value.slice(0, maxChars), truncated: true }
    : { text: value, truncated: false };
}

function clipList(
  values: ReadonlyArray<string> | undefined,
  maxChars: number,
): { values: string[]; truncated: boolean } {
  let truncated = false;
  const out = (values ?? []).map((value) => {
    const clipped = clip(value, maxChars);
    truncated ||= clipped.truncated;
    return clipped.text;
  });
  return { values: out, truncated };
}

function observationView(observation: MachineObservation): ExplainObservation {
  return {
    providerId: observation.providerId,
    kind: observation.kind,
    phase: observation.phase,
    status: observation.status,
    files: [...observation.files],
    data: { ...(observation.data as Record<string, unknown>) },
  };
}

export interface ExplainRollback {
  backup?: import("./protocol.js").RecoveryBackupRef;
  round: number;
  transactionId: string;
  redoRound: number;
  targetCheckpointId: string;
  reason: string;
  /** Machine-observed files that differ from the restored checkpoint. */
  skippedFiles: string[];
  abandonedRounds: number[];
  /** Loop Memory operations committed with this directive. */
  memoryPatch: {
    upserted: Array<{ id: string; text: string }>;
    removed: string[];
  } | null;
}

export interface ExplainResult {
  query?: HistoryQuerySummary;
  objective: { original: string; working: string; refinedAt: number | null };
  loopId: string;
  /** Only the requested round when `round` was given. */
  rounds: ExplainRound[];
  /** v3.9.6: committed rollback directives as events, never normal rounds. */
  rollbacks: ExplainRollback[];
  /** v4.0.4: rounds whose persisted envelope is an unsupported schema. They
   *  are NOT decoded into fake round rows; the count makes the loss visible
   *  instead of showing a silently empty timeline. */
  legacyRounds: number;
  /** v4.0.9: committed loop-level decisions from the same history window. */
  governance: CommittedHistory["governance"] & {
    events: CommittedHistory["governanceEvents"];
    unavailable: CommittedHistory["governanceUnavailable"];
  };
  /** v4.1.5: operator-assistance exchanges from the same Vault window. They
   *  are collaboration facts, not rounds, evidence or Loop Memory. */
  operatorAssistance: ReturnType<typeof deriveOperatorAssistanceAudit>;
}

/** Build the explain view from the ONE committed-history window. Pure and
 *  read-only. Legacy rounds and governance facts come from the same loader, so
 *  Explain never re-scans or migrates them. */
export function buildExplain(
  loopId: string,
  history: CommittedHistory,
  round?: number,
  filter?: HistoryFilter,
): ExplainResult {
  const all = history.rounds;
  const rollbacks = history.directives;
  const { rounds: selected, directives, query } = selectHistory(history, filter, round);
  // ONE replay for every selected receipt. A round bound stops the fold at
  // that round's evaluation, so later damage cannot break the explanation.
  const throughRound = selected.at(-1)?.round;
  const memoryEffects = throughRound === undefined ? new Map() :
    committedMemoryEffects(history, { throughRound });

  const rounds: ExplainRound[] = selected.map((view) => {
    const git = gitRoundFacts(view.observationDelta);
    const coverage = view.afterEvidence.find(
      (item): item is GitObservation => item.kind === "git",
    );
    const submission = deriveCommittedSubmissionView(view, all, rollbacks, {
      memoryEffect: memoryEffects.get(view) ?? null,
    });

    const reportText = clip(view.evaluation?.output_summary, 4000);
    const retracted = clipList(view.retractedConstraints, 500);
    const blocker = clip(view.evaluation?.blocker, 500);
    const objectiveRefinement = clip(view.objectiveRefinement, 1000);
    const discoveredConstraints = clipList(view.discoveredConstraints, 500);
    let workerTruncated = false;
    const workerResults = (view.evaluation?.worker_results ?? []).map((worker) => {
      const summary = clip(worker.resultSummary, 1000);
      workerTruncated ||= summary.truncated;
      return {
        agent_id: clip(worker.agentId, 200).text,
        sub_task: clip(worker.subTask, 500).text,
        result_summary: summary.text,
        outcome: worker.outcome,
      };
    });
    const checkpoints: ExplainCheckpoint[] = [
      ...(view.beforeCheckpoint ? [view.beforeCheckpoint] : []),
      ...view.checkpoints,
    ].map((ref) => ({
      checkpoint_id: ref.checkpointId,
      role: ref.role,
      round: ref.round,
      content_hash: ref.contentHash,
    }));

    return {
      round: view.round,
      roundId: view.roundId,
      attempt: view.attempt,
      ...(view.branchId ? { branchId: view.branchId } : {}),
      ...(view.transactionId ? { transactionId: view.transactionId } : {}),
      action: view.action,
      // v4.0.4: ONE source — the committed result. Explain, Replay, the
      // receipt and resume all read this same field.
      loopStopReason: view.result?.stopReason ?? null,
      agentOutcome: view.agentOutcome,
      agentShouldContinue: view.evaluation?.should_continue ?? null,
      evidencePosture: view.evidencePosture,
      enforcementReason: view.result?.enforcementReason ?? null,
      context: view.promptArtifact
        ? {
            mode: view.promptArtifact.contextMode,
            reason: view.promptArtifact.contextReason,
            userInstruction:
              view.promptArtifact.currentUserInstruction ?? null,
          }
        : null,
      nextContext: view.evaluation?.next_context ?? null,
      report: view.evaluation
        ? {
            output_summary: reportText.text,
            objective_refinement: objectiveRefinement.text || null,
            claims: (view.claims ?? [])
              .map((claim) => ({
                id: claim.id,
                outcome: claim.outcome,
              })),
            worker_results: workerResults,
            discovered_constraints: discoveredConstraints.values,
            truncated: {
              output_summary: reportText.truncated,
              worker_results: workerTruncated,
              discovered_constraints: discoveredConstraints.truncated,
            },
          }
        : null,
      memoryPatch: view.evaluation?.memory_patch
        ? {
            upserted: (view.evaluation.memory_patch.upsert ?? [])
              .map((entry) => ({ id: entry.id, text: entry.text })),
            removed: [...(view.evaluation.memory_patch.remove ?? [])],
          }
        : null,
      memoryDreams: view.dreams.map((patch) => ({
        upserted: (patch.upsert ?? [])
          .map((entry) => ({ id: entry.id, text: entry.text })),
        removed: [...(patch.remove ?? [])],
      })),
      retractedConstraints: retracted.values,
      blocker: view.evaluation?.blocker ? blocker.text : null,
      observations: {
        before: view.beforeEvidence.map(observationView),
        after: view.afterEvidence.map(observationView),
      },
      observationDelta: view.observationDelta.map((delta) => ({
        providerId: delta.providerId,
        kind: delta.kind,
        changedFiles: delta.changedFiles === null ? null : [...delta.changedFiles],
        beforeStatus: delta.before?.status ?? null,
        afterStatus: delta.after?.status ?? null,
        progress: delta.progress
          ? {
              kind: delta.progress.kind,
              coverage: { ...delta.progress.coverage },
              state: delta.progress.state,
              complete: delta.progress.complete,
              ...(delta.progress.detail ? { detail: delta.progress.detail } : {}),
            }
          : null,
      })),
      files_changed: git.changedFiles,
      git_change_state: git.state,
      head_before: git.headBefore,
      head_after: git.headAfter,
      git_status: git.status,
      coverage: typeof coverage?.data.coverage === "string"
        ? coverage.data.coverage
        : null,
      checkpoints,
      restore: view.restore
        ? {
            directive_transaction_id: view.restore.directiveTransactionId,
            redo_round: view.restore.redoRound,
            verified_at: view.restore.verifiedAt,
          }
        : null,
      restore_verified: view.restore !== null,
      submission,
      evidenceIncomplete: view.evidenceIncomplete,
      truncated: {
        retracted_constraints: retracted.truncated,
        blocker: blocker.truncated,
      },
    };
  });

  const original = history.views[0]?.operatorAcceptance?.task ?? "";
  const refined = [...all].reverse().find(view => view.objectiveRefinement);
  // Keep loop-wide identity, integrity and terminal facts. Scope detailed
  // rows only after deriving the projection against the full history.
  const assistance = deriveOperatorAssistanceAudit(
    history.entries, all, history.governance.terminal !== null,
  );
  const matches = query ? [...selected, ...directives] : [];
  const requests = selectedRequestIds(matches);
  const branches = new Set(matches.map(view => JSON.stringify([view.branchId, view.round])));
  const inScope = (item: { round: number }) => round === undefined || item.round === round;
  const restoredBy = round !== undefined && !query ? selected[0]?.restore?.directiveTransactionId : undefined;
  return {
    ...(query ? { query } : {}),
    objective: { original, working: refined?.objectiveRefinement ?? original, refinedAt: refined?.round ?? null },
    loopId,
    rounds,
    legacyRounds: history.legacyRounds.length,
    governance: {
      ...history.governance,
      events: history.governanceEvents.filter(event => query ?
        branches.has(JSON.stringify([event.branchId, event.round])) : inScope(event)),
      unavailable: history.governanceUnavailable,
    },
    operatorAssistance: {
      ...assistance,
      exchanges: assistance.exchanges.filter(item => query ? requests.has(item.requestId) : inScope(item)),
    },
    rollbacks: (restoredBy ? rollbacks.filter(view => inScope(view) ||
      view.transactionId === restoredBy) : directives).map((view) => ({
      backup: view.recovery?.backup,
      round: view.round,
      transactionId: view.transactionId ?? view.roundId,
      redoRound: view.recovery?.target.redo_round ?? 0,
      targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
      reason: clip(view.recovery?.reason, 500).text,
      skippedFiles: [...(view.recovery?.skipped_files ?? [])],
      abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
      memoryPatch: view.recovery?.memory_patch
        ? {
            upserted: (view.recovery.memory_patch.upsert ?? [])
              .map((entry) => ({ id: entry.id, text: entry.text })),
            removed: [...(view.recovery.memory_patch.remove ?? [])],
          }
        : null,
    })),
  };
}

/** Human-readable rendering of the explain view (CLI default).
 *
 *  v4.0.4: every round renders the three fact blocks (Agent report,
 *  LoopForge decision, Machine evidence) through `renderResultFacts`, then the
 *  detailed audit rows. Agent claims are labelled `(Agent report)`, the
 *  machine evidence is rendered ONLY by the shared posture formatter. No
 *  "changed"/"conflict" boolean is derived here. */
export function renderExplain(result: ExplainResult): string {
  const lines: string[] = [`Loop ${result.loopId}`];
  if (result.query) {
    const { matchedEvaluations, matchedDirectives, gitCoverage } = result.query;
    lines.push(`Matched ${matchedEvaluations} evaluations and ${matchedDirectives} rollback directives.`);
    if (gitCoverage) lines.push(`Git coverage unknown for ${gitCoverage.unknown}, not applicable for ${gitCoverage.notApplicable}.`);
  }
  // v4.0.4: a legacy round is reported, never silently omitted and never
  // decoded into a fake row.
  lines.push("Original Operator Task: " + result.objective.original, "Working Objective: " + result.objective.working + (result.objective.refinedAt ? " (R" + result.objective.refinedAt + ")" : ""));
  if (result.legacyRounds > 0) {
    lines.push(
      `${result.legacyRounds} 4.0.3 legacy round(s) not decoded; ` +
      "use inspect/raw vault.",
    );
  }
  if (!result.governance.valid) {
    lines.push(
      `Governance projection unavailable: ${result.governance.invalidReason ?? "unsupported state"}.`,
    );
  }
  if (result.governance.terminal) {
    lines.push(
      `Governance terminal: ${result.governance.terminal.stopReason} ` +
      `(${result.governance.terminal.kind}, ${result.governance.terminal.eventId}).`,
    );
  }
  if (result.operatorAssistance.exchanges.length > 0) {
    lines.push(
      "",
      "Operator Assistance (operator-provided; relayed by the Agent; not machine-verified)",
    );
    for (const exchange of result.operatorAssistance.exchanges) {
      lines.push(
        `  ${exchange.requestId} r${exchange.round}.${exchange.attempt} ` +
          `[${exchange.state}]` +
          (exchange.usedByRound !== null
            ? ` used by round ${exchange.usedByRound}`
            : ""),
        `    question (Agent report): ${exchange.question}`,
        ...(exchange.response !== null
          ? [`    operator response: ${exchange.response}`]
          : []),
        `    requested ${exchange.requestedAt}` +
          (exchange.respondedAt
            ? ` · responded ${exchange.respondedAt}`
            : ""),
      );
    }
  }
  for (const problem of result.operatorAssistance.invalid) {
    lines.push(
      `  operator assistance invalid: ${problem.taskId} — ${problem.detail}`);
  }
  for (const problem of result.operatorAssistance.unavailable) {
    lines.push(
      `  operator assistance unavailable: ${problem.taskId} ` +
        `(schema ${problem.schemaVersion})`);
  }
  for (const round of result.rounds) {
    lines.push(
      "",
      `Round ${round.round} (${round.roundId}, attempt ${round.attempt})`,
    );
    if (round.context) {
      lines.push(
        `  context: ${formatContextBoundaryLabel(
          round.context.mode,
          round.context.reason,
          { recoveryBoundary: round.restore_verified, attempt: round.attempt },
        )}`,
      );
      // v4.0.5: host input projected from the committed artifact. Bounded for
      // display; the full text stays in the artifact.
      if (round.context.userInstruction) {
        const instruction = clip(round.context.userInstruction, 500);
        lines.push(
          `  current user instruction: ${instruction.text}` +
          (instruction.truncated ? " …" : ""),
        );
      }
    }
    if (round.branchId &&
        round.branchId !== `loop:${result.loopId}:branch:root`) {
      lines.push(`  branch: ${round.branchId}`);
    }
    lines.push(
      ...renderResultFacts(
        {
          agent: {
            outcome: round.agentOutcome,
            shouldContinue: round.agentShouldContinue,
            blocker: round.blocker,
          },
          loopforge: {
            action: round.action as
              | "continue" | "stop" | "reject" | "recovery",
            loopStopReason: round.loopStopReason,
            enforcementReason: round.enforcementReason,
          },
          machine: {
            posture: round.evidencePosture,
            // Explain only decodes committed evaluation rounds.
            committed: true,
          },
        },
        "explain",
      ),
    );
    if (round.report) {
      const truncated = round.report.truncated.output_summary ? " [truncated]" : "";
      lines.push(
        `  output_summary (Agent report): ` +
        `${round.report.output_summary.slice(0, 200)}${truncated}`,
      );
      for (const claim of round.report.claims) {
        lines.push(
          `    criterion claim (Agent report): ${claim.id} → ${claim.outcome}`);
      }
      if (round.report.objective_refinement) {
        lines.push(`    objective refinement (Agent report): ${round.report.objective_refinement}`);
      }
      for (const worker of round.report.worker_results) {
        lines.push(`    worker ${worker.agent_id} (${worker.outcome}): ${worker.result_summary.slice(0, 160)}`);
      }
      for (const discovered of round.report.discovered_constraints) {
        lines.push(`    discovered constraint (Agent report): ${discovered.slice(0, 160)}`);
      }
    }
    // v4.1.4: dreams are printed before the evaluation patch, in the order
    // they folded. Each operation names the dream it belongs to.
    round.memoryDreams.forEach((dream, index) => {
      for (const entry of dream.upserted) {
        lines.push(
          `  loop memory upsert [${entry.id}] (Agent memory, dream ${index + 1}): ${entry.text}`);
      }
      for (const id of dream.removed) {
        lines.push(`  loop memory remove: ${id} (Agent memory, dream ${index + 1})`);
      }
    });
    if (round.memoryPatch) {
      for (const entry of round.memoryPatch.upserted) {
        lines.push(`  loop memory upsert [${entry.id}] (Agent memory): ${entry.text}`);
      }
      for (const id of round.memoryPatch.removed) {
        lines.push(`  loop memory remove: ${id} (Agent memory)`);
      }
    }
    for (const retraction of round.retractedConstraints) {
      lines.push(`  retracted constraint (Agent report): ${retraction.slice(0, 160)}`);
    }
    for (const observation of round.observations.after) {
      lines.push(`  observation: ${observation.providerId} [${observation.status}] ${observation.files.length} file(s)`);
      if (observation.kind === "command") {
        const data = observation.data as Record<string, unknown>;
        const argv = Array.isArray(data.argv) ? data.argv.join(" ") : "";
        const exit = data.exitCode === null || data.exitCode === undefined
          ? "no exit code"
          : `exit ${String(data.exitCode)}`;
        lines.push(`    command: ${String(data.commandId ?? observation.providerId)} — ${argv} (${exit})`);
      }
    }
    for (const checkpoint of round.checkpoints) {
      lines.push(`  checkpoint: ${checkpoint.checkpoint_id} (${checkpoint.role}, R${checkpoint.round})`);
    }
    if (round.restore_verified) {
      lines.push(`  restore: verified (redo R${round.restore?.redo_round ?? "?"})`);
    }
    if (round.evidenceIncomplete) {
      lines.push("  Evidence boundary: INCOMPLETE — no after-phase observations");
    }
  }
  for (const rollback of result.rollbacks) {
    if (rollback.backup) lines.push("Export backup: loopforge recovery export --loop " + result.loopId + " --transaction " + rollback.transactionId + " --output DIR");
    lines.push(
      "",
      `Rollback R${rollback.round} → redo R${rollback.redoRound}` +
      `, checkpoint ${rollback.targetCheckpointId}`,
    );
    if (rollback.reason) {
      lines.push(`  reason: ${rollback.reason.slice(0, 200)}`);
    }
    if (rollback.abandonedRounds.length > 0) {
      lines.push(`  abandoned rounds: R${rollback.abandonedRounds.join(", R")}`);
    }
    if (rollback.skippedFiles.length > 0) {
      lines.push(
        `  machine-observed skipped files: ${rollback.skippedFiles.length} ` +
        "(paths in the state file §Recovery)",
      );
    }
    if (rollback.memoryPatch) {
      for (const entry of rollback.memoryPatch.upserted) {
        lines.push(`  loop memory upsert [${entry.id}] (Agent memory): ${entry.text}`);
      }
    }
  }
  return lines.join("\n");
}
