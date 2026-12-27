import type { DeliveryPlan, InputPart, ReceivedInput } from "./protocol.js";
export declare function inputDirectory(inputs: ReceivedInput[], prior: ReadonlySet<string>, plan?: DeliveryPlan): {
    display: Pick<import("./protocol.js").DeliveryItem, "partId" | "reasons" | "form" | "sourceSpan" | "sharedWith" | "gap">[];
    unresolved: boolean;
    requiresRevalidation: boolean;
    positions: (Omit<InputPart, "text" | "localRef"> & {
        status: string;
    })[];
    length: number;
    localRef: string;
    receivedOrder: number;
    origin: "operator" | "unverified_relay";
    sourceKey?: import("./protocol.js").SourceKey;
    requestId?: string;
    parts?: import("./protocol.js").InputPartSpec[];
    relation: import("./protocol.js").InputRelation;
    focusRequestIds?: string[];
    inactiveRequestIds?: string[];
}[];
/** Share the same resolution between an exact read and a comparison. */
export declare function inputReader(inputs: ReceivedInput[], prior: ReadonlySet<string>, sealed: boolean): (ref: string, partId?: string) => {
    sealed: boolean;
    unresolved: boolean;
    requiresRevalidation: boolean;
    positions: (Omit<InputPart, "text" | "localRef"> & {
        status: string;
    })[];
    localRef: string;
    receivedOrder: number;
    origin: "operator" | "unverified_relay";
    sourceKey?: import("./protocol.js").SourceKey;
    requestId?: string;
    original: string;
    parts?: import("./protocol.js").InputPartSpec[];
    relation: import("./protocol.js").InputRelation;
    focusRequestIds?: string[];
    inactiveRequestIds?: string[];
} | {
    sealed: boolean;
    changedBy?: string | undefined;
    status: string;
    requiresRevalidation?: boolean | undefined;
    inactiveBy?: string | undefined;
    localRef: string;
    origin: "operator" | "unverified_relay";
    sourceKey: import("./protocol.js").SourceKey | undefined;
    requestId: string | undefined;
    relation: import("./protocol.js").InputRelation;
    part: import("./protocol.js").InputPartSpec;
    text: string;
} | undefined;
//# sourceMappingURL=input-directory.d.ts.map