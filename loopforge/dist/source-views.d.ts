import { type LoopStore } from "./loop-store.js";
export type SourceView = "current" | "inputs" | "memory" | "history";
export interface SourceQuery {
    select?: "active" | "read";
    refs?: string[];
    memoryId?: string;
    round?: number;
}
export declare function readSourceView(store: LoopStore, loopId: string, view: SourceView, query?: SourceQuery): Record<string, unknown>;
//# sourceMappingURL=source-views.d.ts.map