import type { LoopMemoryPatch } from "./protocol.js";
/** Independent budgets. The patch budget is for serialized UTF-8 JSON,
 * including escaping and metadata. There is no entry or Dream quota. */
export declare const LOOP_MEMORY_LIMITS: {
    readonly idPattern: RegExp;
    readonly patchBytes: number;
    readonly displayBytes: number;
    readonly pageBytes: number;
};
export interface LoopMemoryIssue {
    path: string;
    code: string;
    detail: string;
}
export interface LoopMemoryValidation {
    patch?: LoopMemoryPatch;
    issues: LoopMemoryIssue[];
}
/** Assign once at the live submission boundary. Validation and replay
 * require persisted IDs and must never allocate or merge entries. */
export declare function identifyNewEntries(raw: unknown): unknown;
export declare function parseMemoryPatch(raw: unknown): LoopMemoryValidation;
export declare function isLoopMemoryPatchStructure(raw: unknown): raw is LoopMemoryPatch;
export declare function isDreamPatch(raw: unknown): raw is LoopMemoryPatch;
export declare function loopMemoryStructureIssues(raw: unknown): LoopMemoryIssue[];
export declare function normalizeLoopMemoryPatch(raw: unknown): LoopMemoryPatch | null;
//# sourceMappingURL=memory-patch.d.ts.map