/** ReplayBackend — time-travel queries over committed rounds.
 *
 * Depends on LoopStore interface — no direct filesystem access.
 * Every query loads the same committed history once and reads the branch's
 * `CommittedRoundView`s; there is no second decode pass and no synthesized
 * lineage-shaped entry.
 */
import type { LoopStore } from "./loop-store.js";
import type { CommittedRoundView, LegacyRound } from "./committed-round.js";
import type { HistoryFilter } from "./protocol.js";
import { type HistoryQuerySummary } from "./history-query.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";
export declare function replayDirectives(views: readonly CommittedRoundView[]): Record<string, unknown>[];
/** Invalid explicit replay window. The MCP boundary maps this to
 *  `invalid_argument`. */
export declare class ReplayWindowError extends Error {
    readonly code = "invalid_argument";
    constructor(message: string);
}
export interface ReplayWindowOptions {
    /** Position index only, excluding report, instruction and evidence bodies. */
    compact?: boolean;
    filter?: HistoryFilter;
    start?: number;
    end?: number;
}
export interface ReplayWindow {
    /** First round POSITION returned (legacy rows included); 0 when empty. */
    start: number;
    /** Last round POSITION returned (legacy rows included); 0 when empty. */
    end: number;
    /** Distinct round positions before paging. An unfiltered timeline counts
     *  evaluations and legacy envelopes. A query counts matching evaluations
     *  and directives, with unsupported envelopes reported separately. */
    totalRounds: number;
    /** Round positions exist before this window. */
    hasBefore: boolean;
    /** Round positions exist after this window. */
    hasAfter: boolean;
}
export interface ReplayPage {
    query?: HistoryQuerySummary;
    legacyRounds: LegacyRound[];
    rollbacks: Record<string, unknown>[];
    timeline: Record<string, unknown>[];
    window: ReplayWindow;
    /** v4.0.9: loop-level decisions that have no round row. */
    governance: {
        valid: boolean;
        invalidReason: string | null;
        terminal: import("./protocol.js").TerminalGovernanceView | null;
        unavailable: Array<{
            eventId: string;
            schemaVersion: number;
        }>;
    };
    /** v4.1.5: operator-assistance exchanges, separate from the round timeline. */
    operatorAssistance: ReturnType<typeof deriveOperatorAssistanceAudit>;
}
export declare class ReplayBackend {
    private readonly store;
    constructor(store: LoopStore);
    getRound(loopId: string, roundNum: number): CommittedRoundView | null;
    replay(loopId: string, opts?: ReplayWindowOptions): CommittedRoundView[];
    /** v4.0.2: the paged timeline. The returned `window` tells the Agent
     *  whether more committed rounds exist before/after this page. */
    page(loopId: string, opts?: ReplayWindowOptions,
    /** v4.1.0: the request's ONE history snapshot, when the caller has one. */
    loaded?: import("./history.js").CommittedHistory): ReplayPage;
    /** v3.9.1: explicit legacy-envelope report for the tool envelope. */
    legacyRounds(loopId: string, loaded?: import("./history.js").CommittedHistory): LegacyRound[];
}
//# sourceMappingURL=replay.d.ts.map