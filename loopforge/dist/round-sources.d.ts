import type { DeliveryItem, ReceivedInput, RoundSources, TrustedInput } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedHistory } from "./history.js";
/** The branch distinguishes a redo from the abandoned numeric round. */
export declare function newSources(loopId: string, branch: string, round: number): RoundSources;
export declare function validTrustedInput(v: unknown): v is TrustedInput;
export declare function appendInput(sources: RoundSources, input: TrustedInput | string): RoundSources;
export declare function visibleInputs(history: CommittedHistory, held?: RoundSources): ReceivedInput[];
export declare function priorInput(inputs: ReceivedInput[], next: TrustedInput): ReceivedInput | "conflict" | undefined;
export declare function beforeRef(s: RoundSources, index: number): string;
export declare function validSources(t: RoundTransactionSnapshot): boolean;
type Part = {
    localRef: string;
    partId?: string;
    text: string;
    changedBy?: string;
};
/** Apply only a precise earlier target in the same source and request. A
 * missing or conflicting target cannot silently withdraw an active part. */
export declare function inputResolver(): {
    add: (item: ReceivedInput) => boolean;
    active: Part[];
    retired: Part[];
    unresolved: string[];
};
export declare function resolveInputs(inputs: ReceivedInput[]): {
    active: Part[];
    retired: Part[];
    unresolved: string[];
};
export declare function inputDigest(inputs: ReceivedInput[]): string;
/** Materialize each visible part once. Keep the source positions as offsets,
 * so an explanation never needs to rediscover a source by matching prose. */
export declare function inputProjection(inputs: ReceivedInput[]): {
    inputItems: DeliveryItem[];
    inputNotes: string;
};
export {};
//# sourceMappingURL=round-sources.d.ts.map