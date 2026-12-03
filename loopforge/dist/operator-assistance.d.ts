/** v4.1.5 — Operator Assistance facts.
 *
 *  An Agent-requested, operator-provided answer for ONE held round. The Vault
 *  entry is the ONLY authority. The canonical state, the derived state file,
 *  the prompt, the status view and audit/replay/explain are projections of
 *  these records:
 *
 *    Vault request/response record
 *      -> OperatorAssistanceFact[] in CanonicalLoopState
 *      -> state file renders the full bodies and provenance
 *      -> prompt renders a state-hash-bound section reference, or inlines the
 *         bodies when the state file is disabled.
 *
 *  The record is not a round, a governance event, machine evidence, an Agent
 *  report, Operator Acceptance or Loop Memory. It never advances the round
 *  cursor and never enters the branch walker, progress, EvidencePosture or
 *  the evidence posture.
 *
 *  This module is pure: no I/O, no policy, no clock, no randomness. Entry
 *  ids are supplied by the caller's store path; the record timestamps are the
 *  facts it renders.
 */
import type { VaultEntry } from "./loop-store.js";
export declare const OPERATOR_ASSISTANCE_SCHEMA_VERSION: 1;
export declare const OPERATOR_ASSISTANCE_LIMITS: {
    readonly questionMax: 1000;
    readonly blockerMax: 1000;
    readonly contextMax: 2000;
    readonly attemptedMax: 20;
    readonly attemptedItemMax: 300;
    readonly responseMax: 8000;
    readonly maxExchangesPerRound: 8;
};
export declare const OPERATOR_ASSISTANCE_TASK_TYPES: {
    readonly request: "operator_assistance_request";
    readonly response: "operator_assistance_response";
};
export type OperatorAssistanceKind = keyof typeof OPERATOR_ASSISTANCE_TASK_TYPES;
export interface OperatorAssistanceRequestRecord {
    schemaVersion: typeof OPERATOR_ASSISTANCE_SCHEMA_VERSION;
    requestId: string;
    loopId: string;
    round: number;
    attempt: number;
    branchId: string;
    transactionId: string;
    sessionId: string;
    question: string;
    blocker: string;
    context: string | null;
    attempted: string[];
    requestedAt: string;
}
export interface OperatorAssistanceResponseRecord {
    schemaVersion: typeof OPERATOR_ASSISTANCE_SCHEMA_VERSION;
    requestId: string;
    loopId: string;
    round: number;
    attempt: number;
    branchId: string;
    transactionId: string;
    sessionId: string;
    response: string;
    respondedAt: string;
}
/** The one projection the compiler, state file and prompt render. It is NOT
 *  persisted: the Vault records above remain the authority. */
export interface OperatorAssistanceFact {
    requestId: string;
    round: number;
    requestedAttempt: number;
    requestedAt: string;
    question: string;
    blocker: string;
    context: string | null;
    attempted: string[];
    response: string;
    respondedAt: string;
}
/** The read-only view a paused session / status response returns. The full
 *  bodies stay in the Vault record and the derived state file. */
export interface PendingOperatorRequestView {
    requestId: string;
    round: number;
    attempt: number;
    question: string | null;
    blocker: string | null;
    status: "awaiting_operator" | "answered_prompt_pending" | "unavailable";
    /** Present for an unavailable record: why it cannot be read. */
    detail?: string;
}
/** A held prompt reference that cannot be projected into a complete exchange.
 *  This is a read-only diagnostic; it is never a round fact or Agent claim. */
export interface OperatorAssistanceDiagnostic {
    requestId: string;
    status: "unavailable";
    detail: string;
}
export type OperatorAssistanceDecode = {
    status: "request";
    record: OperatorAssistanceRequestRecord;
} | {
    status: "response";
    record: OperatorAssistanceResponseRecord;
} | {
    status: "unavailable";
    taskId: string;
    schemaVersion: number;
} | {
    status: "invalid";
    taskId: string;
    detail: string;
};
export type OperatorAssistanceRecordErrorCode = "assistance_unavailable" | "assistance_invalid" | "assistance_limit";
/** A structural defect in the assistance facts referenced by a compile or an
 *  operation. Callers map it to the stable tool error code and fail closed. */
export declare class OperatorAssistanceError extends Error {
    readonly code: OperatorAssistanceRecordErrorCode;
    readonly requestId: string | null;
    constructor(code: OperatorAssistanceRecordErrorCode, message: string, requestId?: string | null);
}
export declare function deriveOperatorAssistanceRequestId(input: {
    loopId: string;
    branchId: string;
    round: number;
    attempt: number;
    transactionId: string;
}): string;
export declare function operatorAssistanceTaskId(input: {
    loopId: string;
    round: number;
    requestId: string;
    kind: OperatorAssistanceKind;
}): string;
export declare function isOperatorAssistanceTaskType(value: unknown): value is string;
export declare function isOperatorAssistanceRequestId(value: unknown): value is string;
export interface BuildOperatorAssistanceRequestInput {
    loopId: string;
    round: number;
    attempt: number;
    branchId: string;
    transactionId: string;
    sessionId: string;
    question: string;
    blocker: string;
    context?: string;
    attempted?: string[];
    requestedAt?: string;
}
export declare function buildOperatorAssistanceRequestEntry(input: BuildOperatorAssistanceRequestInput): VaultEntry;
export interface BuildOperatorAssistanceResponseInput {
    request: OperatorAssistanceRequestRecord;
    sessionId: string;
    response: string;
    respondedAt?: string;
}
export declare function buildOperatorAssistanceResponseEntry(input: BuildOperatorAssistanceResponseInput): VaultEntry;
/** Decode one flat Vault entry. `null` means the entry is not an Operator
 *  Assistance record. Unknown schema versions are reported as unavailable;
 *  malformed current records are invalid. Never coerced to empty. */
export declare function decodeOperatorAssistanceEntry(entry: VaultEntry): OperatorAssistanceDecode | null;
export interface OperatorAssistanceIndex {
    /** Request records in entry order. */
    requests: OperatorAssistanceRequestRecord[];
    requestsById: Map<string, OperatorAssistanceRequestRecord>;
    responsesById: Map<string, OperatorAssistanceResponseRecord>;
    invalid: Array<{
        taskId: string;
        detail: string;
    }>;
    unavailable: Array<{
        taskId: string;
        schemaVersion: number;
    }>;
    /** Request ids that appear more than once (ambiguous identity). */
    ambiguousRequestIds: Set<string>;
    /** Response ids whose request is missing or does not match. */
    orphanResponseIds: Set<string>;
}
export declare function loadOperatorAssistance(entries: ReadonlyArray<VaultEntry>): OperatorAssistanceIndex;
/** Resolve the exchanges a prompt carries. A prompt only carries ANSWERED
 *  exchanges; a missing request or response, an ambiguous id, or an id from a
 *  different round fails closed. The order is exactly the referenced order. */
export declare function resolveOperatorAssistance(entries: ReadonlyArray<VaultEntry>, requestIds: ReadonlyArray<string>, pendingRequestId: string | undefined, expected: {
    loopId: string;
    round: number;
}): OperatorAssistanceFact[];
/** The open request for a held prompt (no response yet). Used by the
 *  running-session crash guard and by resume repair. */
export declare function findOpenOperatorRequest(entries: ReadonlyArray<VaultEntry>, expected: {
    loopId: string;
    round: number;
    attempt: number;
    branchId: string;
    transactionId: string;
}): OperatorAssistanceRequestRecord | null;
/** The pending request named by the session document. */
export declare function findOperatorRequestById(entries: ReadonlyArray<VaultEntry>, loopId: string, requestId: string): {
    request: OperatorAssistanceRequestRecord | null;
    response: OperatorAssistanceResponseRecord | null;
    detail: string | null;
};
/** The derived state-file section. Full bodies and provenance live here; the
 *  Vault record remains the authority. The heading is fixed so the prompt's
 *  `#operator-assistance` pointer is stable. */
export declare function renderOperatorAssistanceState(facts: ReadonlyArray<OperatorAssistanceFact>, stateHash: string): string;
export interface RenderOperatorAssistancePromptOptions {
    stateFilePath: string;
    stateHash: string;
    /** When false, the full bodies are inlined (state file disabled). */
    includeBodies: boolean;
}
/** The one prompt section. With a state file it is a state-hash-bound
 *  pointer; without one it inlines the bodies so no pointer can dangle. */
export declare function renderOperatorAssistancePrompt(facts: ReadonlyArray<OperatorAssistanceFact>, options: RenderOperatorAssistancePromptOptions): string;
export interface OperatorAssistanceAuditExchange {
    requestId: string;
    round: number;
    attempt: number;
    requestedAt: string;
    question: string;
    blocker: string;
    context: string | null;
    attempted: string[];
    response: string | null;
    respondedAt: string | null;
    state: "open" | "answered" | "abandoned";
    /** The committed round whose prompt carried this exchange, if any. */
    usedByRound: number | null;
}
export interface OperatorAssistanceAuditReport {
    exchanges: OperatorAssistanceAuditExchange[];
    invalid: Array<{
        taskId: string;
        detail: string;
    }>;
    unavailable: Array<{
        taskId: string;
        schemaVersion: number;
    }>;
}
/** Read-only audit/replay projection: every request, its answer (if any), and
 *  the committed round that used it. An open request on a terminal loop is
 *  reported as abandoned; no abandoned record is written. */
export declare function deriveOperatorAssistanceAudit(entries: ReadonlyArray<VaultEntry>, rounds: ReadonlyArray<{
    round: number;
    promptArtifact?: {
        operatorAssistanceRequestIds?: string[];
    } | null;
}>, loopTerminal: boolean): OperatorAssistanceAuditReport;
//# sourceMappingURL=operator-assistance.d.ts.map