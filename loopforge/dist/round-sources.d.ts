import type { ReceivedInput, RoundSources, TrustedInput } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedHistory } from "./history.js";
/** The branch distinguishes a redo from the abandoned numeric round. */
export declare function newSources(loopId: string, branch: string, round: number): RoundSources;
export declare function validTrustedInput(v: unknown): v is TrustedInput;
export declare function appendInput(sources: RoundSources, input: TrustedInput | string): RoundSources;
export declare function visibleInputs(history: CommittedHistory, held?: RoundSources): ReceivedInput[];
export declare function priorInput(inputs: ReceivedInput[], next: TrustedInput): ReceivedInput | "conflict" | undefined;
export declare function beforeRef(s: RoundSources, index: number): string;
/** A pinned source must have actually existed before this Dream. B1 permits
 * only originals and before observations of the same logical round. */
export declare function basisAvailable(s: RoundSources, count: number, refs: unknown): refs is string[];
export declare function validSources(t: RoundTransactionSnapshot): boolean;
type Part = {
    localRef: string;
    partId?: string;
    text: string;
    changedBy?: string;
};
/** Apply only a precise earlier target in the same source and request. A
 * missing or conflicting target cannot silently withdraw an active part. */
export declare function resolveInputs(inputs: ReceivedInput[]): {
    active: Part[];
    retired: Part[];
    unresolved: string[];
};
export declare function inputDigest(inputs: ReceivedInput[]): string;
export declare function inputProjection(inputs: ReceivedInput[]): {
    inputNotes?: undefined;
} | {
    inputNotes: string;
};
export {};
//# sourceMappingURL=round-sources.d.ts.map