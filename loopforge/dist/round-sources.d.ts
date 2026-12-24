import type { DeliveryItem, InputPart, ReceivedInput, RoundSources, TrustedInput } from "./protocol.js";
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
/** Read only the surviving chain. Never reopen a discarded branch to
 * discover whether a newer revocation or permission used to exist. */
export declare function priorBranchRefs(history: CommittedHistory): ReadonlySet<string>;
/** Apply only a precise earlier target in the same source and request. A
 * missing or conflicting target cannot silently withdraw an active part. */
export declare function inputResolver(): {
    add: (item: ReceivedInput) => boolean;
    active: InputPart[];
    retired: InputPart[];
    unresolved: string[];
};
export declare function resolveInputs(inputs: ReceivedInput[], prior?: ReadonlySet<string>): {
    priorBranch?: {
        requiresRevalidation: true;
        localRef: string;
        span?: {
            start: number;
            end: number;
        };
        partId?: string;
        text: string;
        changedBy?: string;
    }[] | undefined;
    active: InputPart[];
    retired: InputPart[];
    unresolved: string[];
};
/** Keep direct changes to surviving text and every withdrawal in working
 * context. Earlier edits remain individually addressable in the full view. */
export declare function workingInputs(inputs: ReceivedInput[], prior?: ReadonlySet<string>): {
    current: {
        earlierRetiredParts?: number | undefined;
        retired: {
            localRef: string;
            span?: {
                start: number;
                end: number;
            };
            partId?: string;
            changedBy?: string;
            requiresRevalidation?: true;
        }[];
        priorBranch?: {
            requiresRevalidation: true;
            localRef: string;
            span?: {
                start: number;
                end: number;
            };
            partId?: string;
            text: string;
            changedBy?: string;
        }[] | undefined;
        active: InputPart[];
        unresolved: string[];
    };
    retired: InputPart[];
};
export declare function inputDigest(inputs: ReceivedInput[]): string;
/** Materialize each visible part once. Keep the source positions as offsets,
 * so an explanation never needs to rediscover a source by matching prose. */
export declare function inputProjection(inputs: ReceivedInput[], prior?: ReadonlySet<string>): {
    inputItems: DeliveryItem[];
    inputNotes: string;
};
//# sourceMappingURL=round-sources.d.ts.map