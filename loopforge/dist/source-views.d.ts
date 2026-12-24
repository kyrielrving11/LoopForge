import { type LoopStore } from "./loop-store.js";
import { type MemoryQuery } from "./memory-query.js";
import type { HistoryFilter } from "./protocol.js";
export type SourceView = "current" | "inputs" | "memory" | "history";
export interface SourceQuery extends MemoryQuery {
    select?: "active" | "read";
    refs?: string[];
    round?: number;
    filter?: HistoryFilter;
    pageSize?: number;
    cursor?: string;
}
export declare function readSourceView(store: LoopStore, loopId: string, view: SourceView, query?: SourceQuery): Record<string, unknown>;
//# sourceMappingURL=source-views.d.ts.map