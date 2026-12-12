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
export type StorageCorruptionKind =
  | "invalid_json"
  | "invalid_format"
  | "segment_missing"
  | "segment_hash_mismatch"
  | "read_unstable";

export class StorageCorruptionError extends Error {
  readonly code = "storage_corruption" as const;
  readonly kind: StorageCorruptionKind;
  readonly loopId: string | null;

  constructor(kind: StorageCorruptionKind, message: string, loopId: string | null = null) {
    super(message);
    this.name = "StorageCorruptionError";
    this.kind = kind;
    this.loopId = loopId;
  }
}

/** v4.1.7: The loop directory belongs to an older store schema (v1). It is
 *  reported, never migrated, read or overwritten. */
export class LegacyStoreError extends Error {
  readonly code = "legacy_store" as const;
  constructor(
    readonly loopId: string | null,
    readonly storeVersion: number | null,
    detail: string,
  ) {
    super(
      `Loop ${loopId ? `"${loopId}" ` : "directory "}uses Loop Store schema ` +
      `${storeVersion ?? "unknown"}, which this runtime does not read or migrate. ` +
      `${detail} Start a new loop with a different loopId.`,
    );
    this.name = "LegacyStoreError";
  }
}

/** The compiler did not produce a prompt. The message carries the compiler's
 *  own error when it supplied one. Never a session state. */
export class CompileFailureError extends Error {
  readonly code = "compile_failed" as const;
  constructor(message: string) {
    super(message);
    this.name = "CompileFailureError";
  }
}

/** A new loop could not be started. No session or handle exists. */
export class StartFailureError extends Error {
  readonly code = "start_failed" as const;
  constructor(message: string) {
    super(message);
    this.name = "StartFailureError";
  }
}

/** A loopId already names a persisted session or committed round. Starting a
 *  new round 1 would overwrite durable history. */
export class LoopExistsError extends Error {
  readonly code = "loop_exists" as const;
  constructor(
    readonly loopId: string,
    readonly reason: "session" | "rounds" | "active" | "stopped" | "governance",
  ) {
    super(
      reason === "active"
        ? `A loop "${loopId}" is already running in this process. Resume or stop it instead of starting a duplicate.`
        : reason === "stopped"
          ? `Loop "${loopId}" is stopped. Stopped loops are terminal — start a new loop with a different loopId.`
          : reason === "governance"
            ? `Loop "${loopId}" has governance history this runtime cannot read. ` +
              "Repair it, or start a new loop with a different loopId."
            : `Loop "${loopId}" already has persisted ${reason === "session" ? "session state" : "rounds"}. ` +
              "Resume it, or start a new loop with a different loopId.",
    );
    this.name = "LoopExistsError";
  }
}

/** A stored loop contains rounds this runtime cannot decode. Recompiling
 *  would overwrite them, so resume refuses and leaves the data read-only. */
export class LegacyHistoryError extends Error {
  readonly code = "legacy_history" as const;
  constructor(readonly loopId: string, readonly rounds: number[]) {
    super(
      `Loop "${loopId}" contains ${rounds.length} round(s) written by an unsupported schema ` +
      `(${rounds.slice(0, 8).join(", ")}${rounds.length > 8 ? ", …" : ""}). ` +
      "This runtime does not migrate history; start a new loop instead.",
    );
    this.name = "LegacyHistoryError";
  }
}

/** A governance decision could not be written, or the attempt/loop already
 *  has a different durable decision. The tool boundary maps `code` without
 *  reinterpreting prose. */
export class GovernanceWriteError extends Error {
  readonly code:
    | "governance_write_failed"
    | "governance_attempt_already_decided"
    | "loop_already_terminal";

  constructor(
    code: GovernanceWriteError["code"],
    message: string,
  ) {
    super(message);
    this.name = "GovernanceWriteError";
    this.code = code;
  }
}

/** Different transactions carry different copies of the immutable operator
 *  acceptance. The history is inconsistent; never choose a copy silently. */
export class OperatorAcceptanceConflictError extends Error {
  readonly code = "operator_acceptance_conflict" as const;
  constructor(readonly loopId: string) {
    super(
      `Loop "${loopId}" contains conflicting operator acceptance copies. ` +
      "The operator surface is immutable; the history must be repaired before work continues.",
    );
    this.name = "OperatorAcceptanceConflictError";
  }
}

/** A raw evaluation violates the submission contract (missing/invalid
 *  `memory_patch`, missing/illegal `next_context`, ...). The MCP boundary
 *  turns the same issues into a retryable `evaluation_invalid` envelope;
 *  direct library callers get this error instead of a silently defaulted
 *  evaluation. */
export class EvaluationContractError extends Error {
  readonly code = "evaluation_contract_invalid" as const;
  constructor(
    readonly issues: ReadonlyArray<{
      path: string;
      code: string;
      detail: string;
    }>,
  ) {
    super(
      "Evaluation contract violation: " +
      issues.map((issue) => `${issue.path} ${issue.code}: ${issue.detail}`)
        .join("; "),
    );
    this.name = "EvaluationContractError";
  }
}
