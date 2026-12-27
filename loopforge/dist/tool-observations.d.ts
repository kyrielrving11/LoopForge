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
export interface ToolObservationView extends Omit<ToolObservation, "material"> {
    ref: string;
    kind: "tool";
    phase: "during";
    afterInputs: number;
    afterDreams: number;
    availability: "retained_excerpt" | "recheck_provider" | "not_retained";
    material: ToolObservation["material"] | {
        kind: "excerpt";
        start: number;
        end: number;
    };
}
/** A provider's pointer is a historical locator. Only a fresh provider
 * response can say whether it still works. No IO is allowed here. */
export declare function toolView(ref: string, row: Row, detail?: boolean): ToolObservationView;
export {};
//# sourceMappingURL=tool-observations.d.ts.map