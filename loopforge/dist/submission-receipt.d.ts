/** v3.9.1 — the submission receipt.
 *
 * A receipt is a READ-ONLY projection: it compares existing derivations and
 * reports what the transaction actually did. It is never persisted as its own
 * ledger; a committed round's receipt is rebuilt from its transaction snapshot
 * plus the shared `CommittedRoundView` window.
 *
 * The three facts are deliberately separate:
 *   - reports:   what was saved (or dropped/truncated/not applied);
 *   - effects:   which derived state actually changed;
 *   - verification: what the machine observed/verified.
 * A saved report is never a verified fact.
 */
import type { PromptArtifact, RecoveryDirective, SelfEvaluation, SubmissionDiagnostic, SubmissionReceipt, SubmissionReceiptSummary } from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
import type { RoundProcessResult } from "./round-coordinator.js";
import { type LoopMemoryEffect } from "./loop-memory.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import type { CommittedRoundView } from "./committed-round.js";
export interface ReceiptFacts {
    /** The next compile's active constraint set, or null when not observed. */
    constraintsActiveAfter: string[] | null;
    /** The next compile's effective retired set, or null when not observed. */
    constraintsRetiredAfter: string[] | null;
}
export interface ReceiptInput {
    snapshot: RoundTransactionSnapshot;
    selfEval: SelfEvaluation;
    pr: RoundProcessResult;
    disposition: SubmissionReceipt["disposition"];
    diagnostics: SubmissionDiagnostic[];
    submittedFields: string[];
    facts: ReceiptFacts;
    nextArtifact?: PromptArtifact | null;
    /** The round delta (already derived) used by the files reconciliation. */
    evidenceDeltas: ObservationDelta[];
    /** The pending rollback directive governing this submission, captured
     *  before a redo commit (it stops being "pending" once the child round
     *  commits). Null/absent for ordinary submissions. */
    recoveryDirective?: RecoveryDirective | null;
    /** v4.0.3: the restore outcome from the run that produced this receipt.
     *  It is the SAME verified-restore fact the top-level `recovery.restore`
     *  reports; a committed redo falls back to its snapshot marker. */
    recoveryRestoreVerified?: boolean;
    /** v4.1.1: what the committed memory_patch changed, or null when none was
     *  submitted or nothing committed. */
    memoryEffect?: LoopMemoryEffect | null;
}
/** Build a receipt from explicitly supplied before/after facts. */
export declare function deriveSubmissionReceipt(input: ReceiptInput): SubmissionReceipt;
/** v4.1.1: the model-facing summary of a receipt (`SubmissionReceiptSummary`).
 *  A pure projection: it derives nothing and only omits what the next prompt
 *  already shows, what echoes the Agent's own report, and what is empty. */
export declare function summarizeSubmissionReceipt(receipt: SubmissionReceipt): SubmissionReceiptSummary;
/** v4.1.7: a caller that already replayed the history once (audit, explain)
 *  supplies the view's receipt memory effect. `memoryEffect: null` is a real
 *  precomputed "no effect"; omitting the options object keeps the historical
 *  per-view computation path (public API). */
export interface CommittedReceiptOptions {
    memoryEffect?: LoopMemoryEffect | null;
}
/** Rebuild the same receipt from committed history. No new persistence and
 *  no second history: `allViews` is the loader's current-branch evaluation
 *  window. `rollbacks` is the loader's directive chain; it supplies the
 *  directive that governed a redo after that redo has committed. */
export declare function deriveCommittedSubmissionView(view: CommittedRoundView, allViews: ReadonlyArray<CommittedRoundView>, rollbacks?: ReadonlyArray<CommittedRoundView>, options?: CommittedReceiptOptions): SubmissionReceipt;
//# sourceMappingURL=submission-receipt.d.ts.map