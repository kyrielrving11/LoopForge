import { type LoopStore } from "./loop-store.js";
import { type MemoryQuery } from "./memory-query.js";
import { type ComparisonQuery } from "./compare-sources.js";
import type { DeliveryPlan, HostControl, HistoryFilter } from "./protocol.js";
export type SourceView = "current" | "inputs" | "memory" | "history" | "delivery";
/** Each status selector has one owner. The MCP catalog and dispatch share it. */
export declare const STATUS_SELECTORS: {
    readonly current: readonly ["focus", "handoff", "draft", "task", "restore"];
    readonly inputs: readonly ["active", "read", "initial", "directory"];
    readonly history: readonly ["timeline", "compare"];
};
export declare function selectorView(select: unknown): string | undefined;
export interface SourceQuery extends MemoryQuery, ComparisonQuery {
    deliveryRef?: string;
    select?: typeof STATUS_SELECTORS.inputs[number] | typeof STATUS_SELECTORS.current[number] | "compare";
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