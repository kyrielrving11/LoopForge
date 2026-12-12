/** Stable runtime errors that cross the MCP/tool boundary.
 *
 * These are state/compile conditions, not protocol payload defects. A tool
 * maps their `code` onto the uniform error envelope without re-deriving the
 * meaning from prose.
 */
/** v4.1.7: Physical history storage is unreadable or inconsistent. There is
 *  no severity ladder and no automatic repair: every kind is a hard stop for
 *  the affected loop, and the loop is reported rather than silently skipped
 *  when a bulk scan can continue. */
export type StorageCorruptionKind = "invalid_json" | "invalid_format" | "segment_missing" | "segment_hash_mismatch" | "read_unstable";
export declare class StorageCorruptionError extends Error {
    readonly code: "storage_corruption";
    readonly kind: StorageCorruptionKind;
    readonly loopId: string | null;
    constructor(kind: StorageCorruptionKind, message: string, loopId?: string | null);
}
/** v4.1.7: The loop directory belongs to an older store schema (v1). It is
 *  reported, never migrated, read or overwritten. */
export declare class LegacyStoreError extends Error {
    readonly loopId: string | null;
    readonly storeVersion: number | null;
    readonly code: "legacy_store";
    constructor(loopId: string | null, storeVersion: number | null, detail: string);
}
/** The compiler did not produce a prompt. The message carries the compiler's
 *  own error when it supplied one. Never a session state. */
export declare class CompileFailureError extends Error {
    readonly code: "compile_failed";
    constructor(message: string);
}
/** A new loop could not be started. No session or handle exists. */
export declare class StartFailureError extends Error {
    readonly code: "start_failed";
    constructor(message: string);
}
/** A loopId already names a persisted session or committed round. Starting a
 *  new round 1 would overwrite durable history. */
export declare class LoopExistsError extends Error {
    readonly loopId: string;
    readonly reason: "session" | "rounds" | "active" | "stopped" | "governance";
    readonly code: "loop_exists";
    constructor(loopId: string, reason: "session" | "rounds" | "active" | "stopped" | "governance");
}
/** A stored loop contains rounds this runtime cannot decode. Recompiling
 *  would overwrite them, so resume refuses and leaves the data read-only. */
export declare class LegacyHistoryError extends Error {
    readonly loopId: string;
    readonly rounds: number[];
    readonly code: "legacy_history";
    constructor(loopId: string, rounds: number[]);
}
/** A governance decision could not be written, or the attempt/loop already
 *  has a different durable decision. The tool boundary maps `code` without
 *  reinterpreting prose. */
export declare class GovernanceWriteError extends Error {
    readonly code: "governance_write_failed" | "governance_attempt_already_decided" | "loop_already_terminal";
    constructor(code: GovernanceWriteError["code"], message: string);
}
/** Different transactions carry different copies of the immutable operator
 *  acceptance. The history is inconsistent; never choose a copy silently. */
export declare class OperatorAcceptanceConflictError extends Error {
    readonly loopId: string;
    readonly code: "operator_acceptance_conflict";
    constructor(loopId: string);
}
/** A raw evaluation violates the submission contract (missing/invalid
 *  `memory_patch`, missing/illegal `next_context`, ...). The MCP boundary
 *  turns the same issues into a retryable `evaluation_invalid` envelope;
 *  direct library callers get this error instead of a silently defaulted
 *  evaluation. */
export declare class EvaluationContractError extends Error {
    readonly issues: ReadonlyArray<{
        path: string;
        code: string;
        detail: string;
    }>;
    readonly code: "evaluation_contract_invalid";
    constructor(issues: ReadonlyArray<{
        path: string;
        code: string;
        detail: string;
    }>);
}
//# sourceMappingURL=errors.d.ts.map