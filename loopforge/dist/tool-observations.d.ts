import type { RoundSources, ToolObservation } from "./protocol.js";
export declare const dimensions: readonly ["object", "version", "sample", "environment", "configuration", "unit", "coverage"];
export declare function validObservation(v: unknown): v is ToolObservation;
type Row = NonNullable<RoundSources["toolObservations"]>[number];
type Scope = {
    sources?: RoundSources;
};
export declare function toolRef(s: RoundSources, row: Row): string;
export declare function validToolPositions(s: RoundSources): boolean;
/** Only already visible records can satisfy idempotence or a source read. */
export declare function priorTool(scopes: readonly Scope[], record: ToolObservation): string | undefined;
export declare function toolLookup(scopes: readonly Scope[], held?: Scope | null): (ref: string) => {
    afterDreams: number;
    afterInputs: number;
    record: ToolObservation;
} | undefined;
/** A provider's pointer is a historical locator. Only a fresh provider
 * response can say whether it still works. No IO is allowed here. */
export declare function toolView(ref: string, row: Row, detail?: boolean): {
    afterInputs: number;
    afterDreams: number;
    availability: string;
    material: {
        kind: "metadata";
    } | {
        kind: "pointer";
        lifetime: "session" | "workspace" | "version";
        scopeId: string;
    } | {
        kind: "excerpt";
        start: number;
        text: string;
    } | {
        kind: "excerpt";
        start: number;
        end: number;
    };
    providerId: string;
    resultId: string;
    observedAt: number;
    dimensions?: {
        object?: string;
        version?: string;
        sample?: string;
        environment?: string;
        configuration?: string;
        unit?: string;
        coverage?: string;
    };
    ref: string;
    kind: "tool";
    phase: string;
};
export {};
//# sourceMappingURL=tool-observations.d.ts.map