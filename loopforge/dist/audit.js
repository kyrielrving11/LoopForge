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
import { eventSequence, StorageCorruptionError } from "./loop-store.js";
import { entryRound } from "./token-utils.js";
import { deriveCommittedSubmissionView } from "./submission-receipt.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";
/** Deterministic replay order for audit — backends may return entries in
 *  different physical orders, so insertion order can never decide which
 *  decision or observation wins. */
function auditOrder(entries) {
    return entries
        .map((entry, index) => ({ entry, index }))
        .sort((left, right) => {
        const roundDiff = entryRound(left.entry) - entryRound(right.entry);
        if (roundDiff !== 0)
            return roundDiff;
        const timeLeft = Date.parse(left.entry.timestamp ?? "");
        const timeRight = Date.parse(right.entry.timestamp ?? "");
        const validLeft = Number.isFinite(timeLeft);
        const validRight = Number.isFinite(timeRight);
        if (validLeft && validRight && timeLeft !== timeRight)
            return timeLeft - timeRight;
        if (validLeft !== validRight)
            return validLeft ? -1 : 1;
        const key = (entry) => [
            entry.task_type ?? "",
            entry.task_id ?? entry.id ?? "",
        ].join("\0");
        const keyDiff = key(left.entry).localeCompare(key(right.entry));
        return keyDiff !== 0 ? keyDiff : left.index - right.index;
    })
        .map(({ entry }) => entry);
}
/** Build the audit from the ONE committed-history window. Pure, read-only.
 *  @param store Optional LoopStore — when provided, sequence integrity is
 *  checked and provenanceAvailable becomes true. */
export function buildAudit(loopId, history, store) {
    // A multi-loop entry list must not leak another loop's entries into this
    // audit. A loop-scoped loader supplies an already-scoped window; this
    // filter keeps direct callers isolated too.
    const loopEntries = history.entries.filter((entry) => entry.loop_id === loopId ||
        String(entry.task_id ?? "").startsWith(`loop:${loopId}:`));
    const ordered = auditOrder(loopEntries);
    const views = history.rounds;
    const rollbacks = history.directives;
    const rounds = [];
    const commandFailures = [];
    const entrypointChanges = [];
    for (const view of views) {
        const round = view.round;
        const receipt = deriveCommittedSubmissionView(view, views, rollbacks);
        for (const command of view.evidencePosture?.commands ?? []) {
            if (command.status !== "passed") {
                commandFailures.push({
                    round,
                    commandId: command.commandId,
                    status: command.status,
                    exitCode: command.exitCode,
                });
            }
            if (command.entrypointChanged === true) {
                entrypointChanges.push({ round, commandId: command.commandId });
            }
        }
        rounds.push({
            round,
            agentOutcome: view.agentOutcome ?? "unknown",
            blocker: view.evaluation?.blocker ?? null,
            objectiveRefinement: view.objectiveRefinement ?? null,
            evidencePosture: view.evidencePosture,
            claims: (view.claims ?? []).map((claim) => ({
                id: claim.id,
                outcome: claim.outcome,
            })),
            memoryDreams: view.dreams.length,
            checkpoints: [
                ...(view.beforeCheckpoint ? [view.beforeCheckpoint] : []),
                ...view.checkpoints,
            ].map((ref) => ({
                checkpoint_id: ref.checkpointId,
                role: ref.role,
                round: ref.round,
                content_hash: ref.contentHash,
            })),
            restore: view.restore
                ? {
                    directive_transaction_id: view.restore.directiveTransactionId,
                    redo_round: view.restore.redoRound,
                    verified_at: view.restore.verifiedAt,
                }
                : null,
            restore_verified: view.restore !== null,
            submission: {
                record: receipt.record,
                entered_history: receipt.entered_history,
                diagnostics: receipt.diagnostics,
                saved_not_expanded: receipt.reports
                    .filter((report) => report.handling === "saved_not_expanded")
                    .map((report) => report.path),
                effects: receipt.effects,
                verification: {
                    evidence_posture: receipt.verification.evidence_posture,
                    checks: receipt.verification.checks,
                },
                recovery_checkpoint: receipt.recovery_checkpoint ?? null,
                prompt: receipt.prompt
                    ? {
                        level: receipt.prompt.level,
                        dropped_sections: receipt.prompt.dropped_sections,
                    }
                    : null,
            },
        });
    }
    // ── Sequence integrity ─────────────────────────────────────────────────
    let sequenceComplete = true;
    const provenanceAvailable = store !== undefined;
    if (store) {
        try {
            const sequences = eventSequence(store, loopId);
            const max = sequences.length > 0 ? Math.max(...sequences) : 0;
            sequenceComplete = sequences.length === max;
        }
        catch (error) {
            sequenceComplete = false;
            if (!(error instanceof StorageCorruptionError))
                throw error;
        }
    }
    // ── Record integrity: structure only. ──────────────────────────────────
    const integrity = history.governance.valid &&
        sequenceComplete &&
        history.governanceUnavailable.length === 0
        ? "intact"
        : "broken";
    return {
        loopId,
        integrity,
        rounds,
        rollbacks: rollbacks.map((view) => ({
            round: view.round,
            transactionId: view.transactionId ?? view.roundId,
            redoRound: view.recovery?.target.redo_round ?? 0,
            targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
            reason: view.recovery?.reason ?? "",
            skippedFiles: [...(view.recovery?.skipped_files ?? [])],
            abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
            memoryUpsertedIds: (view.recovery?.memory_patch?.upsert ?? [])
                .map((entry) => entry.id),
        })),
        commandFailures,
        entrypointChanges,
        sequenceComplete,
        provenanceAvailable,
        governance: {
            valid: history.governance.valid,
            invalidReason: history.governance.invalidReason,
            terminal: history.governance.terminal,
            events: history.governanceEvents,
            unavailable: history.governanceUnavailable,
        },
        legacyRounds: history.legacyRounds.map((item) => item.round),
        operatorAssistance: deriveOperatorAssistanceAudit(loopEntries, views, history.governance.terminal !== null),
    };
}
//# sourceMappingURL=audit.js.map