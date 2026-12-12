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
import type { CommittedRoundView } from "./committed-round.js";
import type { LoopMemoryPatch, LoopMemoryView, LoopMemoryViewEntry, RecoveryDirective } from "./protocol.js";
export declare const LOOP_MEMORY_LIMITS: {
    readonly idPattern: RegExp;
    readonly entryMaxChars: 1000;
    readonly maxEntries: 32;
    readonly totalMaxChars: 12000;
    /** Evaluation and recovery/rollback patches. */
    readonly patchMaxOperations: 16;
    /** Dreams are an explicit maintenance action; they may touch more entries
     *  than a round's evaluation. The ceiling is per dream, by source. */
    readonly dreamPatchMaxOperations: 64;
    /** Dreams a single held round may accumulate before it commits. */
    readonly maxDreamsPerRound: 4;
};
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
/** The deterministic view of an ordered entry list. The hash covers the
 *  exact id/text/round order, so any reorder, edit or source-round change
 *  changes the state hash. */
export declare function loopMemoryView(entries: ReadonlyArray<LoopMemoryViewEntry>): LoopMemoryView;
export declare function emptyLoopMemoryView(): LoopMemoryView;
/** Structural check used by persisted-snapshot decoding and the commit
 *  store's write refusal. It proves shape and static limits only; the
 *  cross-round `remove` existence rule is a semantic check at submission
 *  time. */
export declare function isLoopMemoryPatchStructure(value: unknown, maxOperations?: number): value is LoopMemoryPatch;
/** Every structural defect in a raw patch, for diagnostics. */
export declare function loopMemoryStructureIssues(raw: unknown, maxOperations?: number): LoopMemoryIssue[];
/** The normalized structural patch, or null when the raw value is not one.
 *  Lenient parsers (the evaluation normalizer) use this after diagnostics. */
export declare function normalizeLoopMemoryPatch(raw: unknown, maxOperations?: number): LoopMemoryPatch | null;
/** Validate a raw Agent patch against the entry set it applies to.
 *
 *  Structural defects and base-dependent defects (removing an id that does
 *  not exist, exceeding the entry/char ceilings after applying) all produce
 *  issues; the caller rejects the submission with `evaluation_invalid`
 *  (rounds) or `recovery_invalid` (recovery requests). Patches are never
 *  truncated. */
export declare function validateLoopMemoryPatch(raw: unknown, base: LoopMemoryBase, options: LoopMemoryValidationOptions): LoopMemoryValidation;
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
/** Validate a raw patch against the projected entry set it applies to. Public
 *  API: the caller keeps the full-`LoopMemoryView` form documented above. */
export declare function classifyLoopMemoryPatch(before: LoopMemoryBase, patch: LoopMemoryPatch, options: LoopMemoryValidationOptions): LoopMemoryPatchClassification;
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
/** Committed rollback directives whose memory patch is still on the current
 *  branch, in chain order. A fenced directive is excluded: its patch belongs
 *  to an abandoned branch, even though the directive remains in the chain. */
export declare function survivingMemoryDirectives(history: {
    directives: ReadonlyArray<CommittedRoundView>;
}): CommittedRoundView[];
/** Replay every committed memory operation in its deterministic order:
 *  (directive redo round, 0, chain order), (round, 1, dream order),
 *  (round, 2, round order). The local state is the only thing carried; the
 *  full view and its hash are built once at the end. */
export declare function replayLoopMemory(history: MemoryHistory, options?: ReplayLoopMemoryOptions): LoopMemoryView;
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
export declare function deriveLoopMemory(history: MemoryHistory, round: number): LoopMemoryView;
/** The baseline a round's evaluation patch is validated against: the
 *  committed fold below `round`, then the HELD round's dreams in the order
 *  the Agent applied them. A dream that does not compose fails closed with
 *  `loop_memory_invalid`. */
export declare function evaluationMemoryBase(history: MemoryHistory, round: number, dreams?: ReadonlyArray<LoopMemoryPatch>): LoopMemoryView;
/** The prompt's Loop Memory body. Rendered in EVERY prompt, in full: this is
 *  the Agent's own cognition, not a budgeted narrative. */
export declare function formatLoopMemoryPrompt(view: LoopMemoryView): string;
/** The state file's summary line. The state file is a derived reference, so it
 *  carries counts/characters/hash only — never the memory body, which has its
 *  one home in the prompt. */
export declare function formatLoopMemorySummary(view: LoopMemoryView): string;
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
export declare function loopMemoryEffect(before: LoopMemoryView, patch: LoopMemoryPatch | undefined, options?: LoopMemoryValidationOptions): LoopMemoryEffect | null;
/** The baseline a rollback directive's patch was validated with: the fold at
 *  its `redo_round` over the rounds and ONLY the directives that precede it
 *  on the chain. The directive itself (and anything after it) is excluded, or
 *  its own upserts would read as no-ops. Before the directive is committed it
 *  is simply absent from the chain, so the live recover path, receipts and
 *  metrics share this one baseline. */
export declare function recoveryLoopMemoryBase(history: MemoryHistory, directive: RecoveryDirective): LoopMemoryView;
/** The memory effect of a rollback directive's patch. */
export declare function recoveryMemoryEffect(history: MemoryHistory, directive: RecoveryDirective): LoopMemoryEffect | null;
/** One-pass receipt effects for every committed view, keyed by the view
 *  object. Audit and explain use the same map for every round instead of
 *  re-folding a prefix per view. `throughRound` stops at that round's
 *  evaluation; damage after it cannot break the earlier explanation. */
export declare function committedMemoryEffects(history: MemoryHistory, options?: {
    throughRound?: number;
}): Map<CommittedRoundView, LoopMemoryEffect | null>;
export {};
//# sourceMappingURL=loop-memory.d.ts.map