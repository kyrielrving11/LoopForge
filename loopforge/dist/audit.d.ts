/** v2.12/v4.0.3: Read-only, replayable end-of-loop audit — the verification
 *  view.
 *
 *  Positioning vs loopforge_replay: replay is the factual timeline (what
 *  happened per round); audit is the assessment layer (which claims are
 *  machine-verified, which gates were decided, is the sequence intact).
 *  Everything is derived from committed vault entries — audit never writes.
 *
 *  v4.0.3: every round reports the SAME persisted evidence posture. A claim is
 *  `verified` only when a machine criterion fact backs its criterion; Agent
 *  reports never upgrade themselves. `evidenceVerdict` is the terminal
 *  posture, while `verdict` is the verification view over structure + posture.
 */
import type { LoopStore } from "./loop-store.js";
import type { EvidencePosture, EvidencePostureStatus, FilesReconciliation, SubmissionDiagnostic } from "./protocol.js";
import type { SubmissionReceipt } from "./protocol.js";
import type { CommittedHistory } from "./history.js";
export interface AuditRound {
    round: number;
    /** v4.0.3: Agent claim; never a machine verdict. */
    agentSuccessClaim: boolean;
    agentOutcome: string;
    /** v4.0.6: the Agent's blocker text, verbatim (report only). */
    blocker: string | null;
    /** v4.0.6: the Agent's committed working-objective refinement, if any. */
    objectiveRefinement: string | null;
    machineBackedSuccess: boolean;
    evidencePosture: EvidencePosture | null;
    claims: Array<{
        text: string;
        status: "verified" | "unverified" | "claim_only";
    }>;
    checks: Array<{
        check: string;
        severity: string;
        verdict: "failed" | "warn" | "info";
    }>;
    /** v4.1.1: the Operator-binding acceptance committed with this round. */
    acceptance: EvidencePosture["acceptance"];
    /** v4.0.3: committed recovery material that history can still discover. */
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
    /** v3.9.1/v4.0.3: compact submission accounting. */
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
        files_reconciliation: FilesReconciliation;
        recovery_checkpoint: SubmissionReceipt["recovery_checkpoint"] | null;
        prompt: {
            level: string;
            dropped_sections: string[];
        } | null;
    };
}
export interface AuditGate {
    gateId: string;
    kind: "user" | "agent";
    actionHash: string;
    approved: boolean;
    decidedAt: string;
    round: number;
}
/** v4.1.1: the Operator-binding acceptance summary over the whole loop. Only
 *  BOUND criteria count as completion evidence; an unbound criterion is a
 *  claim-only row. */
export interface AuditAcceptanceSummary {
    criteria: Array<{
        id: string;
        status: "verified" | "insufficient" | "contradicted";
        commands: string[];
        round: number;
    }>;
    bound: number;
    verified: number;
    insufficient: number;
    contradicted: number;
}
export interface AuditResult {
    loopId: string;
    /** Verification-view verdict: `passed` requires the structure to be intact
     *  AND the terminal evidence posture to be verified/not_applicable. */
    verdict: "passed" | "incomplete" | "contradicted";
    /** v4.0.3: the terminal posture itself, unmodified. */
    evidenceVerdict: EvidencePostureStatus | null;
    rounds: AuditRound[];
    /** v3.9.6: committed rollback directives — events, never normal rounds. */
    rollbacks: Array<{
        round: number;
        transactionId: string;
        redoRound: number;
        targetCheckpointId: string;
        reason: string;
        observedSkippedFiles: string[];
        reportedSkippedFiles: string[];
        skippedFiles: string[];
        abandonedRounds: number[];
        failedRounds: number[];
        /** v4.0.3: Agent reports preserved by the rollback. */
        preservedDiscoveries: string[];
        approaches: string[];
        wrongAssumptions: string[];
    }>;
    gates: AuditGate[];
    unresolvedUserGates: string[];
    /** v4.1.1: the Operator-binding acceptance — the primary completion basis
     *  for bound criteria. */
    acceptance: AuditAcceptanceSummary;
    /** Advisory second axis: criterion claims, not the completion signal.
     *  `verified` counts bound criteria with a verified machine fact;
     *  `claim_only` counts unbound criteria (they can never be machine-evidenced). */
    criteria: {
        declared: number;
        bound: number;
        verified: number;
        claim_only: number;
    };
    sequenceComplete: boolean;
    /** False when no LoopStore was provided (sequence/provenance degraded). */
    provenanceAvailable: boolean;
    /** v4.0.9: committed loop-level decisions, derived from the same history
     *  window as every other read surface. */
    governance: {
        valid: boolean;
        invalidReason: string | null;
        terminal: CommittedHistory["governance"]["terminal"];
        rejection: CommittedHistory["governance"]["rejection"];
        events: CommittedHistory["governanceEvents"];
        unavailable: CommittedHistory["governanceUnavailable"];
    };
    /** v3.8: rounds whose persisted transaction carries a legacy schema
     *  version. They are NOT part of history (the version break is hard) — this
     *  list makes the loss visible instead of letting the loop look complete. */
    legacyRounds: number[];
}
/** Build the audit from the ONE committed-history window. Pure, read-only.
 *  The caller supplies the same `CommittedHistory` compile reads; audit never
 *  decodes a second copy.
 *  @param store Optional LoopStore — when provided, sequence integrity is
 *  checked and provenanceAvailable becomes true. */
export declare function buildAudit(loopId: string, history: CommittedHistory, store?: LoopStore): AuditResult;
//# sourceMappingURL=audit.d.ts.map