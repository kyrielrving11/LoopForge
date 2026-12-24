/** ReplayBackend — time-travel queries over committed rounds.
 *
 * Depends on LoopStore interface — no direct filesystem access.
 * Every query loads the same committed history once and reads the branch's
 * `CommittedRoundView`s; there is no second decode pass and no synthesized
 * lineage-shaped entry.
 */

import type { LoopStore } from "./loop-store.js";
import type { CommittedRoundView, LegacyRound } from "./committed-round.js";
import { loadCommittedHistory } from "./history.js";
import { deriveRoundProgress } from "./progress.js";
import { gitRoundFacts } from "./git-facts.js";
import type { HistoryFilter, LoopMemoryPatch } from "./protocol.js";
import { selectHistory, selectedRequestIds, type HistoryQuerySummary } from "./history-query.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";


/** Only explicit IDs here. Bodies and cited originals stay on demand. */
function memoryControls(patch?: LoopMemoryPatch) {
  return {
    ...(patch?.expand?.length ? { expand: patch.expand } : {}),
    ...(patch?.shelve?.length ? { shelve: patch.shelve } : {}),
    ...(patch?.show_next?.length ? { show_next: patch.show_next } : {}),
    ...(patch?.watch?.length ? { watch: patch.watch.map(w => ({
      id: w.id, op: w.op, ...(w.op === "bind" ? { memoryId: w.memoryId } : {}),
      ...(w.op === "transfer" ? { to: w.to } : {}),
    })) } : {}),
  };
}

export const REPLAY_DEFAULT_ROUNDS = 10;
export const REPLAY_MAX_WINDOW_ROUNDS = 50;

export function replayDirectives(views: readonly CommittedRoundView[]): Record<string, unknown>[] {
  return views.map((view) => ({
    round: view.round,
    roundId: view.roundId,
    transactionId: view.transactionId ?? view.roundId,
    branchId: view.branchId ?? null,
    redoRound: view.recovery?.target.redo_round ?? 0,
    targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
    backupCheckpointId: view.recovery?.backup.checkpointId ?? null,
    reason: view.recovery?.reason ?? "",
    skippedFiles: [...(view.recovery?.skipped_files ?? [])],
    abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
    memoryUpsertedIds: (view.recovery?.memory_patch?.upsert ?? [])
      .map((entry) => entry.id),
  }));
}

const REPORT_DISPLAY_CHARS = 4000;
const ASSUMPTION_DISPLAY_CHARS = 500;
const BLOCKER_DISPLAY_CHARS = 500;
const WORKER_DISPLAY_CHARS = 500;
const AGENT_ID_DISPLAY_CHARS = 200;


/** Invalid explicit replay window. The MCP boundary maps this to
 *  `invalid_argument`. */
export class ReplayWindowError extends Error {
  readonly code = "invalid_argument";
  constructor(message: string) {
    super(message);
    this.name = "ReplayWindowError";
  }
}

export interface ReplayWindowOptions {
  filter?: HistoryFilter;
  start?: number;
  end?: number;
}

export interface ReplayWindow {
  /** First round POSITION returned (legacy rows included); 0 when empty. */
  start: number;
  /** Last round POSITION returned (legacy rows included); 0 when empty. */
  end: number;
  /** Distinct round positions before paging. An unfiltered timeline counts
   *  evaluations and legacy envelopes. A query counts matching evaluations
   *  and directives, with unsupported envelopes reported separately. */
  totalRounds: number;
  /** Round positions exist before this window. */
  hasBefore: boolean;
  /** Round positions exist after this window. */
  hasAfter: boolean;
}

export interface ReplayPage {
  query?: HistoryQuerySummary;
  legacyRounds: LegacyRound[];
  rollbacks: Record<string, unknown>[];
  timeline: Record<string, unknown>[];
  window: ReplayWindow;
  /** v4.0.9: loop-level decisions that have no round row. */
  governance: {
    valid: boolean;
    invalidReason: string | null;
    terminal: import("./protocol.js").TerminalGovernanceView | null;
    unavailable: Array<{ eventId: string; schemaVersion: number }>;
  };
  /** v4.1.5: operator-assistance exchanges, separate from the round timeline. */
  operatorAssistance: ReturnType<typeof deriveOperatorAssistanceAudit>;
}

function displayed(value: string | undefined, maxChars: number): {
  text: string;
  truncated: boolean;
} {
  const text = value ?? "";
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

function displayedList(
  values: ReadonlyArray<string> | undefined,
  maxChars: number,
): { values: string[]; truncated: boolean } {
  let truncated = false;
  const out = (values ?? []).map((value) => {
    const clipped = displayed(value, maxChars);
    truncated ||= clipped.truncated;
    return clipped.text;
  });
  return { values: out, truncated };
}

/** Resolve an explicit/default window over the selected round positions.
 *
 *  - no start/end: the last 10 committed rounds;
 *  - both: the inclusive range, at most 50 rounds wide;
 *  - start only: start..latest, at most 50 rounds wide;
 *  - end only: the 50-round window ending at `end`.
 */
function resolveWindow(
  rounds: ReadonlyArray<CommittedRoundView>,
  legacyRounds: ReadonlyArray<LegacyRound>,
  opts: ReplayWindowOptions | undefined,
): { from: number; to: number; window: ReplayWindow } {
  const positions = [...new Set([
    ...rounds.map((view) => view.round),
    ...legacyRounds.map((round) => round.round),
  ])].sort((a, b) => a - b);
  const totalRounds = positions.length;
  const latest = positions.length > 0 ? positions[positions.length - 1]! : 0;
  const validatePositive = (value: number | undefined, name: string): void => {
    if (value === undefined) return;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ReplayWindowError(`${name} must be a positive integer`);
    }
  };
  validatePositive(opts?.start, "start");
  validatePositive(opts?.end, "end");
  if (opts?.start !== undefined && opts?.end !== undefined &&
      opts.start > opts.end) {
    throw new ReplayWindowError("start must be <= end");
  }
  if (opts?.start !== undefined && opts?.end !== undefined &&
      opts.end - opts.start + 1 > REPLAY_MAX_WINDOW_ROUNDS) {
    throw new ReplayWindowError(
      `an explicit replay window may span at most ${REPLAY_MAX_WINDOW_ROUNDS} rounds`,
    );
  }

  let from: number;
  let to: number;
  if (opts?.start === undefined && opts?.end === undefined) {
    // Count-based default over the round POSITIONS that exist, including
    // legacy envelopes: an unsupported schema must stay visible rather than
    // fall outside a window derived only from parseable rounds.
    const windowPositions = positions.slice(-REPLAY_DEFAULT_ROUNDS);
    from = windowPositions[0] ?? 0;
    to = windowPositions.at(-1) ?? 0;
  } else if (opts?.start !== undefined && opts?.end !== undefined) {
    from = opts.start;
    to = opts.end;
  } else if (opts?.start !== undefined) {
    from = opts.start;
    to = latest;
    if (latest >= from && to - from + 1 > REPLAY_MAX_WINDOW_ROUNDS) {
      throw new ReplayWindowError(
        `an explicit replay window may span at most ${REPLAY_MAX_WINDOW_ROUNDS} rounds`,
      );
    }
  } else {
    to = opts!.end!;
    from = Math.max(1, to - REPLAY_MAX_WINDOW_ROUNDS + 1);
  }

  const inWindowPositions = positions.filter(
    (position) => position >= from && position <= to);
  const window = {
    start: inWindowPositions[0] ?? 0,
    end: inWindowPositions.at(-1) ?? 0,
    totalRounds,
    hasBefore: positions.some((position) => position < from),
    hasAfter: positions.some((position) => position > to),
  };
  return { from, to, window };
}

// ═══════════════════════════════════════════════════════════════════════════
// ReplayBackend
// ═══════════════════════════════════════════════════════════════════════════

export class ReplayBackend {
  private readonly store: LoopStore;

  constructor(store: LoopStore) {
    this.store = store;
  }

  // ── Single-round lookup ────────────────────────────────────────────────

  getRound(loopId: string, roundNum: number): CommittedRoundView | null {
    const history = loadCommittedHistory(this.store, loopId);
    return history.rounds.find((view) =>
      view.kind === "evaluation" && view.round === roundNum
    ) ?? null;
  }

  // ── Multi-round replay ─────────────────────────────────────────────────

  replay(
    loopId: string,
    opts?: ReplayWindowOptions,
  ): CommittedRoundView[] {
    const start = opts?.start ?? 1;
    const end = opts?.end ?? Number.POSITIVE_INFINITY;
    const history = loadCommittedHistory(this.store, loopId);
    return selectHistory(history, opts?.filter).rounds.filter((view) =>
      view.kind === "evaluation" && view.round >= start && view.round <= end
    );
  }

  // ── Timeline ──────────────────────────────────────────────────────────

  /** v4.0.2: the paged timeline. The returned `window` tells the Agent
   *  whether more committed rounds exist before/after this page. */
  page(
    loopId: string,
    opts?: ReplayWindowOptions,
    /** v4.1.0: the request's ONE history snapshot, when the caller has one. */
    loaded?: import("./history.js").CommittedHistory,
  ): ReplayPage {
    const history = loaded ?? loadCommittedHistory(this.store, loopId);
    const { rounds, directives, query } = selectHistory(history, opts?.filter);
    // A legacy envelope cannot satisfy an exact filter. Keep it visible in
    // the separate legacy report. Directive-only matches still get a page.
    const legacy = query ? [] : history.legacyRounds;
    const { from, to, window } = resolveWindow(
      query ? [...rounds, ...directives] : rounds, legacy, opts);
    const inWindow = (view: { round: number }) => view.round >= from && view.round <= to;
    const pageRounds = rounds.filter(inWindow);
    const timeline: Record<string, unknown>[] = [];
    for (const view of pageRounds) {
      // v4.0.3: ONE Git fact set per row, from the union selector.
      const git = gitRoundFacts(view.observationDelta);
      // v3.9.9: replay is a display surface, so it selects every fact. The
      // per-fact list below makes the coverage of each fact visible.
      const progress = deriveRoundProgress(view.observationDelta);
      const progressFacts = view.observationDelta
        .filter((delta) => delta.progress !== null)
        .map((delta) => ({
          kind: delta.progress!.kind,
          providerId: delta.providerId,
          coverage: delta.progress!.coverage,
          state: delta.progress!.state,
          complete: delta.progress!.complete,
        }));
      const report = displayed(view.evaluation?.output_summary, REPORT_DISPLAY_CHARS);
      const retractedConstraints = displayedList(
        view.retractedConstraints, ASSUMPTION_DISPLAY_CHARS);
      const blocker = displayed(view.evaluation?.blocker, BLOCKER_DISPLAY_CHARS);
      const objectiveRefinement = displayed(
        view.objectiveRefinement, REPORT_DISPLAY_CHARS);
      const discoveredConstraints = displayedList(
        view.discoveredConstraints, ASSUMPTION_DISPLAY_CHARS);
      const workerResults = (view.evaluation?.worker_results ?? []).map((worker) => ({
        agent_id: worker.agentId.slice(0, AGENT_ID_DISPLAY_CHARS),
        sub_task: displayed(worker.subTask, WORKER_DISPLAY_CHARS).text,
        result_summary: displayed(worker.resultSummary, WORKER_DISPLAY_CHARS).text,
        outcome: worker.outcome,
      }));
      const checkpoints = [
        ...(view.beforeCheckpoint ? [view.beforeCheckpoint] : []),
        ...view.checkpoints,
      ].map((ref) => ({
        checkpoint_id: ref.checkpointId,
        role: ref.role,
        round: ref.round,
        content_hash: ref.contentHash,
      }));
      const controls = memoryControls(view.evaluation?.memory_patch);
      timeline.push({
        round: view.round,
        attempt: view.attempt,
        transaction_id: view.transactionId ?? null,
        claimed_criterion_ids: (view.claims ?? []).map(claim => claim.id),
        // v4.0.4: LoopForge's terminal reason, from the ONE committed
        // `result.stopReason`. It is not the Agent's stop reason.
        loop_stop_reason: view.result?.stopReason ?? null,
        recompile_level: view.promptArtifact?.level ?? "l2",
        // v4.0.2: the context boundary is a committed artifact fact.
        context_mode: view.promptArtifact?.contextMode ?? null,
        context_reason: view.promptArtifact?.contextReason ?? null,
        // v4.0.5: the host invocation instruction this round's prompt carried,
        // projected from the artifact (never a second store).
        current_user_instruction:
          view.promptArtifact?.currentUserInstruction ?? null,
        // v4.1.2: the Agent's committed choice for the NEXT round's context.
        next_context: view.evaluation?.next_context ?? null,
        // v4.1.4: the Agent's declared outcome; machine observations live in
        // the persisted posture. There is no duplicate success boolean.
        agent_outcome: view.agentOutcome,
        objective_refinement: objectiveRefinement.text || null,
        evidence_posture: view.evidencePosture,
        // v4.0.1: task and goal identity are compile facts stamped at commit.
        task: view.compiled?.task ?? "",
        goal_id: view.compiled?.goalId ?? "",
        // v4.0.2/v4.0.3: the committed Agent report, bounded for display.
        // `success` is not duplicated here: the row already names the claim.
        report: view.evaluation
          ? {
              output_summary: report.text,
              blocker: view.evaluation.blocker ? blocker.text : null,
              worker_results: workerResults,
              discovered_constraints: discoveredConstraints.values,
              truncated: report.truncated ||
                blocker.truncated ||
                discoveredConstraints.truncated,
            }
          : null,
        // v4.1.1: the Loop Memory operations this round committed. Replay
        // shows the id list; explain shows the full text.
        memory_upserted_ids: (view.evaluation?.memory_patch?.upsert ?? [])
          .map((entry) => entry.id),
        memory_removed_ids: [...(view.evaluation?.memory_patch?.remove ?? [])],
        ...(Object.keys(controls).length ? { memory_controls: controls } : {}),
        // v4.1.4: the dreams committed with this round, in submission order.
        memory_dreams: view.dreams.map((patch) => ({
          upserted_ids: (patch.upsert ?? []).map((entry) => entry.id),
          removed_ids: [...(patch.remove ?? [])],
          ...memoryControls(patch),
        })),
        retracted_constraints: retractedConstraints.values,
        blocker: view.evaluation?.blocker ? blocker.text : null,
        // v3.9.1/v4.0.3: the shared round delta and Git boundary facts, from
        // the union selector (never the first Git delta).
        files_changed: git.changedFiles,
        git_change_state: git.state,
        head_before: git.headBefore,
        head_after: git.headAfter,
        git_status: git.status,
        checkpoints,
        restore_verified: view.restore !== null,
        restore: view.restore
          ? {
              directive_transaction_id: view.restore.directiveTransactionId,
              redo_round: view.restore.redoRound,
              verified_at: view.restore.verifiedAt,
            }
          : null,
        // v3.9.7: the shared per-round progress verdict. Window verdicts are
        // not committed facts; this is the only progress value a round owns.
        machine_progress: progress?.state ?? null,
        progress_providers: progress?.providers ?? [],
        progress_coverages: progress?.coverages ?? [],
        progress_facts: progressFacts,
        // Display-only truncation facts for the bounded report lists.
        report_truncated: report.truncated ||
          retractedConstraints.truncated ||
          blocker.truncated ||
          objectiveRefinement.truncated ||
          discoveredConstraints.truncated,
        truncation: {
          output_summary: report.truncated,
          retracted_constraints: retractedConstraints.truncated,
          blocker: blocker.truncated,
          discovered_constraints: discoveredConstraints.truncated,
        },
      });
    }
    // Unsupported envelope versions are NOT history. Keep them visible in the
    // timeline instead of letting the loop look shorter than it was.
    for (const envelope of legacy) {
      if (!inWindow(envelope)) continue;
      timeline.push({
        round: envelope.round,
        legacy: true,
        envelope: envelope.envelope,
        schema_version: envelope.schemaVersion,
      });
    }
    timeline.sort((a, b) => (a.round as number) - (b.round as number));
    const pageDirectives = query ? directives.filter(inWindow) : directives;
    const assistance = deriveOperatorAssistanceAudit(
      history.entries, history.rounds, history.governance.terminal !== null);
    if (query) {
      const requests = selectedRequestIds([...pageRounds, ...pageDirectives]);
      assistance.exchanges = assistance.exchanges.filter(item => requests.has(item.requestId));
    }
    return {
      ...(query ? { query } : {}),
      legacyRounds: history.legacyRounds,
      rollbacks: replayDirectives(pageDirectives),
      timeline,
      window,
      governance: {
        valid: history.governance.valid,
        invalidReason: history.governance.invalidReason,
        terminal: history.governance.terminal,
        unavailable: history.governanceUnavailable,
      },
      operatorAssistance: assistance,
    };
  }

  /** v3.9.1: explicit legacy-envelope report for the tool envelope. */
  legacyRounds(
    loopId: string,
    loaded?: import("./history.js").CommittedHistory,
  ): LegacyRound[] {
    return (loaded ?? loadCommittedHistory(this.store, loopId)).legacyRounds;
  }
}
