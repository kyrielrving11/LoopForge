import { type LoopStore } from "./loop-store.js";
import { type MemoryQuery } from "./memory-query.js";
import type { DeliveryPlan, HostControl, HistoryFilter } from "./protocol.js";
export type SourceView = "current" | "inputs" | "memory" | "history" | "delivery";
export interface SourceQuery extends MemoryQuery {
    deliveryRef?: string;
    select?: "active" | "read" | "initial" | "directory" | "focus" | "handoff";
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
}): Record<string, unknown>;
//# sourceMappingURL=source-views.d.ts.map