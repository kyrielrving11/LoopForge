/** v2.12 / v4.1.5: Read-only, replayable end-of-loop audit.
 *
 *  Positioning vs loopforge_replay: replay is the factual timeline (what
 *  happened per round); audit adds record integrity and the loop-level facts
 *  that are not round rows (operator assistance, terminal reason). Everything
 *  is derived from committed vault entries — audit never writes.
 *
 *  v4.1.4: the audit no longer judges the work. `integrity` answers one
 *  question — is the committed record itself intact (valid governance
 *  projection, complete round sequence, readable governance documents)?
 *  Command failures, entrypoint changes and the termination reason are listed
 *  as FACTS and never change `integrity`. Agent claims are listed verbatim as
 *  declarations.
 */
import type { LoopStore } from "./loop-store.js";
import type { EvidencePosture, SubmissionDiagnostic } from "./protocol.js";
import type { SubmissionReceipt } from "./protocol.js";
import type { CommittedHistory } from "./history.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";
export interface AuditRound {
    round: number;
    agentOutcome: string;
    /** The Agent's blocker text, verbatim (report only). */
    blocker: string | null;
    /** The Agent's committed working-objective refinement, if any. */
    objectiveRefinement: string | null;
    evidencePosture: EvidencePosture | null;
    /** The Agent's advisory criterion claims, verbatim declarations. */
    claims: Array<{
        id: string;
        outcome: string;
    }>;
    /** v4.1.4: how many dreams this round committed. */
    memoryDreams: number;
    /** Committed recovery material that history can still discover. */
    checkpoints: Array<{
        checkpoint_id: string;
        role: "before" | "mid";
        round: number;
        content_hash: string;
    }>;
    restore: {
        directive_transaction_id: string;
        redo_round: number;
        verified_at: number;
    } | null;
    restore_verified: boolean;
    /** Compact submission accounting. */
    submission: {
        record: SubmissionReceipt["record"];
        entered_history: boolean;
        diagnostics: SubmissionDiagnostic[];
        saved_not_expanded: string[];
        effects: SubmissionReceipt["effects"];
        verification: {
            evidence_posture: EvidencePosture;
            checks: SubmissionReceipt["verification"]["checks"];
        };
        recovery_checkpoint: SubmissionReceipt["recovery_checkpoint"] | null;
        prompt: {
            level: string;
            dropped_sections: string[];
        } | null;
    };
}
export interface AuditResult {
    loopId: string;
    /** Record integrity only. `broken` iff the governance projection is
     *  invalid, the round sequence is incomplete, or a governance document is
     *  unreadable. Command failures and entrypoint changes never change it. */
    integrity: "intact" | "broken";
    rounds: AuditRound[];
    /** Committed rollback directives — events, never normal rounds. */
    rollbacks: Array<{
        round: number;
        transactionId: string;
        redoRound: number;
        targetCheckpointId: string;
        reason: string;
        /** Machine-observed files that differ from the restored checkpoint. */
        skippedFiles: string[];
        abandonedRounds: number[];
        /** Loop Memory ids carried by the directive. */
        memoryUpsertedIds: string[];
    }>;
    /** Observation facts listed for the reader; never verdicts. */
    commandFailures: Array<{
        round: number;
        commandId: string;
        status: string;
        exitCode: number | null;
    }>;
    entrypointChanges: Array<{
        round: number;
        commandId: string;
    }>;
    sequenceComplete: boolean;
    /** False when no LoopStore was provided (sequence/provenance degraded). */
    provenanceAvailable: boolean;
    /** Committed loop-level decisions, derived from the same history window as
     *  every other read surface. */
    governance: {
        valid: boolean;
        invalidReason: string | null;
        terminal: CommittedHistory["governance"]["terminal"];
        events: CommittedHistory["governanceEvents"];
        unavailable: CommittedHistory["governanceUnavailable"];
    };
    /** Rounds whose persisted transaction carries a legacy schema version. They
     *  are NOT part of history (the version break is hard) — this list makes the
     *  loss visible instead of letting the loop look complete. */
    legacyRounds: number[];
    /** v4.1.5: operator-assistance exchanges and their used-by-round link. Read
     *  from the same Vault window; never round history or machine evidence. */
    operatorAssistance: ReturnType<typeof deriveOperatorAssistanceAudit>;
}
/** Build the audit from the ONE committed-history window. Pure, read-only.
 *  @param store Optional LoopStore — when provided, sequence integrity is
 *  checked and provenanceAvailable becomes true. */
export declare function buildAudit(loopId: string, history: CommittedHistory, store?: LoopStore): AuditResult;
//# sourceMappingURL=audit.d.ts.map