import type { MemoryWatch, ReceivedInput, RoundSources } from "./protocol.js";
export interface MemoryScope {
    sources?: RoundSources;
    beforeEvidence?: readonly unknown[];
    beforeCount?: number;
}
/** An ephemeral index of already encountered, branch-visible positions.
 * Never includes future inputs, future command results or external stores. */
export declare class MemorySources {
    readonly refs: Map<string, "before" | "after" | "input" | "memory">;
    readonly trusted: Map<string, ReceivedInput>;
    private readonly inputKeys;
    private readonly offsets;
    latest?: string;
    private readonly observations;
    expose(scope: MemoryScope, count: number): void;
    /** Order is local receipt order only. An explicit replacement may itself
     * be replaced under a new message ID. No interpretation of revision names. */
    changes(watch: MemoryWatch): {
        ref: string;
        change: string;
        through: string;
    }[];
    pending(w: MemoryWatch): {
        ref: string;
        change: string;
        through: string;
    }[];
    encounters(w: MemoryWatch, heldId?: string): string[];
}
//# sourceMappingURL=memory-sources.d.ts.map