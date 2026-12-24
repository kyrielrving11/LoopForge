import type { LoopMemoryEffect, LoopMemoryPatch, LoopMemoryView, LoopMemoryViewEntry, MemoryVersion } from "./protocol.js";
import { MemorySources } from "./memory-sources.js";
import { type LoopMemoryIssue } from "./memory-patch.js";
export interface LoopMemoryValidationOptions {
    allowRemove: boolean;
    continuing?: boolean;
}
export interface LoopMemoryPatchClassification {
    upsertedIds: string[];
    addedIds: string[];
    rewrittenIds: string[];
    noOpUpsertIds: string[];
    removedIds: string[];
}
export interface MemoryRevision {
    position: string;
    round: number;
    held: boolean;
    entry: LoopMemoryViewEntry;
    version: MemoryVersion;
    removed: boolean;
}
export interface FoldPosition {
    prefix: string;
    round: number;
    held: boolean;
}
export interface MemoryFoldResult {
    patch?: LoopMemoryPatch;
    issues: LoopMemoryIssue[];
    classification?: LoopMemoryPatchClassification;
    effect?: LoopMemoryEffect | null;
}
/** Used on an isolated replay or a disposable candidate. No state escapes a
 * failed operation. Historical revisions are collected only on demand. */
export declare class MemoryState {
    readonly catalog: MemorySources;
    private entries;
    private versions;
    private watches;
    private expanded;
    private next;
    chars: number;
    get size(): number;
    constructor(catalog?: MemorySources, base?: LoopMemoryView);
    apply(raw: unknown, options: LoopMemoryValidationOptions, at: FoldPosition, revisions?: MemoryRevision[]): MemoryFoldResult;
    view(round: number, heldId?: string): LoopMemoryView;
}
//# sourceMappingURL=memory-fold.d.ts.map