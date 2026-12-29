import { type LoopStore } from "./loop-store.js";
import { type MemoryQuery } from "./memory-query.js";
import { type ComparisonQuery } from "./compare-sources.js";
import type { DeliveryPlan, HostControl, HistoryFilter } from "./protocol.js";
export type SourceView = "current" | "inputs" | "memory" | "history" | "delivery";
export declare const INPUT_SELECTORS: readonly ["active", "read", "initial", "directory"];
export declare const CURRENT_SELECTORS: readonly ["focus", "handoff", "draft", "task", "restore"];
export interface SourceQuery extends MemoryQuery, ComparisonQuery {
    deliveryRef?: string;
    select?: typeof INPUT_SELECTORS[number] | typeof CURRENT_SELECTORS[number] | "compare";
    excerpt?: import("./protocol.js").InitialExcerpt;
    refs?: string[];
    partId?: string;
    snapshotRef?: string;
    round?: number;
    filter?: HistoryFilter;
    pageSize?: number;
    cursor?: string;
}
export declare function readSourceView(store: LoopStore, loopId: string, view: SourceView, query?: SourceQuery, maxToolResultBytes?: number, live?: {
    plan: DeliveryPlan;
    owner: HostControl;
    sessionId: string;
}, audience?: "standalone" | "hosted"): Record<string, unknown>;
//# sourceMappingURL=source-views.d.ts.map