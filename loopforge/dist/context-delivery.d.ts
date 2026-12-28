/** Selection is a pure projection of a visible branch. No acknowledgement
 * or watch cursor is advanced while compiling, inspecting or redelivering. */
import type { ToolObservationView } from "./tool-observations.js";
import { type initialInput } from "./initial-input.js";
import type { DeliveryEvent, DeliveryItem, DeliveryPlan, EvidencePosture, LoopMemoryView, MachineObservation, PromptArtifact, RoundSources } from "./protocol.js";
export declare const DELIVERY_RULES = "4.2/review-priority";
/** Transient verification material. Never persisted in receipts. */
export type RenderedInput = DeliveryItem & {
    expectedText?: string;
};
export type InputChoices = Map<string, "expand" | "display_budget">;
export declare const inputKey: (ref: string, partId: string) => string;
export declare function digest(value: unknown): string;
export declare function observation(ref: string, o: MachineObservation, detail?: boolean): {
    head?: string | undefined;
    dirty?: string[] | undefined;
    coverage?: "tracked_and_non_ignored_untracked" | undefined;
    stdoutExcerpt?: string | undefined;
    stderrExcerpt?: string | undefined;
    stdoutSha256?: string | undefined;
    stderrSha256?: string | undefined;
    commandId?: string | undefined;
    exitCode?: number | null | undefined;
    configHash?: string | undefined;
    truncated?: boolean | undefined;
    ref: string;
    providerId: string;
    kind: "git" | "custom" | "command";
    phase: "before" | "after";
    startedAt: number;
    finishedAt: number;
    status: import("./protocol.js").ObservationStatus;
};
interface EvidenceRound {
    sources?: RoundSources;
    beforeEvidence?: readonly MachineObservation[];
    afterEvidence?: readonly MachineObservation[];
}
/** Index only rounds already selected by the caller, and only on first
 * use. A held attempt may expose before evidence, never after evidence. */
export declare function observationLookup(rounds: readonly EvidenceRound[], held?: EvidenceRound | null): (ref: string) => MachineObservation | undefined;
/** Two clocks. A received instruction cannot establish a filesystem delta,
 * and an empty or unknown Git observation says nothing about new inputs. */
export declare function boundaryChanges(held?: RoundSources, previous?: EvidencePosture | null): {
    heldId: string | undefined;
    operator: number;
    relayed: number;
    workspace: {
        round: number | null;
        files: string;
    };
};
/** These events refresh the current attempt. The original context mode
 * describes how the attempt began, not how often to repeat its opening. */
export declare function isHeldUpdate(event: DeliveryEvent): boolean;
export interface DeliveryContext {
    changes?: ReturnType<typeof boundaryChanges>;
    event: DeliveryEvent;
    scope: string;
    head: string;
    independent: boolean;
    initial?: ReturnType<typeof initialInput>;
    observationAt?: (ref: string) => MachineObservation | undefined;
    toolAt?: (ref: string) => ToolObservationView | undefined;
}
/** Rank complete bodies within each group, preserving author order. The
 * mandatory count and read route survive even when the soft target is zero. */
export declare function memoryDisplay(view: LoopMemoryView, context?: DeliveryContext, chars?: number, inputCosts?: ReadonlyMap<string, number>): {
    text: string;
    items: DeliveryItem[];
    shown: string[];
    omitted: string[];
    inputChoices: InputChoices;
    openingSource: string | undefined;
};
export declare function planDelivery(artifact: PromptArtifact, context: DeliveryContext, sections: {
    id: string;
    text: string;
    mandatory: boolean;
    inputItems?: RenderedInput[];
}[], display: ReturnType<typeof memoryDisplay>, budget: number): DeliveryPlan;
/** Confirmed handoffs retain the plan and hash, without storing another
 * prompt. Digest comparisons cover the choices and their original offsets. */
export declare function validPlan(plan: DeliveryPlan, promptHash: string): boolean;
export declare function verifiedDelivery(artifact?: PromptArtifact): DeliveryPlan | undefined;
export {};
//# sourceMappingURL=context-delivery.d.ts.map