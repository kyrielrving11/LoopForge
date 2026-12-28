import type { CommittedHistory } from "./history.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { MemoryVersion } from "./protocol.js";
export interface MemoryQuery {
    memoryId?: string;
    memoryIds?: string[];
    literal?: string;
    includeMatches?: boolean;
    idPrefix?: string;
    versionRef?: string;
    textRef?: string;
    section?: "directory" | "all" | "revisions" | "links" | "changes" | "matches" | "revisit";
    watchId?: string;
    sourceRef?: string;
    objectRef?: string;
    on?: "revision" | "addition";
}
export declare const memorySelectors: string[];
/** Validate before replay. Diagnostics describe valid selectors without
 * echoing arbitrary input or implying that a requested ID exists. */
export declare function memoryQueryIssue(q: MemoryQuery): string | undefined;
/** Reference selection and review marks can age independently. */
export declare function inheritedLinks(v: MemoryVersion): {
    inheritedSources: string[];
} | {
    inheritedSources?: undefined;
};
/** Build every result from one fold. Citations are one-hop references,
 * including citations of other author statements. No recursive expansion. */
export declare function queryMemory(history: CommittedHistory, held: RoundTransactionSnapshot | null, q: MemoryQuery, observation: (ref: string) => object | undefined): unknown[];
//# sourceMappingURL=memory-query.d.ts.map