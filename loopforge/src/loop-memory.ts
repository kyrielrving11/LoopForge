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
  const remove: string[] = [];
  if (raw.remove !== undefined) {
    if (!Array.isArray(raw.remove)) {
      push("memory_patch.remove", "not_array", "expected an array of ids");
    } else {
      const seen = new Set<string>();
      raw.remove.forEach((id, index) => {
        const path = `memory_patch.remove[${index}]`;
        if (!validId(id)) {
          push(path, "invalid_id", "expected ^[a-z0-9][a-z0-9._-]{0,63}$");
          return;
        }
        if (seen.has(id)) {
          push(path, "duplicate_id", `id "${id}" appears more than once`);
        }
        seen.add(id);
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
  base: LoopMemoryView,
  options: LoopMemoryValidationOptions,
): LoopMemoryValidation {
  const structural = structuralIssues(raw, options.maxOperations);
  const issues = [...structural.issues];
  if (!structural.patch) return { issues };
  const patch = structural.patch;
  if (!options.allowRemove && (patch.remove?.length ?? 0) > 0) {
    issues.push({
      path: "memory_patch.remove",
      code: "remove_not_allowed",
      detail: "a recovery memory_patch may only upsert",
    });
  }
  const known = new Set(base.entries.map((entry) => entry.id));
  for (const id of patch.remove ?? []) {
    if (!known.has(id)) {
      issues.push({
        path: "memory_patch.remove",
        code: "unknown_id",
        detail: `cannot remove "${id}": no such entry on this branch`,
      });
    }
    known.delete(id);
  }
  // The limits judge the entry set the patch PRODUCES, so removals count
  // before upserts: freeing room and filling it in one patch must be legal at
  // the ceiling. Upsert and remove ids are disjoint (structural check), so the
  // order matches `applyOperation`.
  const entries = new Map(base.entries.map((entry) => [entry.id, entry.text]));
  for (const id of patch.remove ?? []) entries.delete(id);
  for (const entry of patch.upsert ?? []) {
    entries.set(entry.id, entry.text);
  }
  if (entries.size > LOOP_MEMORY_LIMITS.maxEntries) {
    issues.push({
      path: "memory_patch.upsert",
      code: "too_many_entries",
      detail: `applying this patch would exceed ${LOOP_MEMORY_LIMITS.maxEntries} entries`,
    });
  }
  let chars = 0;
  for (const text of entries.values()) chars += text.length;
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
// Deterministic fold
// ═══════════════════════════════════════════════════════════════════════════

interface FoldedEntry extends LoopMemoryEntry {
  /** The round that last changed this entry. Overwriting keeps the position;
   *  a same-text upsert is a no-op and keeps the round. */
  round: number;
}

interface MemoryOperation {
  round: number;
  /** Directives apply at (redoRound, 0); a round's k-th dream at (round, 1, k);
   *  its evaluation at (round, 2). Equal positions fold by `order`. */
  slot: 0 | 1 | 2;
  /** Chain order for equal positions (directive chain / dream order). */
  order: number;
  /** Recovery patches are upsert-only. */
  allowRemove: boolean;
  /** The operation ceiling for THIS source (dreams allow 64). */
  maxOperations: number;
  patch: LoopMemoryPatch;
}

function invalidMemoryOperations(issues: LoopMemoryIssue[]): Error {
  // A committed history whose operations do not compose is corrupt. Read
  // projections fail closed instead of fabricating a partial cognition.
  return new Error(
    "loop_memory_invalid: committed memory operations are inconsistent: " +
    issues.map((issue) => `${issue.path} ${issue.code}`).join("; "),
  );
}

/** Normalize a patch against the exact entry set it applies to. This is the
 *  ONE structural defense shared by the committed fold, receipts and metrics;
 *  callers never compare a raw (untrimmed) patch. */
function normalizedPatchFor(
  base: LoopMemoryView,
  patch: LoopMemoryPatch,
  options: LoopMemoryValidationOptions,
): LoopMemoryPatch {
  const validation = validateLoopMemoryPatch(patch, base, options);
  if (validation.issues.length > 0 || !validation.patch) {
    throw invalidMemoryOperations(validation.issues);
  }
  return validation.patch;
}

function applyNormalizedOperation(
  entries: FoldedEntry[],
  patch: LoopMemoryPatch,
  round: number,
): void {
  for (const entry of patch.upsert ?? []) {
    const index = entries.findIndex((existing) => existing.id === entry.id);
    if (index === -1) {
      entries.push({ ...entry, round });
      continue;
    }
    if (entries[index]!.text === entry.text) continue; // same text: no-op
    entries[index] = { ...entry, round };
  }
  for (const id of patch.remove ?? []) {
    const index = entries.findIndex((existing) => existing.id === id);
    entries.splice(index, 1);
  }
}

function applyOperation(entries: FoldedEntry[], operation: MemoryOperation): void {
  const base = loopMemoryView(entries.map(({ id, text, round }) => ({
    id, text, round,
  })));
  const patch = normalizedPatchFor(base, operation.patch, {
    allowRemove: operation.allowRemove,
    maxOperations: operation.maxOperations,
  });
  applyNormalizedOperation(entries, patch, operation.round);
}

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

function classifyNormalizedPatch(
  before: LoopMemoryView,
  patch: LoopMemoryPatch,
): LoopMemoryPatchClassification {
  const beforeText = new Map(before.entries.map((entry) => [entry.id, entry.text]));
  const upsertedIds: string[] = [];
  const addedIds: string[] = [];
  const rewrittenIds: string[] = [];
  const noOpUpsertIds: string[] = [];
  for (const entry of patch.upsert ?? []) {
    if (!beforeText.has(entry.id)) {
      addedIds.push(entry.id);
      upsertedIds.push(entry.id);
      continue;
    }
    if (beforeText.get(entry.id) !== entry.text) {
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

/** Classify a patch against the base it applies to. The caller owns the
 *  provenance label (evaluation vs recovery); the facts are source-independent.
 *  A recovery caller passes `allowRemove: false`. */
export function classifyLoopMemoryPatch(
  before: LoopMemoryView,
  patch: LoopMemoryPatch,
  options: LoopMemoryValidationOptions,
): LoopMemoryPatchClassification {
  return classifyNormalizedPatch(
    before,
    normalizedPatchFor(before, patch, options),
  );
}

/** The ONE directive fence: a patch survives only when every later directive
 *  on the chain redoes at or after its redo round. `deriveLoopMemory`,
 *  `survivingMemoryDirectives` and metrics all read this predicate. */
function directivePatchSurvives(
  directives: ReadonlyArray<CommittedRoundView>,
  index: number,
): boolean {
  const redoRound = directives[index]?.recovery?.target.redo_round;
  if (redoRound === undefined) return false;
  return directives
    .slice(index + 1)
    .every((later) =>
      (later.recovery?.target.redo_round ?? Number.POSITIVE_INFINITY) >= redoRound);
}

/** Committed rollback directives whose memory patch is still on the current
 *  branch, in chain order. A fenced directive is excluded: its patch belongs
 *  to an abandoned branch, even though the directive remains in the chain. */
export function survivingMemoryDirectives(
  history: { directives: ReadonlyArray<CommittedRoundView> },
): CommittedRoundView[] {
  return history.directives.filter((directive, index) =>
    directive.recovery?.memory_patch !== undefined &&
    directivePatchSurvives(history.directives, index));
}

/** Fold every committed memory operation at a position BEFORE `(round, 1)`.
 *
 *  - a directive's patch lives at `(target.redo_round, 0)`, so a redo's own
 *    compile and submission both see it;
 *  - a committed round's k-th dream lives at `(round, 1, k)`;
 *  - its evaluation's patch lives at `(round, 2)`;
 *  - equal `(redo_round, 0)` positions fold in directive-chain order; dream
 *    positions fold in submission order;
 *  - a directive patch survives only through `directivePatchSurvives`.
 *
 *  Only rounds BELOW `round` are folded: the held round's own dreams and
 *  evaluation are not committed yet. `evaluationMemoryBase` is the one
 *  function that adds the held dreams on top. */
export function deriveLoopMemory(
  history: {
    /** Current-branch evaluation rounds, ascending. */
    rounds: ReadonlyArray<CommittedRoundView>;
    /** Current-branch rollback directives, chain order. */
    directives: ReadonlyArray<CommittedRoundView>;
  },
  round: number,
): LoopMemoryView {
  const operations: MemoryOperation[] = [];
  const directives = history.directives;
  directives.forEach((directive, index) => {
    const recovery = directive.recovery;
    const patch = recovery?.memory_patch;
    if (!recovery || !patch) return;
    const redoRound = recovery.target.redo_round;
    if (redoRound > round) return;
    if (!directivePatchSurvives(directives, index)) return;
    operations.push({
      round: redoRound,
      slot: 0,
      order: index,
      allowRemove: false,
      maxOperations: LOOP_MEMORY_LIMITS.patchMaxOperations,
      patch,
    });
  });
  history.rounds.forEach((view, index) => {
    if (view.round >= round) return;
    (view.dreams ?? []).forEach((patch, dreamIndex) => {
      operations.push({
        round: view.round,
        slot: 1,
        order: dreamIndex,
        allowRemove: true,
        maxOperations: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
        patch,
      });
    });
    const patch = view.evaluation?.memory_patch;
    if (!patch) return;
    operations.push({
      round: view.round,
      slot: 2,
      order: index,
      allowRemove: true,
      maxOperations: LOOP_MEMORY_LIMITS.patchMaxOperations,
      patch,
    });
  });
  operations.sort((left, right) =>
    left.round - right.round ||
    left.slot - right.slot ||
    left.order - right.order);
  const entries: FoldedEntry[] = [];
  for (const operation of operations) applyOperation(entries, operation);
  return loopMemoryView(entries);
}

/** The baseline a round's evaluation patch is validated against: the
 *  committed fold below `round`, then the HELD round's dreams in the order
 *  the Agent applied them. This is the ONE function every place that measures
 *  an evaluation patch uses (submission boundary, coordinator, live and
 *  rebuilt receipts, metrics, compiler), so the same id added by a dream and
 *  removed by the evaluation composes identically everywhere. A dream that
 *  does not compose fails closed with `loop_memory_invalid`. */
export function evaluationMemoryBase(
  history: {
    rounds: ReadonlyArray<CommittedRoundView>;
    directives: ReadonlyArray<CommittedRoundView>;
  },
  round: number,
  dreams: ReadonlyArray<LoopMemoryPatch> = [],
): LoopMemoryView {
  const committed = deriveLoopMemory(history, round);
  if (dreams.length === 0) return committed;
  const entries: FoldedEntry[] = committed.entries.map(({ id, text, round: entryRound }) => ({
    id,
    text,
    round: entryRound,
  }));
  for (const patch of dreams) {
    applyOperation(entries, {
      round,
      slot: 1,
      order: 0,
      allowRemove: true,
      maxOperations: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
      patch,
    });
  }
  return loopMemoryView(entries);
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
  const normalized = normalizedPatchFor(before, patch, options);
  const classification = classifyNormalizedPatch(before, normalized);
  // A required-but-empty patch (and a same-text "upsert") changed nothing.
  // Reporting a zero-effect object would add per-round noise to every
  // model-facing receipt; null means "no memory effect".
  if (classification.upsertedIds.length === 0 &&
      classification.removedIds.length === 0) {
    return null;
  }
  const entries: FoldedEntry[] = before.entries.map((entry) => ({ ...entry }));
  applyNormalizedOperation(entries, normalized, 0);
  return {
    upserted: [...classification.upsertedIds],
    removed: [...classification.removedIds],
    entries_after: entries.length,
    chars_after: entries.reduce((sum, entry) => sum + entry.text.length, 0),
  };
}

/** The baseline a rollback directive's patch was validated with: the fold at
 *  its `redo_round` over the rounds and ONLY the directives that precede it on
 *  the chain. The directive itself (and anything after it) is excluded, or its
 *  own upserts would read as no-ops. Before the directive is committed it is
 *  simply absent from the chain, so the live recover path, receipts and
 *  metrics share this one baseline. */
export function recoveryLoopMemoryBase(
  history: {
    rounds: ReadonlyArray<CommittedRoundView>;
    directives: ReadonlyArray<CommittedRoundView>;
  },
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
  history: {
    rounds: ReadonlyArray<CommittedRoundView>;
    directives: ReadonlyArray<CommittedRoundView>;
  },
  directive: RecoveryDirective,
): LoopMemoryEffect | null {
  return loopMemoryEffect(
    recoveryLoopMemoryBase(history, directive),
    directive.memory_patch,
    { allowRemove: false },
  );
}
