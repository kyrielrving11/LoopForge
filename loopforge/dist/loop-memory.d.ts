/** The single branch fold for compilation, write planning and read views. */
import type { CommittedRoundView } from "./committed-round.js";
import type { LoopMemoryEffect, LoopMemoryPatch, LoopMemoryView, LoopMemoryViewEntry, RecoveryDirective } from "./protocol.js";
import { MemoryState, type LoopMemoryPatchClassification, type LoopMemoryValidationOptions, type MemoryRevision } from "./memory-fold.js";
import type { MemoryScope } from "./memory-sources.js";
import { type LoopMemoryIssue } from "./memory-patch.js";
export * from "./memory-patch.js";
export type { LoopMemoryEffect, LoopMemoryPatchClassification, LoopMemoryValidationOptions };
interface MemoryHistory {
    rounds: ReadonlyArray<CommittedRoundView>;
    directives: ReadonlyArray<CommittedRoundView>;
}
export declare function emptyLoopMemoryView(): LoopMemoryView;
export declare function loopMemoryView(entries: ReadonlyArray<LoopMemoryViewEntry>): LoopMemoryView;
type Base = LoopMemoryView | MemoryFrame;
/** A candidate always gets its own disposable state. Failed writes cannot
 * leak changes into a subsequent read. */
export declare function planMemoryPatch(raw: unknown, base: Base, options: LoopMemoryValidationOptions): import("./memory-fold.js").MemoryFoldResult;
export declare function validateLoopMemoryPatch(raw: unknown, base: Base, options: LoopMemoryValidationOptions): {
    patch: LoopMemoryPatch | undefined;
    issues: LoopMemoryIssue[];
};
export declare function classifyLoopMemoryPatch(before: Base, patch: LoopMemoryPatch, options: LoopMemoryValidationOptions): LoopMemoryPatchClassification;
export declare function loopMemoryEffect(before: Base, patch: LoopMemoryPatch | undefined, options?: LoopMemoryValidationOptions): LoopMemoryEffect | null;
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
/** Committed rollback directives whose memory patch is still on the current
 *  branch, in chain order. A fenced directive is excluded: its patch belongs
 *  to an abandoned branch, even though the directive remains in the chain. */
export declare function survivingMemoryDirectives(history: {
    directives: ReadonlyArray<CommittedRoundView>;
}): CommittedRoundView[];
/** Fold directives at their redo position before Dreams and evaluation.
 * Commands collected after submission become citable only after that fold. */
export declare function memoryFrame(history: MemoryHistory, options?: ReplayLoopMemoryOptions, dream?: boolean): MemoryFrame;
export declare function replayLoopMemory(history: MemoryHistory, options?: ReplayLoopMemoryOptions): LoopMemoryView;
export declare function deriveLoopMemory(history: MemoryHistory, round: number): LoopMemoryView;
export declare function evaluationMemoryBase(history: MemoryHistory, round: number, dreams?: ReadonlyArray<LoopMemoryPatch>, held?: MemoryScope): LoopMemoryView;
/** Only whole items can enter the display. Charge headers, omissions and
 * the read route against the same rendered UTF-8 budget. */
export declare function memoryDisplay(view: LoopMemoryView): {
    text: string;
    shown: string[];
    omitted: string[];
};
export declare function formatLoopMemoryPrompt(view: LoopMemoryView): string;
export declare function formatLoopMemorySummary(view: LoopMemoryView): string;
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
//# sourceMappingURL=loop-memory.d.ts.map