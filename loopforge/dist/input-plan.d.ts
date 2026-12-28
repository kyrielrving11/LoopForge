import type { OperatorAcceptance, TaskDeclaration, DeliveryItem, InputPart, OperatorFocus, ReceivedInput, RoundSources } from "./protocol.js";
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
    indexed?: true;
    backgroundRef?: string;
};
type InputContent = Active | {
    reason: "requires_revalidation";
    part: InputPart;
} | {
    reason: "revision";
    target: Omit<InputPart, "text">;
} | {
    reason: "withdrawal";
    original: string;
    indexed?: true;
} | {
    reason: "unresolved";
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
        partId?: string;
        span?: InputPart["span"];
    }[];
    earlierRetiredParts: number;
}
export declare const INPUT_READ_ROUTE = "[view=inputs select=read with refs=[localRef] and partId]";
/** Opening a pointer changes only the representation, never its label. */
export declare function renderInputLine(line: InputLine, expand?: boolean): string;
export declare function planInputs(inputs: ReceivedInput[], prior: ReadonlySet<string>, held?: RoundSources): {
    current: {
        earlierRetiredParts?: number | undefined;
        retired: {
            localRef: string;
            supplementOf?: string;
            span?: {
                start: number;
                end: number;
            };
            partId?: string;
            scope?: import("./protocol.js").InputScope;
            request?: {
                source: string;
                requestId: string;
            };
            inactiveBy?: string;
            changedBy?: string;
            requiresRevalidation?: true;
        }[];
        priorBranch?: {
            requiresRevalidation: true;
            text: string;
            localRef: string;
            supplementOf?: string;
            span?: {
                start: number;
                end: number;
            };
            partId?: string;
            scope?: import("./protocol.js").InputScope;
            request?: {
                source: string;
                requestId: string;
            };
            inactiveBy?: string;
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
        request?: {
            source: string;
            requestId: string;
        } | undefined;
        scope?: import("./protocol.js").InputScope | undefined;
        partId?: string | undefined;
        localRef: string;
        supplementOf?: string | undefined;
        span?: {
            start: number;
            end: number;
        } | undefined;
        inactiveBy?: string | undefined;
        changedBy?: string | undefined;
        requiresRevalidation?: true | undefined;
    }[];
    earlierEdits: number;
};
/** Resolve scope once. Only the initial task has a body here. Historical text
 * stays at its original address, even after a partial replacement or withdrawal. */
export declare function taskDeclaration(acceptance: OperatorAcceptance, plan?: InputPlan, constraints?: string[]): TaskDeclaration;
export declare function taskIndexLines(declaration: TaskDeclaration): string[];
export {};
//# sourceMappingURL=input-plan.d.ts.map