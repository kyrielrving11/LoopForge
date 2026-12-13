import type { CommittedRoundView } from "./committed-round.js";
import type { CommittedHistory } from "./history.js";
import type { HistoryFilter } from "./protocol.js";
/** Shared by the MCP schema, CLI and runtime validator. */
export declare const HISTORY_FIELDS: {
    transactionId: string;
    checkpointId: string;
    memoryId: string;
    criterionId: string;
    commandId: string;
    filePath: string;
};
export declare const HISTORY_FILTER_SCHEMA: {
    type: "object";
    minProperties: number;
    additionalProperties: boolean;
    properties: {
        [k: string]: {
            type: string;
            pattern: string;
            description: string;
        };
    };
};
export declare class HistoryFilterError extends Error {
}
export declare function parseHistoryFilter(value: unknown): HistoryFilter | undefined;
/** Filter before paging or display clipping. Never inspect abandoned branches,
 *  expand a memory view, re-run a command or consult the current workspace. */
export declare function selectHistory(history: CommittedHistory, filter?: HistoryFilter, round?: number): {
    rounds: CommittedRoundView[];
    directives: CommittedRoundView[];
    query: {
        gitCoverage?: {
            unknown: number;
            notApplicable: number;
        } | undefined;
        filter: HistoryFilter;
        matchedEvaluations: number;
        matchedDirectives: number;
    } | undefined;
};
export type HistoryQuerySummary = NonNullable<ReturnType<typeof selectHistory>["query"]>;
/** Redos reuse round numbers. Only the selected artifacts identify which
 *  assistance requests actually reached these transactions. */
export declare function selectedRequestIds(views: readonly CommittedRoundView[]): Set<string>;
//# sourceMappingURL=history-query.d.ts.map