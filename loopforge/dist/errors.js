/** Stable runtime errors that cross the MCP/tool boundary.
 *
 * These are state/compile conditions, not protocol payload defects. A tool
 * maps their `code` onto the uniform error envelope without re-deriving the
 * meaning from prose.
 */
export class StorageCorruptionError extends Error {
    code = "storage_corruption";
    kind;
    loopId;
    constructor(kind, message, loopId = null) {
        super(message);
        this.name = "StorageCorruptionError";
        this.kind = kind;
        this.loopId = loopId;
    }
}
/** v4.1.7: The loop directory belongs to an older store schema (v1). It is
 *  reported, never migrated, read or overwritten. */
export class LegacyStoreError extends Error {
    loopId;
    storeVersion;
    code = "legacy_store";
    constructor(loopId, storeVersion, detail) {
        super(`Loop ${loopId ? `"${loopId}" ` : "directory "}uses Loop Store schema ` +
            `${storeVersion ?? "unknown"}, which this runtime does not read or migrate. ` +
            `${detail} Start a new loop with a different loopId.`);
        this.loopId = loopId;
        this.storeVersion = storeVersion;
        this.name = "LegacyStoreError";
    }
}
/** The compiler did not produce a prompt. The message carries the compiler's
 *  own error when it supplied one. Never a session state. */
export class CompileFailureError extends Error {
    code = "compile_failed";
    constructor(message) {
        super(message);
        this.name = "CompileFailureError";
    }
}
/** A new loop could not be started. No session or handle exists. */
export class StartFailureError extends Error {
    code = "start_failed";
    constructor(message) {
        super(message);
        this.name = "StartFailureError";
    }
}
/** A loopId already names a persisted session or committed round. Starting a
 *  new round 1 would overwrite durable history. */
export class LoopExistsError extends Error {
    loopId;
    reason;
    code = "loop_exists";
    constructor(loopId, reason) {
        super(reason === "active"
            ? `A loop "${loopId}" is already running in this process. Resume or stop it instead of starting a duplicate.`
            : reason === "stopped"
                ? `Loop "${loopId}" is stopped. Stopped loops are terminal — start a new loop with a different loopId.`
                : reason === "governance"
                    ? `Loop "${loopId}" has governance history this runtime cannot read. ` +
                        "Repair it, or start a new loop with a different loopId."
                    : `Loop "${loopId}" already has persisted ${reason === "session" ? "session state" : "rounds"}. ` +
                        "Resume it, or start a new loop with a different loopId.");
        this.loopId = loopId;
        this.reason = reason;
        this.name = "LoopExistsError";
    }
}
/** A stored loop contains rounds this runtime cannot decode. Recompiling
 *  would overwrite them, so resume refuses and leaves the data read-only. */
export class LegacyHistoryError extends Error {
    loopId;
    rounds;
    code = "legacy_history";
    constructor(loopId, rounds) {
        super(`Loop "${loopId}" contains ${rounds.length} round(s) written by an unsupported schema ` +
            `(${rounds.slice(0, 8).join(", ")}${rounds.length > 8 ? ", …" : ""}). ` +
            "This runtime does not migrate history; start a new loop instead.");
        this.loopId = loopId;
        this.rounds = rounds;
        this.name = "LegacyHistoryError";
    }
}
/** A governance decision could not be written, or the attempt/loop already
 *  has a different durable decision. The tool boundary maps `code` without
 *  reinterpreting prose. */
export class GovernanceWriteError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "GovernanceWriteError";
        this.code = code;
    }
}
/** Different transactions carry different copies of the immutable operator
 *  acceptance. The history is inconsistent; never choose a copy silently. */
export class OperatorAcceptanceConflictError extends Error {
    loopId;
    code = "operator_acceptance_conflict";
    constructor(loopId) {
        super(`Loop "${loopId}" contains conflicting operator acceptance copies. ` +
            "The operator surface is immutable; the history must be repaired before work continues.");
        this.loopId = loopId;
        this.name = "OperatorAcceptanceConflictError";
    }
}
/** A raw evaluation violates the submission contract (missing/invalid
 *  `memory_patch`, missing/illegal `next_context`, ...). The MCP boundary
 *  turns the same issues into a retryable `evaluation_invalid` envelope;
 *  direct library callers get this error instead of a silently defaulted
 *  evaluation. */
export class EvaluationContractError extends Error {
    issues;
    code = "evaluation_contract_invalid";
    constructor(issues) {
        super("Evaluation contract violation: " +
            issues.map((issue) => `${issue.path} ${issue.code}: ${issue.detail}`)
                .join("; "));
        this.issues = issues;
        this.name = "EvaluationContractError";
    }
}
//# sourceMappingURL=errors.js.map