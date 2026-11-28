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
 *  D4 limits are code constants (policy is not a channel for cognition):
 *  - id: `^[a-z0-9][a-z0-9._-]{0,63}$`
 *  - one entry text: ≤ 1,000 chars (trimmed)
 *  - entries: ≤ 32
 *  - total entry text: ≤ 12,000 chars
 *  - one patch: ≤ 16 operations (upsert entries + removals)
 *  Over-limit patches are REJECTED, never truncated.
 */

import { createHash } from "node:crypto";
import type { CommittedRoundView } from "./committed-round.js";
import type {
  LoopMemoryEntry,
  LoopMemoryPatch,
  LoopMemoryView,
  RecoveryDirective,
} from "./protocol.js";

export const LOOP_MEMORY_LIMITS = {
  idPattern: /^[a-z0-9][a-z0-9._-]{0,63}$/,
  entryMaxChars: 1_000,
  maxEntries: 32,
  totalMaxChars: 12_000,
  patchMaxOperations: 16,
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
}

// ═══════════════════════════════════════════════════════════════════════════
// View
// ═══════════════════════════════════════════════════════════════════════════

/** The deterministic view of an ordered entry list. The hash covers the
 *  exact id/text order, so any reorder or edit changes the state hash. */
export function loopMemoryView(
  entries: ReadonlyArray<LoopMemoryEntry>,
): LoopMemoryView {
  const ordered = entries.map((entry) => ({ id: entry.id, text: entry.text }));
  return {
    entries: ordered,
    chars: ordered.reduce((sum, entry) => sum + entry.text.length, 0),
    hash: createHash("sha256")
      .update(JSON.stringify(ordered.map((entry) => [entry.id, entry.text])))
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
 *  snapshot parser and the commit store's write refusal. */
function structuralIssues(raw: unknown): {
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
  if (operations > LOOP_MEMORY_LIMITS.patchMaxOperations) {
    push("memory_patch", "patch_too_large",
      `a memory_patch may contain at most ${LOOP_MEMORY_LIMITS.patchMaxOperations} operations`);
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
export function isLoopMemoryPatchStructure(value: unknown): value is LoopMemoryPatch {
  return structuralIssues(value).issues.length === 0;
}

/** Every structural defect in a raw patch, for diagnostics. */
export function loopMemoryStructureIssues(raw: unknown): LoopMemoryIssue[] {
  return structuralIssues(raw).issues;
}

/** The normalized structural patch, or null when the raw value is not one.
 *  Lenient parsers (the evaluation normalizer) use this after diagnostics. */
export function normalizeLoopMemoryPatch(raw: unknown): LoopMemoryPatch | null {
  const structural = structuralIssues(raw);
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
  const structural = structuralIssues(raw);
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
  /** Directives apply at (redoRound, 0), evaluations at (round, 1). */
  slot: 0 | 1;
  /** Chain order for equal positions. */
  order: number;
  /** Recovery patches are upsert-only. */
  allowRemove: boolean;
  patch: LoopMemoryPatch;
}

function applyOperation(entries: FoldedEntry[], operation: MemoryOperation): void {
  const base = loopMemoryView(entries.map(({ id, text }) => ({ id, text })));
  const validation = validateLoopMemoryPatch(
    operation.patch, base, { allowRemove: operation.allowRemove });
  if (validation.issues.length > 0 || !validation.patch) {
    // A committed history whose operations do not compose is corrupt. Read
    // projections fail closed instead of fabricating a partial cognition.
    throw new Error(
      "loop_memory_invalid: committed memory operations are inconsistent: " +
      validation.issues.map((issue) => `${issue.path} ${issue.code}`).join("; "),
    );
  }
  const patch = validation.patch;
  for (const entry of patch.upsert ?? []) {
    const index = entries.findIndex((existing) => existing.id === entry.id);
    if (index === -1) {
      entries.push({ ...entry, round: operation.round });
      continue;
    }
    if (entries[index]!.text === entry.text) continue; // same text: no-op
    entries[index] = { ...entry, round: operation.round };
  }
  for (const id of patch.remove ?? []) {
    const index = entries.findIndex((existing) => existing.id === id);
    entries.splice(index, 1);
  }
}

/** Fold every committed memory operation at a position BEFORE `(round, 1)`.
 *
 *  - an evaluation's patch lives at `(evaluation.round, 1)`;
 *  - a directive's patch lives at `(target.redo_round, 0)`, so a redo's own
 *    compile and submission both see it;
 *  - equal `(redo_round, 0)` positions fold in directive-chain order;
 *  - a directive patch survives only when every later directive on the chain
 *    redoes at or after its redo round — the same fence `resolveBranchViews`
 *    applies to rounds.
 *
 *  The baseline for a redo is this same function with `round = redo_round`:
 *  one fold, no second derivation. */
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
    const survives = directives
      .slice(index + 1)
      .every((later) =>
        (later.recovery?.target.redo_round ?? Number.POSITIVE_INFINITY) >= redoRound);
    if (!survives) return;
    operations.push({
      round: redoRound,
      slot: 0,
      order: index,
      allowRemove: false,
      patch,
    });
  });
  history.rounds.forEach((view, index) => {
    if (view.round >= round) return;
    const patch = view.evaluation?.memory_patch;
    if (!patch) return;
    operations.push({
      round: view.round,
      slot: 1,
      order: index,
      allowRemove: true,
      patch,
    });
  });
  operations.sort((left, right) =>
    left.round - right.round ||
    left.slot - right.slot ||
    left.order - right.order);
  const entries: FoldedEntry[] = [];
  for (const operation of operations) applyOperation(entries, operation);
  return loopMemoryView(entries.map(({ id, text }) => ({ id, text })));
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
    for (const entry of view.entries) lines.push(`- [${entry.id}] ${entry.text}`);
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
 *  relative to the entry set it was validated against. */
export function loopMemoryEffect(
  before: LoopMemoryView,
  patch: LoopMemoryPatch | undefined,
): LoopMemoryEffect | null {
  if (!patch) return null;
  const entries: FoldedEntry[] = before.entries.map((entry) => ({ ...entry, round: 0 }));
  applyOperation(entries, {
    round: 0,
    slot: 1,
    order: 0,
    allowRemove: true,
    patch,
  });
  const beforeMap = new Map(before.entries.map((entry) => [entry.id, entry.text]));
  const afterMap = new Map(entries.map((entry) => [entry.id, entry.text]));
  // The ids, not counts: the Agent sees exactly which of its entries changed.
  const upserted = (patch.upsert ?? [])
    .map((entry) => entry.id)
    .filter((id) => afterMap.has(id) && beforeMap.get(id) !== afterMap.get(id));
  const removed = (patch.remove ?? [])
    .filter((id) => beforeMap.has(id) && !afterMap.has(id));
  // A required-but-empty patch (and a same-text "upsert") changed nothing.
  // Reporting a zero-effect object would add per-round noise to every
  // model-facing receipt; null means "no memory effect".
  if (upserted.length === 0 && removed.length === 0) return null;
  return {
    upserted,
    removed,
    entries_after: entries.length,
    chars_after: entries.reduce((sum, entry) => sum + entry.text.length, 0),
  };
}

/** The memory effect of a rollback directive's patch, measured against the
 *  entry set that patch was validated with: the fold at the directive's
 *  `redo_round` over the rounds and ONLY the directives that precede it on the
 *  chain. The directive itself (and anything after it) is excluded, or its
 *  own upserts would read as no-ops. Before the directive is committed it is
 *  simply absent from the chain, so the live recover path and every committed
 *  read surface share this one baseline. */
export function recoveryMemoryEffect(
  history: {
    rounds: ReadonlyArray<CommittedRoundView>;
    directives: ReadonlyArray<CommittedRoundView>;
  },
  directive: RecoveryDirective,
): LoopMemoryEffect | null {
  const index = history.directives.findIndex((item) =>
    item.recovery?.transaction_id === directive.transaction_id);
  const prior = index === -1
    ? history.directives
    : history.directives.slice(0, index);
  return loopMemoryEffect(
    deriveLoopMemory(
      { rounds: history.rounds, directives: prior },
      directive.target.redo_round,
    ),
    directive.memory_patch,
  );
}
