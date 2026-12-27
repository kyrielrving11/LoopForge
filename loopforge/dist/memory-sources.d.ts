import { initialInput } from "./initial-input.js";
import type { MemoryWatch, OperatorAcceptance, ReceivedInput, RoundSources } from "./protocol.js";
export interface MemoryScope {
    loopId?: string;
    operatorAcceptance?: OperatorAcceptance | null;
    sources?: RoundSources;
    beforeEvidence?: readonly unknown[];
    beforeCount?: number;
}
/** An ephemeral index of already encountered, branch-visible positions.
 * Never includes future inputs, future command results or external stores. */
export declare class MemorySources {
    initial?: ReturnType<typeof initialInput>;
    readonly refs: Map<string, "initial" | "memory" | "input" | "before" | "after" | "tool">;
    readonly trusted: Map<string, ReceivedInput>;
    private readonly resolution;
    private named?;
    private readonly offsets;
    latest?: string;
    /** A request epoch never revives after a switch, even when IDs recur. */
    request?: string;
    epoch?: string;
    private requestKey?;
    private prior?;
    private readonly observations;
    private readonly toolOffsets;
    /** A same-number redo has no current request until a new trusted
     * input is anchored. Old identities remain available for exact edits. */
    resetRequest(): void;
    /** Index only surviving named parts at the current fold position. */
    hasInputPart(ref: string, partId: string): boolean;
    /** A reservation and a request-scoped opening require the same identity. */
    currentRequest(): {
        source: string;
        requestId: string;
    } | null;
    expose(scope: MemoryScope, count: number, dreams?: number): void;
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