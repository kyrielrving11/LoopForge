/** The read-only history loader.
 *
 * One store read and one decode pass produce the committed-round views, the
 * current branch, its directives, the pending directive and the explicit
 * legacy report. This module owns no state and performs no derivation of its
 * own: it composes the existing read models (`decodeCommittedRecord`,
 * `resolveBranchViews`, `legacyTransactionRounds`) so every consumer sees the
 * same window instead of re-scanning the Vault with its own query pair.
 */
import { type BranchView, type CommittedRoundView, type LegacyRound } from "./committed-round.js";
import { type LoopStore, type VaultEntry } from "./loop-store.js";
import type { BoundaryResolver } from "./workspace-boundary.js";
import type { EnforcementRejectedEvent, GovernanceEvent, OperatorAcceptance, StopReason } from "./protocol.js";
import { type GovernanceProjection } from "./governance-events.js";
/** Stable canonical text for the immutable operator surface. The field order
 *  is fixed by the protocol shape, so every copy serializes identically. */
export declare function operatorAcceptanceKey(value: OperatorAcceptance): string;
export interface CommittedHistory {
    loopId: string;
    /** The flat entry view this history was built from (session, feedback,
     *  rollback directives, gate records). Read-only. */
    entries: VaultEntry[];
    /** Decoded evaluation + rollback records. */
    views: CommittedRoundView[];
    branch: BranchView;
    /** Current-branch evaluation rounds, ascending. */
    rounds: CommittedRoundView[];
    /** Committed rollback directives on the current branch chain. */
    directives: CommittedRoundView[];
    /** The last directive whose child branch has no evaluation commit yet. */
    pendingDirective: CommittedRoundView | null;
    /** Rounds whose persisted envelope is an unsupported schema. They are NOT
     *  history; the explicit list makes the loss visible. */
    legacyRounds: LegacyRound[];
    /** Committed loop-level decisions, ordered by eventSequence. Not rounds. */
    governanceEvents: GovernanceEvent[];
    /** Governance documents this runtime cannot read. Reported, never ignored. */
    governanceUnavailable: Array<{
        eventId: string;
        schemaVersion: number;
    }>;
    /** The ONE derived terminal cause and rejection streak. */
    governance: GovernanceProjection;
}
export declare function emptyCommittedHistory(loopId?: string): CommittedHistory;
/** Build the read model from an already-loaded flat entry view.
 *
 *  The resolver is attached to every decoded view but NEVER used eagerly: a
 *  consumer that does not ask for a boundary map causes zero object reads.
 *  A direct caller never memoizes; only `loadCommittedHistory` supplies the
 *  per-(store, loopId) decode memory. */
export declare function buildCommittedHistory(entries: ReadonlyArray<VaultEntry>, resolver?: BoundaryResolver): CommittedHistory;
/** The rejection decision for a held attempt, including any later attempt on
 *  the same round (a stale session document must not resubmit it). */
export declare function governanceRejectionAtOrAfterAttempt(history: CommittedHistory, branchId: string, round: number, attempt: number): EnforcementRejectedEvent | null;
/** The ONE terminal cause: a committed governance terminal event, otherwise
 *  the last committed stop round on the active branch. */
export type TerminalCause = {
    source: "governance";
    event: GovernanceEvent;
    reason: StopReason;
} | {
    source: "committed_round";
    view: CommittedRoundView;
    reason: StopReason;
} | null;
export declare function resolveTerminalCause(history: CommittedHistory): TerminalCause;
/** The one Vault read used by the runtime's read paths.
 *
 *  `verify: true` bypasses the process segment cache and fully validates every
 *  referenced segment: the callers are crash recovery, lease takeover, a full
 *  audit and the destructive-recovery preflight. An ordinary next/dream/status
 *  read trusts the fingerprinted cache. */
export declare function loadCommittedHistory(store: LoopStore, loopId: string, opts?: {
    verify?: boolean;
}): CommittedHistory;
/** The compile window: current-branch evaluation rounds below `currentRound`.
 *  This is the same rule as `derivationRounds(entries, currentRound)`, but it
 *  reads the branch already resolved by the loader instead of decoding the
 *  entries again. */
export declare function historyWindow(history: CommittedHistory, currentRound?: number): CommittedRoundView[];
//# sourceMappingURL=history.d.ts.map