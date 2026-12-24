/** The single branch fold for compilation, write planning and read views. */
import type { CommittedRoundView } from "./committed-round.js";
import type { LoopMemoryEffect, LoopMemoryPatch, LoopMemoryView, LoopMemoryViewEntry, RecoveryDirective } from "./protocol.js";
import { MemoryState, type LoopMemoryPatchClassification,
  type LoopMemoryValidationOptions, type MemoryRevision } from "./memory-fold.js";
import type { MemoryScope } from "./memory-sources.js";
import { LOOP_MEMORY_LIMITS, type LoopMemoryIssue } from "./memory-patch.js";

export * from "./memory-patch.js";
export type { LoopMemoryEffect, LoopMemoryPatchClassification, LoopMemoryValidationOptions };

interface MemoryHistory {
  rounds: ReadonlyArray<CommittedRoundView>;
  directives: ReadonlyArray<CommittedRoundView>;
}

export function emptyLoopMemoryView(): LoopMemoryView {
  return new MemoryState().view(0);
}

export function loopMemoryView(entries: ReadonlyArray<LoopMemoryViewEntry>): LoopMemoryView {
  const state = new MemoryState();
  for (const { id, text, round } of entries) {
    const { issues } = state.apply({ upsert: [{ id, text }] }, { allowRemove: true },
      { round, prefix: "r" + round, held: false });
    if (issues.length) throw invalidMemoryOperations(issues);
  }
  return state.view(0);
}

function invalidMemoryOperations(issues: LoopMemoryIssue[]): Error {
  return new Error("loop_memory_invalid: committed memory operations are inconsistent: " +
    issues.map(issue => issue.path + " " + issue.code).join("; "));
}

type Base = LoopMemoryView | MemoryFrame;

/** A candidate always gets its own disposable state. Failed writes cannot
 * leak changes into a subsequent read. */
export function planMemoryPatch(raw: unknown, base: Base, options: LoopMemoryValidationOptions) {
  const frame = "state" in base ? base : { state: new MemoryState(undefined, base),
    round: 0, prefix: "candidate", dream: false };
  const result = frame.state.apply(raw, options, {
    round: frame.round, prefix: frame.prefix, held: frame.dream,
  });
  return result;
}

export function validateLoopMemoryPatch(raw: unknown, base: Base, options: LoopMemoryValidationOptions) {
  const { patch, issues } = planMemoryPatch(raw, base, options);
  return { patch, issues };
}

export function classifyLoopMemoryPatch(before: Base, patch: LoopMemoryPatch,
    options: LoopMemoryValidationOptions): LoopMemoryPatchClassification {
  const result = planMemoryPatch(patch, before, options);
  if (!result.classification) throw invalidMemoryOperations(result.issues);
  return result.classification;
}

export function loopMemoryEffect(before: Base, patch: LoopMemoryPatch | undefined,
    options: LoopMemoryValidationOptions = { allowRemove: true, continuing: true }): LoopMemoryEffect | null {
  if (!patch) return null;
  const result = planMemoryPatch(patch, before, options);
  if (result.issues.length) throw invalidMemoryOperations(result.issues);
  return result.effect ?? null;
}

export type LoopMemoryOperationKind = "directive" | "dream" | "evaluation";

export interface LoopMemoryOperationFact {
  kind: LoopMemoryOperationKind;
  round: number;
  loopId: string;
  view?: CommittedRoundView;
  classification?: LoopMemoryPatchClassification;
  effect?: LoopMemoryEffect | null;
  hasOperations?: boolean;
  entriesAfter?: number;
  charsAfter?: number;
  error?: Error;
}

export interface ReplayLoopMemoryOptions {
  until?: number;
  directiveThrough?: number;
  heldDreams?: ReadonlyArray<LoopMemoryPatch>;
  held?: MemoryScope;
  revisions?: MemoryRevision[];
  observe?: (fact: LoopMemoryOperationFact) => void;
}

interface MemoryFrame {
  state: MemoryState;
  round: number;
  prefix: string;
  dream: boolean;
}

/** Whether every later directive on the chain redoes at or after this one's
 *  redo round. Built in ONE reverse scan (suffix minimum). */
function directiveSurvival(
  directives: ReadonlyArray<CommittedRoundView>,
): boolean[] {
  const survives = new Array<boolean>(directives.length).fill(false);
  let suffixMin = Number.POSITIVE_INFINITY;
  for (let index = directives.length - 1; index >= 0; index--) {
    const redoRound = directives[index]?.recovery?.target.redo_round;
    if (redoRound === undefined) continue;
    if (redoRound <= suffixMin) survives[index] = true;
    if (redoRound < suffixMin) suffixMin = redoRound;
  }
  return survives;
}

/** Committed rollback directives whose memory patch is still on the current
 *  branch, in chain order. A fenced directive is excluded: its patch belongs
 *  to an abandoned branch, even though the directive remains in the chain. */
export function survivingMemoryDirectives(
  history: { directives: ReadonlyArray<CommittedRoundView> },
): CommittedRoundView[] {
  const survives = directiveSurvival(history.directives);
  return history.directives.filter((directive, index) =>
    survives[index] === true &&
    directive.recovery?.memory_patch !== undefined);
}

/** Fold directives at their redo position before Dreams and evaluation.
 * Commands collected after submission become citable only after that fold. */
export function memoryFrame(history: MemoryHistory, options: ReplayLoopMemoryOptions = {},
    dream = false): MemoryFrame {
  const until = options.until ?? Infinity;
  const through = options.directiveThrough ?? until;
  const state = new MemoryState();
  const ops: { round: number; view: CommittedRoundView; directive: boolean }[] = [];
  for (const view of survivingMemoryDirectives(history)) {
    const round = view.recovery!.target.redo_round;
    if (round <= through) ops.push({ round, view, directive: true });
  }
  for (const view of history.rounds) {
    if (view.round < until) ops.push({ round: view.round, view, directive: false });
  }
  // Stable sort keeps directive-chain order at the same redo position.
  ops.sort((a, b) => a.round - b.round);

  function apply(patch: LoopMemoryPatch, prefix: string, round: number,
      kind: LoopMemoryOperationKind, view?: CommittedRoundView) {
    const result = state.apply(patch, { allowRemove: kind !== "directive",
      continuing: kind === "evaluation" && view?.evaluation?.decision === "continue" },
      { round, prefix, held: !view }, options.revisions);
    const fact = { kind, round, loopId: view?.loopId ?? "", ...(view ? { view } : {}) };
    if (result.issues.length) {
      const error = invalidMemoryOperations(result.issues);
      options.observe?.({ ...fact, error });
      throw error;
    }
    options.observe?.({ ...fact, classification: result.classification, effect: result.effect,
      hasOperations: Object.values(patch).some(items => items.length > 0),
      entriesAfter: state.size, charsAfter: state.chars });
  }

  function foldDreams(scope: MemoryScope, round: number, dreams: readonly LoopMemoryPatch[],
      view?: CommittedRoundView): string {
    const s = scope.sources;
    const id = s?.heldId ?? "r" + round;
    for (const [i, patch] of dreams.entries()) {
      state.catalog.expose(scope, s?.dreamInputCounts[i] ?? 0);
      apply(patch, id + "/d" + i, round, "dream", view);
    }
    state.catalog.expose(scope, s?.inputs.length ?? 0);
    return id;
  }

  for (const { round, view, directive } of ops) {
    if (directive) {
      apply(view.recovery!.memory_patch, view.recovery!.transaction_id + "/redo", round, "directive", view);
      continue;
    }
    const id = foldDreams(view, round, view.dreams, view);
    if (view.evaluation) apply(view.evaluation.memory_patch, id + "/eval", round, "evaluation", view);
    for (let i = 0; i < view.afterEvidence.length; i++) state.catalog.refs.set(id + "/after/" + i, "after");
  }
  const round = Number.isFinite(until) ? until : (history.rounds.at(-1)?.round ?? 0) + 1;
  const dreams = options.heldDreams ?? [];
  const id = foldDreams(options.held ?? {}, round, dreams);
  return { state, round, prefix: id + (dream ? "/d" + dreams.length : "/eval"), dream };
}

export function replayLoopMemory(history: MemoryHistory, options: ReplayLoopMemoryOptions = {}): LoopMemoryView {
  const frame = memoryFrame(history, options);
  return frame.state.view(frame.round, options.held?.sources?.heldId);
}

export function deriveLoopMemory(history: MemoryHistory, round: number): LoopMemoryView {
  return replayLoopMemory(history, { until: round });
}

export function evaluationMemoryBase(history: MemoryHistory, round: number,
    dreams: ReadonlyArray<LoopMemoryPatch> = [], held?: MemoryScope): LoopMemoryView {
  return replayLoopMemory(history, { until: round, heldDreams: dreams, held });
}

/** Only whole items can enter the display. Charge headers, omissions and
 * the read route against the same rendered UTF-8 budget. */
export function memoryDisplay(view: LoopMemoryView) {
  const ids = [...view.showNext, ...view.expanded];
  const entries = new Map(view.entries.map(e => [e.id, e]));
  const shown: string[] = [];
  const lines: string[] = [];
  const matches = view.matches.map(m => m.memoryId);
  const header = (remaining: number) => [
    `${view.entries.length} entries · ${view.entries.length - ids.length} shelved · ${remaining} omitted · ${view.pendingChanges} pending changes`,
    "Agent declarations only. Read loopforge_status(loopId, view=memory) for the directory, memoryId for text, section=changes or matches for watches.",
    ...(matches.length ? [`${matches.length} object matches`] : []),
  ].join("\n");
  let bytes = Buffer.byteLength(header(ids.length));
  function append(line: string) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > LOOP_MEMORY_LIMITS.displayBytes) return false;
    lines.push(line);
    return true;
  }
  for (const id of matches) if (!append("Watch [" + id + "]")) break;
  for (const id of ids) {
    const e = entries.get(id)!;
    if (!append(`- [${id}] (r${e.round}) ${e.text}`)) break;
    shown.push(id);
  }
  return { text: [header(ids.length - shown.length), ...lines].join("\n"), shown,
    omitted: ids.slice(shown.length) };
}

export function formatLoopMemoryPrompt(view: LoopMemoryView): string {
  return memoryDisplay(view).text;
}

export function formatLoopMemorySummary(view: LoopMemoryView): string {
  return `${view.entries.length} entries · ${view.chars} chars · ` +
    `hash ${view.hash.slice(0, 12)}`;
}

/** The baseline a rollback directive's patch was validated with: the fold at
 *  its `redo_round` over the rounds and ONLY the directives that precede it
 *  on the chain. The directive itself (and anything after it) is excluded, or
 *  its own upserts would read as no-ops. Before the directive is committed it
 *  is simply absent from the chain, so the live recover path, receipts and
 *  metrics share this one baseline. */
function recoveryFrame(history: MemoryHistory, directive: RecoveryDirective) {
  const index = history.directives.findIndex(item =>
    item.recovery?.transaction_id === directive.transaction_id);
  const directives = index === -1 ? history.directives : history.directives.slice(0, index);
  const frame = memoryFrame({ rounds: history.rounds, directives }, { until: directive.target.redo_round });
  return { ...frame, prefix: directive.transaction_id + "/redo" };
}

export function recoveryLoopMemoryBase(history: MemoryHistory, directive: RecoveryDirective) {
  const frame = recoveryFrame(history, directive);
  return frame.state.view(frame.round);
}

/** The memory effect of a rollback directive's patch. */
export function recoveryMemoryEffect(
  history: MemoryHistory,
  directive: RecoveryDirective,
): LoopMemoryEffect | null {
  return loopMemoryEffect(
    recoveryFrame(history, directive),
    directive.memory_patch,
    { allowRemove: false },
  );
}

/** One-pass receipt effects for every committed view, keyed by the view
 *  object. Audit and explain use the same map for every round instead of
 *  re-folding a prefix per view. `throughRound` stops at that round's
 *  evaluation; damage after it cannot break the earlier explanation. */
export function committedMemoryEffects(
  history: MemoryHistory,
  options: { throughRound?: number } = {},
): Map<CommittedRoundView, LoopMemoryEffect | null> {
  const effects = new Map<CommittedRoundView, LoopMemoryEffect | null>();
  replayLoopMemory(history, {
    ...(options.throughRound !== undefined
      ? { until: options.throughRound + 1, directiveThrough: options.throughRound }
      : {}),
    observe: (fact) => {
      if (!fact.view || !fact.classification) return;
      if (fact.kind !== "evaluation" && fact.kind !== "directive") return;
      effects.set(fact.view, fact.effect ?? null);
    },
  });
  return effects;
}
