/** One projection for the work prompt and read-only orientation. Authority
 * belongs to workingInputs. Display decisions never edit the originals. */
import type { DeliveryItem, InputPart, OperatorFocus, ReceivedInput, RoundSources } from "./protocol.js";
export declare const inputHeadings: {
    readonly input_focus: "Current work · source-selected requests";
    readonly input_arrivals: "Operator requests updated this round";
    readonly input_changes: "Changes to operator inputs";
    readonly input_unresolved: "Unresolved operator input · verify before relying on it";
    readonly operator_inputs: "Continuing operator inputs";
    readonly input_prior: "Prior branch after restore. Recheck external permissions and effects before acting. Keep existing limits.";
};
type Group = keyof typeof inputHeadings;
type Active = {
    reason: "active";
    part: InputPart;
    sharedWith?: DeliveryItem["sharedWith"];
};
type InputContent = Active | {
    reason: "requires_revalidation";
    part: InputPart;
} | {
    reason: "revision";
    target: Omit<InputPart, "text">;
} | {
    reason: "withdrawal" | "unresolved";
    original: string;
};
type InputLine = InputContent & {
    ref: string;
    relation: ReceivedInput["relation"]["kind"];
    received: boolean;
};
export interface InputPlan {
    groups: Partial<Record<Group, InputLine[]>>;
    retired: {
        ref: string;
        by: string;
    }[];
    earlierRetiredParts: number;
}
/** Keep originals and positions structured until the prompt is rendered. */
export declare function renderInputLine(line: InputLine): string;
export declare function planInputs(inputs: ReceivedInput[], prior: ReadonlySet<string>, held?: RoundSources): {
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
    plan: InputPlan | undefined;
};
/** The location view inherits the exact groups of the work prompt. */
export declare function operatorFocus(plan?: InputPlan): OperatorFocus;
export declare function orientation(plan?: InputPlan): {
    active: InputPart[];
    editsThisRound: {
        kind: "new" | "unspecified" | "supplement" | "replace" | "withdraw";
        partId?: string | undefined;
        localRef: string;
        span?: {
            start: number;
            end: number;
        } | undefined;
        changedBy?: string | undefined;
        requiresRevalidation?: true | undefined;
    }[];
    earlierEdits: number;
};
export {};
//# sourceMappingURL=input-plan.d.ts.map