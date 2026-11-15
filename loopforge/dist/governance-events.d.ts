/** v4.0.9: committed loop-level governance events.
 *
 *  One factual source, one decision per attempt. The event id is derived from
 *  the decision unit (loop/branch/round/attempt for enforcement decisions,
 *  loop for cancellation); the payload hash covers only the decision content.
 *  Nothing here reads the workspace, a session document or a gate result.
 */
import { GOVERNANCE_EVENT_SCHEMA_VERSION, type CancelledEvent, type EnforcementRejectedEvent, type EnforcementTerminatedEvent, type GovernanceEvent, type RejectionGovernanceView, type StopReason, type TerminalGovernanceView } from "./protocol.js";
import type { VaultEntry } from "./loop-store.js";
export interface LoopGovernanceDocument {
    schemaVersion: typeof GOVERNANCE_EVENT_SCHEMA_VERSION;
    loopId: string;
    event: GovernanceEvent;
}
export type GovernanceDecodeResult = {
    status: "ok";
    event: GovernanceEvent;
} | {
    status: "unavailable";
    eventId: string;
    schemaVersion: number;
} | {
    status: "invalid";
    detail: string;
};
export type GovernanceAppendResult = {
    status: "appended";
    event: GovernanceEvent;
} | {
    status: "existing";
    event: GovernanceEvent;
} | {
    status: "conflict";
    existing: GovernanceEvent | null;
};
export interface GovernanceProjection {
    valid: boolean;
    invalidReason: string | null;
    terminal: TerminalGovernanceView | null;
    rejection: RejectionGovernanceView;
}
/** Stable JSON: object keys sorted, arrays kept in order. The event id and
 *  payload hash share this ONE serialization. */
export declare function canonicalGovernanceJson(value: unknown): string;
export declare function deriveGovernanceEventId(input: {
    kind: GovernanceEvent["kind"];
    loopId: string;
    branchId?: string;
    round?: number;
    attempt?: number;
}): string;
/** The decision payload only. Context fields (session id, transaction id,
 *  round/attempt for cancellation) never change the hash. */
export declare function governancePayloadHash(event: GovernanceEvent): string;
export declare function buildEnforcementRejectedEvent(input: {
    loopId: string;
    branchId: string;
    round: number;
    attempt: number;
    transactionId: string | null;
    checkId: string;
    reason: string;
    notice: string;
    findingIds: string[];
    createdAt?: string;
}): EnforcementRejectedEvent;
export declare function buildEnforcementTerminatedEvent(input: {
    loopId: string;
    branchId: string;
    round: number;
    attempt: number;
    transactionId: string | null;
    checkId: string | null;
    stopReason: StopReason;
    reason: string;
    findingIds: string[];
    createdAt?: string;
}): EnforcementTerminatedEvent;
export declare function buildCancelledEvent(input: {
    loopId: string;
    branchId: string;
    round: number;
    attempt: number;
    transactionId: string | null;
    sessionId: string;
    createdAt?: string;
}): CancelledEvent;
export declare function isStopReason(value: unknown): value is StopReason;
/** Decode one flat governance entry. Unsupported schemas are reported, not
 *  guessed; malformed current-schema documents are invalid. */
export declare function decodeGovernanceEntry(entry: VaultEntry): GovernanceDecodeResult | null;
/** Derive terminal cause and rejection streak from the decoded event log. */
export declare function deriveGovernanceProjection(events: ReadonlyArray<GovernanceEvent>, input: {
    activeBranchId: string;
    knownBranchIds: ReadonlySet<string>;
    lastCommitted: {
        round: number;
        attempt: number;
    } | null;
    committedStopReason: StopReason | null;
    hasUnavailable: boolean;
}): GovernanceProjection;
//# sourceMappingURL=governance-events.d.ts.map