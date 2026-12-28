import type { CommittedHistory } from "./history.js";
import type { HistoryFilter } from "./protocol.js";
import type { LoopStore } from "./loop-store.js";
import { type ReplayWindowOptions } from "./replay.js";
export type HistoryPageQuery = {
    pageSize?: number;
    cursor?: string;
} & ({
    view: "history";
    sessionId?: string;
    options: ReplayWindowOptions;
} | {
    view: "explain";
    filter?: HistoryFilter;
    round?: number;
});
export declare function historyPage(store: LoopStore, history: CommittedHistory, loopId: string, request: HistoryPageQuery, maxBytes?: number): Record<string, unknown>;
//# sourceMappingURL=history-page.d.ts.map