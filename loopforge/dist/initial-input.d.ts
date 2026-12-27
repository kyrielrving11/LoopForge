import type { InitialExcerpt, OperatorAcceptance } from "./protocol.js";
/** This is a locator for the accepted task, never a reply or an authorization. */
export declare function initialInput(loopId?: string, acceptance?: OperatorAcceptance | null): {
    ref: string;
    text: string;
} | undefined;
export declare function excerptShape(value: unknown): value is InitialExcerpt;
export declare function splitsPair(text: string, i: number): boolean;
export declare function excerptText(initial: ReturnType<typeof initialInput>, excerpt: InitialExcerpt): string | undefined;
//# sourceMappingURL=initial-input.d.ts.map