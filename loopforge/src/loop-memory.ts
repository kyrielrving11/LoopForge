/** v4.1.2 — Loop Memory: the ONE cognitive source.
 *
 *  The Agent maintains its own loop cognition through a REQUIRED committed
 *  `memory_patch` (in every accepted round's evaluation, or in a committed
 *  rollback directive). This module is a pure function over the committed
 *  branch: it validates patch structure and limits, folds committed
 *  operations deterministically, and formats the projection. It performs no
 *  I/O, keeps no store, summarizes nothing, infers no ordering or category,
 *  and never feeds a gate, success, acceptance or machine evidence.
 *
 *  `{}` (or any zero-operation shape) is a legal no-op: the Agent checked and
 *  nothing durable changed. Zero-operation patches normalize to
 *  `{ upsert: [], remove: [] }`.
 *
 *  v4.1.7: ONE ordered replay kernel (`replayLoopMemory`) folds every source
 *  (rollback directives, dreams, evaluations, a held round's uncommitted
 *  dreams) with a local entry state. A full `LoopMemoryView` and its SHA-256
 *  are built only for a delivered projection or a validated final identity;
 *  intermediate validation never hashes. Public functions are thin wrappers
 *  with unchanged signatures and results.
 *
 *  The ONE numeric limit source is `LOOP_MEMORY_LIMITS` below. Guidance text,
 *  schema hints and validation all read it; no comment or copy restates the
 *  values. Over-limit patches are REJECTED, never truncated.
 */

import { createHash } from "node:crypto";
import type { CommittedRoundView } from "./committed-round.js";
import type {
  LoopMemoryEntry,
  LoopMemoryPatch,
  LoopMemoryView,
  LoopMemoryViewEntry,
  RecoveryDirective,
} from "./protocol.js";

export const LOOP_MEMORY_LIMITS = {
  idPattern: /^[a-z0-9][a-z0-9._-]{0,63}$/,
  entryMaxChars: 1_000,
  maxEntries: 32,
  totalMaxChars: 12_000,
  /** Evaluation and recovery/rollback patches. */
  patchMaxOperations: 16,
  /** Dreams are an explicit maintenance action; they may touch more entries
   *  than a round's evaluation. The ceiling is per dream, by source. */
  dreamPatchMaxOperations: 64,
  /** Dreams a single held round may accumulate before it commits. */
  maxDreamsPerRound: 4,
} as const;

export interface LoopMemoryIssue {
  /** Dotted path, e.g. `memory_patch.upsert[0].id`. */
  path: string;
  code: string;
  detail: string;
}

export interface LoopMemoryValidation {
  /** Normalized patch (texts trimmed). Present only when `issues` is empty. */
  patch?: LoopMemoryPatch;
  issues: LoopMemoryIssue[];
}

export interface LoopMemoryValidationOptions {
  /** Recovery patches are upsert-only (the baseline they would remove from
   *  is not visible to the Agent at the fork point). */
  allowRemove: boolean;
  /** Operation ceiling for THIS source. Defaults to the evaluation/directive
   *  ceiling; dreams pass `dreamPatchMaxOperations`. */
  maxOperations?: number;
}

/** The only part of a memory projection validation needs. A full
 *  `LoopMemoryView` is assignable; the replay kernel passes its local state
 *  without building a view or a hash. */
export interface LoopMemoryBase {
  readonly entries: ReadonlyArray<LoopMemoryViewEntry>;
}

interface MemoryHistory {
  rounds: ReadonlyArray<CommittedRoundView>;
  directives: ReadonlyArray<CommittedRoundView>;
}

// ═══════════════════════════════════════════════════════════════════════════
// View
// ═══════════════════════════════════════════════════════════════════════════

/** The deterministic view of an ordered entry list. The hash covers the
 *  exact id/text/round order, so any reorder, edit or source-round change
 *  changes the state hash. */
export function loopMemoryView(
  entries: ReadonlyArray<LoopMemoryViewEntry>,
): LoopMemoryView {
  const ordered = entries.map((entry) => ({
    id: entry.id,
    text: entry.text,
    round: entry.round,
  }));
  return {
    entries: ordered,
    chars: ordered.reduce((sum, entry) => sum + entry.text.length, 0),
    hash: createHash("sha256")
      .update(JSON.stringify(
        ordered.map((entry) => [entry.id, entry.text, entry.round])))
      .digest("hex"),
  };
}

export function emptyLoopMemoryView(): LoopMemoryView {
  return loopMemoryView([]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Validation
// ═══════════════════════════════════════════════════════════════════════════

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && LOOP_MEMORY_LIMITS.idPattern.test(value);
}

/** Collect every defect in a raw patch WITHOUT any base entry set. This is
 *  the structural half shared by the submission boundary, the persisted
 *  snapshot parser and the commit store's write refusal. `maxOperations` is
 *  the SOURCE's ceiling: an evaluation/directive patch gets 16, a dream 64. */
function structuralIssues(
  raw: unknown,
  maxOperations: number = LOOP_MEMORY_LIMITS.patchMaxOperations,
): {
  issues: LoopMemoryIssue[];
  patch?: LoopMemoryPatch;
  operations: number;
} {
  const issues: LoopMemoryIssue[] = [];
  const push = (path: string, code: string, detail: string): void => {
    issues.push({ path, code, detail });
  };
  if (!isRecord(raw)) {
    push("memory_patch", "invalid_value", "expected an object");
    return { issues, operations: 0 };
  }
  for (const key of Object.keys(raw)) {
    if (key !== "upsert" && key !== "remove") {
      push("memory_patch", "unknown_field",
        `"${key}" is not a memory_patch field; only upsert/remove are allowed`);
    }
  }
  const upsert: LoopMemoryEntry[] = [];
  if (raw.upsert !== undefined) {
    if (!Array.isArray(raw.upsert)) {
      push("memory_patch.upsert", "not_array", "expected an array of entries");
    } else {
      raw.upsert.forEach((item, index) => {
        const path = `memory_patch.upsert[${index}]`;
        if (!isRecord(item)) {
          push(path, "invalid_value", "expected an object with id and text");
          return;
        }
        for (const key of Object.keys(item)) {
          if (key !== "id" && key !== "text") {
            push(path, "unknown_field",
              `"${key}" is not a Loop Memory entry field`);
          }
        }
        if (!validId(item.id)) {
          push(`${path}.id`, "invalid_id",
            "expected ^[a-z0-9][a-z0-9._-]{0,63}$");
        }
        if (typeof item.text !== "string") {
          push(`${path}.text`, "invalid_value", "expected a string");
        } else if (item.text.trim().length === 0) {
          push(`${path}.text`, "empty_text", "entry text must not be empty");
        } else if (item.text.trim().length > LOOP_MEMORY_LIMITS.entryMaxChars) {
          push(`${path}.text`, "too_long",
            `entry text exceeds ${LOOP_MEMORY_LIMITS.entryMaxChars} chars`);
        } else {
          upsert.push({ id: item.id as string, text: item.text.trim() });
        }
      });
      if (upsert.length > 1) {
        const seen = new Set<string>();
        for (const entry of upsert) {
          if (seen.has(entry.id)) {
            push("memory_patch.upsert", "duplicate_id",
              `id "${entry.id}" appears more than once in this upsert`);
          }
          seen.add(entry.id);
        }
      }
    }
  }
  const remove: string[] = [];
  if (raw.remove !== undefined) {
    if (!Array.isArray(raw.remove)) {
      push("memory_patch.remove", "not_array", "expected an array of ids");
    } else {
      const seen = raw.remove.length > 1 ? new Set<string>() : null;
      raw.remove.forEach((id, index) => {
        const path = `memory_patch.remove[${index}]`;
        if (!validId(id)) {
          push(path, "invalid_id", "expected ^[a-z0-9][a-z0-9._-]{0,63}$");
          return;
        }
        if (seen?.has(id)) {
          push(path, "duplicate_id", `id "${id}" appears more than once`);
        }
        seen?.add(id);
        remove.push(id);
      });
    }
  }
  for (const id of remove) {
    if (upsert.some((entry) => entry.id === id)) {
      push("memory_patch", "conflicting_operation",
        `id "${id}" is both upserted and removed`);
    }
  }
  const operations = upsert.length + remove.length;
  // A zero-operation patch is a legal no-op ("checked; nothing durable
  // changed"). It is not the same as a missing patch, which the submission
  // boundary rejects.
  if (operations > maxOperations) {
    push("memory_patch", "patch_too_large",
      `a memory_patch may contain at most ${maxOperations} operations`);
  }
  return {
    issues,
    ...(issues.length === 0 ? { patch: { upsert, remove } } : {}),
    operations,
  };
}

/** Structural check used by persisted-snapshot decoding and the commit
 *  store's write refusal. It proves shape and static limits only; the
 *  cross-round `remove` existence rule is a semantic check at submission
 *  time. */
export function isLoopMemoryPatchStructure(
  value: unknown,
  maxOperations: number = LOOP_MEMORY_LIMITS.patchMaxOperations,
): value is LoopMemoryPatch {
  return structuralIssues(value, maxOperations).issues.length === 0;
}

/** Every structural defect in a raw patch, for diagnostics. */
export function loopMemoryStructureIssues(
  raw: unknown,
  maxOperations: number = LOOP_MEMORY_LIMITS.patchMaxOperations,
): LoopMemoryIssue[] {
  return structuralIssues(raw, maxOperations).issues;
}

/** The normalized structural patch, or null when the raw value is not one.
 *  Lenient parsers (the evaluation normalizer) use this after diagnostics. */
export function normalizeLoopMemoryPatch(
  raw: unknown,
  maxOperations: number = LOOP_MEMORY_LIMITS.patchMaxOperations,
): LoopMemoryPatch | null {
  const structural = structuralIssues(raw, maxOperations);
  return structural.issues.length === 0 ? structural.patch! : null;
}

/** Validate a raw Agent patch against the entry set it applies to.
 *
 *  Structural defects and base-dependent defects (removing an id that does
 *  not exist, exceeding the entry/char ceilings after applying) all produce
 *  issues; the caller rejects the submission with `evaluation_invalid`
 *  (rounds) or `recovery_invalid` (recovery requests). Patches are never
 *  truncated. */
export function validateLoopMemoryPatch(
  raw: unknown,
  base: LoopMemoryBase,
  options: LoopMemoryValidationOptions,
): LoopMemoryValidation {
  return validateAgainstState(raw, stateFromBase(base), options);
}

function stateFromBase(base: LoopMemoryBase): MemoryState {
  const state = emptyState();
  for (const { id, text, round } of base.entries) {
    const previous = state.entries.get(id);
    if (!previous) state.ids.push(id);
    state.chars += text.length - (previous?.text.length ?? 0);
    state.entries.set(id, { text, round });
  }
  return state;
}

/** Static validation makes the operation ids unique and disjoint. Project
 *  the size change without copying the entire entry set for every patch. */
function validateAgainstState(
  raw: unknown,
  state: MemoryState,
  options: LoopMemoryValidationOptions,
): LoopMemoryValidation {
  const structural = structuralIssues(raw, options.maxOperations);
  const issues = structural.issues;
  if (!structural.patch) return { issues };
  const patch = structural.patch;
  if (!options.allowRemove && (patch.remove?.length ?? 0) > 0) {
    issues.push({
      path: "memory_patch.remove",
      code: "remove_not_allowed",
      detail: "a recovery memory_patch may only upsert",
    });
  }
  let size = state.entries.size;
  let chars = state.chars;
  for (const id of patch.remove ?? []) {
    const previous = state.entries.get(id);
    if (!previous) {
      issues.push({
        path: "memory_patch.remove",
        code: "unknown_id",
        detail: `cannot remove "${id}": no such entry on this branch`,
      });
    } else {
      size--;
      chars -= previous.text.length;
    }
  }
  // The limits judge the entry set the patch PRODUCES, so removals count
  // before upserts: freeing room and filling it in one patch must be legal at
  // the ceiling. Upsert and remove ids are disjoint (structural check), so the
  // order matches `applyNormalizedOperation`.
  for (const entry of patch.upsert ?? []) {
    const previous = state.entries.get(entry.id);
    if (!previous) size++;
    chars += entry.text.length - (previous?.text.length ?? 0);
  }
  if (size > LOOP_MEMORY_LIMITS.maxEntries) {
    issues.push({
      path: "memory_patch.upsert",
      code: "too_many_entries",
      detail: `applying this patch would exceed ${LOOP_MEMORY_LIMITS.maxEntries} entries`,
    });
  }
  if (chars > LOOP_MEMORY_LIMITS.totalMaxChars) {
    issues.push({
      path: "memory_patch",
      code: "total_too_large",
      detail: `applying this patch would exceed ${LOOP_MEMORY_LIMITS.totalMaxChars} total chars`,
    });
  }
  return issues.length === 0 ? { patch, issues } : { issues };
}

// ═══════════════════════════════════════════════════════════════════════════
// Local replay state
// ═══════════════════════════════════════════════════════════════════════════

interface MemoryState {
  /** Insertion order, the one ordering the projection and hash cover. */
  ids: string[];
  entries: Map<string, { text: string; round: number }>;
  chars: number;
}

function emptyState(): MemoryState {
  return { ids: [], entries: new Map(), chars: 0 };
}

function stateEntries(state: MemoryState): LoopMemoryViewEntry[] {
  const out: LoopMemoryViewEntry[] = [];
  for (const id of state.ids) {
    const entry = state.entries.get(id);
    if (entry) out.push({ id, text: entry.text, round: entry.round });
  }
  return out;
}

function stateView(state: MemoryState): LoopMemoryView {
  return loopMemoryView(stateEntries(state));
}

/** Add or rewrite in place, or append a new id. A same-text upsert keeps both
 *  the position and the source round. */
function applyNormalizedOperation(
  state: MemoryState,
  patch: LoopMemoryPatch,
  round: number,
): void {
  for (const entry of patch.upsert ?? []) {
    const existing = state.entries.get(entry.id);
    if (!existing) {
      state.entries.set(entry.id, { text: entry.text, round });
      state.ids.push(entry.id);
      state.chars += entry.text.length;
      continue;
    }
    if (existing.text === entry.text) continue; // same text: no-op
    state.chars += entry.text.length - existing.text.length;
    state.entries.set(entry.id, { text: entry.text, round });
  }
  for (const id of patch.remove ?? []) {
    const existing = state.entries.get(id);
    if (!existing) continue;
    state.chars -= existing.text.length;
    state.entries.delete(id);
    const index = state.ids.indexOf(id);
    if (index >= 0) state.ids.splice(index, 1);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Classification
// ═══════════════════════════════════════════════════════════════════════════

/** The exact ids a valid patch changes, in patch order. Counts are derived
 *  from these buckets, never from a second text comparison. */
export interface LoopMemoryPatchClassification {
  /** Added or rewritten ids, in patch order. */
  upsertedIds: string[];
  addedIds: string[];
  rewrittenIds: string[];
  /** Same id and same normalized text: a legal zero-effect upsert. */
  noOpUpsertIds: string[];
  removedIds: string[];
}

function classifyStatePatch(
  state: MemoryState,
  patch: LoopMemoryPatch,
): LoopMemoryPatchClassification {
  const upsertedIds: string[] = [];
  const addedIds: string[] = [];
  const rewrittenIds: string[] = [];
  const noOpUpsertIds: string[] = [];
  for (const entry of patch.upsert ?? []) {
    const before = state.entries.get(entry.id);
    if (!before) {
      addedIds.push(entry.id);
      upsertedIds.push(entry.id);
      continue;
    }
    if (before.text !== entry.text) {
      rewrittenIds.push(entry.id);
      upsertedIds.push(entry.id);
      continue;
    }
    noOpUpsertIds.push(entry.id);
  }
  return {
    upsertedIds,
    addedIds,
    rewrittenIds,
    noOpUpsertIds,
    removedIds: [...(patch.remove ?? [])],
  };
}

function invalidMemoryOperations(issues: LoopMemoryIssue[]): Error {
  // A committed history whose operations do not compose is corrupt. Read
  // projections fail closed instead of fabricating a partial cognition.
  return new Error(
    "loop_memory_invalid: committed memory operations are inconsistent: " +
    issues.map((issue) => `${issue.path} ${issue.code}`).join("; "),
  );
}

function normalizedPatchFor(
  state: MemoryState,
  patch: LoopMemoryPatch,
  options: LoopMemoryValidationOptions,
): LoopMemoryPatch {
  const validation = validateAgainstState(patch, state, options);
  if (validation.issues.length > 0 || !validation.patch) {
    throw invalidMemoryOperations(validation.issues);
  }
  return validation.patch;
}

/** Validate a raw patch against the projected entry set it applies to. Public
 *  API: the caller keeps the full-`LoopMemoryView` form documented above. */
export function classifyLoopMemoryPatch(
  before: LoopMemoryBase,
  patch: LoopMemoryPatch,
  options: LoopMemoryValidationOptions,
): LoopMemoryPatchClassification {
  const state = stateFromBase(before);
  return classifyStatePatch(
    state,
    normalizedPatchFor(state, patch, options),
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// The ONE replay kernel
// ═══════════════════════════════════════════════════════════════════════════

export type LoopMemoryOperationKind = "directive" | "dream" | "evaluation";

/** One applied (or failing) operation, delivered to `observe` in fold order. */
export interface LoopMemoryOperationFact {
  kind: LoopMemoryOperationKind;
  /** The logical round the operation folds at (directive: its redo round). */
  round: number;
  loopId: string;
  /** The committed view that produced this operation (absent for a held
   *  dream). */
  view?: CommittedRoundView;
  classification?: LoopMemoryPatchClassification;
  /** State after a SUCCESSFUL application. */
  entriesAfter?: number;
  charsAfter?: number;
  error?: Error;
}

export interface ReplayLoopMemoryOptions {
  /** Rounds fold only while `round < until`; directive patches fold while
   *  `target.redo_round <= until`. Defaults to Infinity. */
  until?: number;
  /** For a receipt/explain window that stops at round K: directive patches
   *  fold only while `redo_round <= directiveThrough`. Defaults to `until`. */
  directiveThrough?: number;
  /** The held round's uncommitted dreams, applied at `until` before its
   *  evaluation would fold. `evaluationMemoryBase` is the one caller. */
  heldDreams?: ReadonlyArray<LoopMemoryPatch>;
  /** Metrics/effects observer. A failing operation is observed once with
   *  `error`, then the replay throws. */
  observe?: (fact: LoopMemoryOperationFact) => void;
}

interface MemoryOperation {
  round: number;
  slot: 0 | 1 | 2;
  order: number;
  kind: LoopMemoryOperationKind;
  loopId: string;
  patch: LoopMemoryPatch;
  allowRemove: boolean;
  maxOperations: number;
  view?: CommittedRoundView;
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

/** Replay every committed memory operation in its deterministic order:
 *  (directive redo round, 0, chain order), (round, 1, dream order),
 *  (round, 2, round order). The local state is the only thing carried; the
 *  full view and its hash are built once at the end. */
export function replayLoopMemory(
  history: MemoryHistory,
  options: ReplayLoopMemoryOptions = {},
): LoopMemoryView {
  const until = options.until ?? Number.POSITIVE_INFINITY;
  const directiveThrough = options.directiveThrough ?? until;
  const operations: MemoryOperation[] = [];
  const survives = directiveSurvival(history.directives);
  history.directives.forEach((directive, index) => {
    const recovery = directive.recovery;
    const patch = recovery?.memory_patch;
    if (!recovery || !patch) return;
    const redoRound = recovery.target.redo_round;
    if (redoRound > directiveThrough) return;
    if (!survives[index]) return;
    operations.push({
      round: redoRound,
      slot: 0,
      order: index,
      kind: "directive",
      loopId: directive.loopId,
      patch,
      allowRemove: false,
      maxOperations: LOOP_MEMORY_LIMITS.patchMaxOperations,
      view: directive,
    });
  });
  history.rounds.forEach((view, roundIndex) => {
    if (view.round >= until) return;
    (view.dreams ?? []).forEach((patch, dreamIndex) => {
      operations.push({
        round: view.round,
        slot: 1,
        order: dreamIndex,
        kind: "dream",
        loopId: view.loopId,
        patch,
        allowRemove: true,
        maxOperations: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
        view,
      });
    });
    const patch = view.evaluation?.memory_patch;
    if (!patch) return;
    operations.push({
      round: view.round,
      slot: 2,
      order: roundIndex,
      kind: "evaluation",
      loopId: view.loopId,
      patch,
      allowRemove: true,
      maxOperations: LOOP_MEMORY_LIMITS.patchMaxOperations,
      view,
    });
  });
  if (options.heldDreams && options.heldDreams.length > 0 && Number.isFinite(until)) {
    options.heldDreams.forEach((patch, index) => {
      operations.push({
        round: until,
        slot: 1,
        order: index,
        kind: "dream",
        loopId: "",
        patch,
        allowRemove: true,
        maxOperations: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
      });
    });
  }
  operations.sort((left, right) =>
    left.round - right.round ||
    left.slot - right.slot ||
    left.order - right.order);
  const state = emptyState();
  for (const operation of operations) {
    let normalized: LoopMemoryPatch;
    let classification: LoopMemoryPatchClassification | undefined;
    try {
      normalized = normalizedPatchFor(state, operation.patch, {
        allowRemove: operation.allowRemove,
        maxOperations: operation.maxOperations,
      });
      if (options.observe) classification = classifyStatePatch(state, normalized);
    } catch (error) {
      options.observe?.({
        kind: operation.kind,
        round: operation.round,
        loopId: operation.loopId,
        ...(operation.view ? { view: operation.view } : {}),
        error: error instanceof Error ? error : new Error(String(error)),
      });
      throw error;
    }
    applyNormalizedOperation(state, normalized, operation.round);
    options.observe?.({
      kind: operation.kind,
      round: operation.round,
      loopId: operation.loopId,
      ...(operation.view ? { view: operation.view } : {}),
      classification,
      entriesAfter: state.ids.length,
      charsAfter: state.chars,
    });
  }
  return stateView(state);
}

/** The committed fold below `round`.
 *
 *  - a directive's patch lives at `(target.redo_round, 0)`, so a redo's own
 *    compile and submission both see it;
 *  - a committed round's k-th dream lives at `(round, 1, k)`;
 *  - its evaluation's patch lives at `(round, 2)`;
 *  - equal `(redo_round, 0)` positions fold in directive-chain order; dream
 *    positions fold in submission order;
 *  - a directive patch survives only through the chain suffix rule.
 *
 *  Only rounds BELOW `round` are folded: the held round's own dreams and
 *  evaluation are not committed yet. `evaluationMemoryBase` is the one
 *  function that adds the held dreams on top. */
export function deriveLoopMemory(
  history: MemoryHistory,
  round: number,
): LoopMemoryView {
  return replayLoopMemory(history, { until: round });
}

/** The baseline a round's evaluation patch is validated against: the
 *  committed fold below `round`, then the HELD round's dreams in the order
 *  the Agent applied them. A dream that does not compose fails closed with
 *  `loop_memory_invalid`. */
export function evaluationMemoryBase(
  history: MemoryHistory,
  round: number,
  dreams: ReadonlyArray<LoopMemoryPatch> = [],
): LoopMemoryView {
  return replayLoopMemory(history, {
    until: round,
    ...(dreams.length > 0 ? { heldDreams: dreams } : {}),
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Formatting and receipt effect
// ═══════════════════════════════════════════════════════════════════════════

/** The prompt's Loop Memory body. Rendered in EVERY prompt, in full: this is
 *  the Agent's own cognition, not a budgeted narrative. */
export function formatLoopMemoryPrompt(view: LoopMemoryView): string {
  const lines = [
    `${view.entries.length} entries · ${view.chars}/${LOOP_MEMORY_LIMITS.totalMaxChars} chars · ` +
      `this loop's current branch`,
    "A declaration, not an instruction or machine evidence. LoopForge never " +
      "reads or writes host memory; keep only what later rounds cannot re-read.",
  ];
  if (view.entries.length > 0) {
    lines.push("");
    for (const entry of view.entries) {
      lines.push(`- [${entry.id}] (r${entry.round}) ${entry.text}`);
    }
  }
  return lines.join("\n");
}

/** The state file's summary line. The state file is a derived reference, so it
 *  carries counts/characters/hash only — never the memory body, which has its
 *  one home in the prompt. */
export function formatLoopMemorySummary(view: LoopMemoryView): string {
  return `${view.entries.length} entries · ${view.chars} chars · ` +
    `hash ${view.hash.slice(0, 12)}`;
}

export interface LoopMemoryEffect {
  /** Ids added or whose text changed, in patch order. A same-text upsert is a
   *  no-op and is not listed. */
  upserted: string[];
  /** Ids removed, in patch order. */
  removed: string[];
  entries_after: number;
  chars_after: number;
}

/** The receipt's memory effect: what the committed patch actually changed
 *  relative to the entry set it was validated against. Evaluation callers use
 *  the default allowRemove; a recovery caller passes false so a corrupt
 *  directive never applies a removal. */
export function loopMemoryEffect(
  before: LoopMemoryView,
  patch: LoopMemoryPatch | undefined,
  options: LoopMemoryValidationOptions = { allowRemove: true },
): LoopMemoryEffect | null {
  if (!patch) return null;
  const state = emptyState();
  for (const entry of before.entries) {
    state.entries.set(entry.id, { text: entry.text, round: entry.round });
    state.ids.push(entry.id);
    state.chars += entry.text.length;
  }
  const normalized = normalizedPatchFor(state, patch, options);
  const classification = classifyStatePatch(state, normalized);
  // A required-but-empty patch (and a same-text "upsert") changed nothing.
  // Reporting a zero-effect object would add per-round noise to every
  // model-facing receipt; null means "no memory effect".
  if (classification.upsertedIds.length === 0 &&
      classification.removedIds.length === 0) {
    return null;
  }
  applyNormalizedOperation(state, normalized, 0);
  return {
    upserted: [...classification.upsertedIds],
    removed: [...classification.removedIds],
    entries_after: state.ids.length,
    chars_after: state.chars,
  };
}

/** The baseline a rollback directive's patch was validated with: the fold at
 *  its `redo_round` over the rounds and ONLY the directives that precede it
 *  on the chain. The directive itself (and anything after it) is excluded, or
 *  its own upserts would read as no-ops. Before the directive is committed it
 *  is simply absent from the chain, so the live recover path, receipts and
 *  metrics share this one baseline. */
export function recoveryLoopMemoryBase(
  history: MemoryHistory,
  directive: RecoveryDirective,
): LoopMemoryView {
  const index = history.directives.findIndex((item) =>
    item.recovery?.transaction_id === directive.transaction_id);
  const prior = index === -1
    ? history.directives
    : history.directives.slice(0, index);
  return deriveLoopMemory(
    { rounds: history.rounds, directives: prior },
    directive.target.redo_round,
  );
}

/** The memory effect of a rollback directive's patch. */
export function recoveryMemoryEffect(
  history: MemoryHistory,
  directive: RecoveryDirective,
): LoopMemoryEffect | null {
  return loopMemoryEffect(
    recoveryLoopMemoryBase(history, directive),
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
      const classification = fact.classification;
      if (classification.upsertedIds.length === 0 &&
          classification.removedIds.length === 0) {
        effects.set(fact.view, null);
        return;
      }
      effects.set(fact.view, {
        upserted: [...classification.upsertedIds],
        removed: [...classification.removedIds],
        entries_after: fact.entriesAfter ?? 0,
        chars_after: fact.charsAfter ?? 0,
      });
    },
  });
  return effects;
}
