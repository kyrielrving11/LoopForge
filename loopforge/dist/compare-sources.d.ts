import type { ComparisonBasis, OperatorAcceptance } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedHistory } from "./history.js";
export interface ComparisonQuery {
    basis?: ComparisonBasis;
    previous?: string;
    current?: string;
}
export declare function validComparison(q: ComparisonQuery): boolean;
export declare function compareSources(history: CommittedHistory, held: RoundTransactionSnapshot | null, acceptance: OperatorAcceptance | null | undefined, q: ComparisonQuery, sealed?: RoundTransactionSnapshot | null): {
    rows: unknown[];
    gaps: {
        reason: string;
    }[];
};
//# sourceMappingURL=compare-sources.d.ts.map