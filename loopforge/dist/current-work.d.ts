/** The public current index and native compact notice use the same projection.
 * Neither reads from the transcript or acknowledges a delivery. */
import type { loadCommittedHistory } from "./history.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
type History = ReturnType<typeof loadCommittedHistory>;
export declare function currentHandoff(history: History, held: RoundTransactionSnapshot): {
    reportRef?: string | undefined;
    round: number;
    report: string;
} | null;
export declare function currentWorkIndex(history: History, held: RoundTransactionSnapshot, inputs?: import("./protocol.js").ReceivedInput[], prior?: ReadonlySet<string>): {
    forOrientationOnly: boolean;
    deliveryRef: string | undefined;
    selected: number;
    updated: number;
    continuingParts: number;
    revalidationParts: number;
    unresolved: number;
    retired: number;
    withdrawals: number;
    scoped: boolean;
    hardConstraints: number;
    relay: boolean;
    answers: number;
    heldDreams: number;
    memoryEntries: number;
    markedForReview: number;
    retryPending: boolean;
    restored: boolean;
    handoff: boolean;
    read: {
        restore: {
            loopId: string;
            view: string;
            select: string;
        };
        select: string[];
        views: string[];
    };
};
/** Position, counts and read routes only. Never copy source text or memory contents. */
export declare function compactNotice(history: History, held: RoundTransactionSnapshot): string;
export {};
//# sourceMappingURL=current-work.d.ts.map