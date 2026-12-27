import type { DeliveryPlan, InputPart, ReceivedInput } from "./protocol.js";
/** Positions describe authority. Render facts describe the selected delivery
 * only. Neither is an acknowledgement of delivery or a new instruction. */
export declare function inputDirectory(inputs: ReceivedInput[], prior: ReadonlySet<string>, plan?: DeliveryPlan): {
    length: number;
    unresolved: boolean;
    requiresRevalidation: boolean;
    positions: (Omit<InputPart, "text" | "localRef"> & {
        status: string;
    })[];
    display: Pick<DeliveryPlan["items"][number], "partId" | "sourceSpan" | "form" | "sharedWith" | "reasons" | "gap">[];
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
//# sourceMappingURL=input-directory.d.ts.map