/** v3.8/v4.0.3: `loopforge explain` — the per-round "why" view.
 *
 * Read-only projection over the shared read model: committed round views,
 * the persisted evidence posture, machine observations, verification flags,
 * checkpoints/restore markers and the committed enforcement result. It never
 * rebuilds history and never writes.
 *
 * v4.0.3: the view exposes the FULL command observations (before and after)
 * with truncation metadata, so replay/explain are the complete-observation
 * read surfaces the prompt intentionally points at.
 */
import { gitRoundFacts } from "./git-facts.js";
import { selectHistory, selectedRequestIds } from "./history-query.js";
import { deriveCommittedSubmissionView } from "./submission-receipt.js";
import { committedMemoryEffects } from "./loop-memory.js";
import { renderResultFacts } from "./result-facts.js";
import { formatContextBoundaryLabel } from "./round-guidance.js";
import { deriveOperatorAssistanceAudit } from "./operator-assistance.js";
/** v4.0.2: display caps for report facts. Committed originals stay in the
 *  transaction; explain is a bounded read-only view. */
function clip(text, maxChars) {
    const value = text ?? "";
    return value.length > maxChars
        ? { text: value.slice(0, maxChars), truncated: true }
        : { text: value, truncated: false };
}
function clipList(values, maxChars) {
    let truncated = false;
    const out = (values ?? []).map((value) => {
        const clipped = clip(value, maxChars);
        truncated ||= clipped.truncated;
        return clipped.text;
    });
    return { values: out, truncated };
}
function observationView(observation) {
    return {
        providerId: observation.providerId,
        kind: observation.kind,
        phase: observation.phase,
        status: observation.status,
        files: [...observation.files],
        data: { ...observation.data },
    };
}
/** Build the explain view from the ONE committed-history window. Pure and
 *  read-only. Legacy rounds and governance facts come from the same loader, so
 *  Explain never re-scans or migrates them. */
export function buildExplain(loopId, history, round, filter) {
    const all = history.rounds;
    const rollbacks = history.directives;
    const { rounds: selected, directives, query } = selectHistory(history, filter, round);
    // ONE replay for every selected receipt. A round bound stops the fold at
    // that round's evaluation, so later damage cannot break the explanation.
    const throughRound = selected.at(-1)?.round;
    const memoryEffects = throughRound === undefined ? new Map() :
        committedMemoryEffects(history, { throughRound });
    const rounds = selected.map((view) => {
        const git = gitRoundFacts(view.observationDelta);
        const coverage = view.afterEvidence.find((item) => item.kind === "git");
        const submission = deriveCommittedSubmissionView(view, all, rollbacks, {
            memoryEffect: memoryEffects.get(view) ?? null,
        });
        const reportText = clip(view.evaluation?.output_summary, 4000);
        const retracted = clipList(view.retractedConstraints, 500);
        const blocker = clip(view.evaluation?.blocker, 500);
        const objectiveRefinement = clip(view.objectiveRefinement, 1000);
        const discoveredConstraints = clipList(view.discoveredConstraints, 500);
        let workerTruncated = false;
        const workerResults = (view.evaluation?.worker_results ?? []).map((worker) => {
            const summary = clip(worker.resultSummary, 1000);
            workerTruncated ||= summary.truncated;
            return {
                agent_id: clip(worker.agentId, 200).text,
                sub_task: clip(worker.subTask, 500).text,
                result_summary: summary.text,
                outcome: worker.outcome,
            };
        });
        const checkpoints = [
            ...(view.beforeCheckpoint ? [view.beforeCheckpoint] : []),
            ...view.checkpoints,
        ].map((ref) => ({
            checkpoint_id: ref.checkpointId,
            role: ref.role,
            round: ref.round,
            content_hash: ref.contentHash,
        }));
        return {
            round: view.round,
            roundId: view.roundId,
            attempt: view.attempt,
            ...(view.branchId ? { branchId: view.branchId } : {}),
            ...(view.transactionId ? { transactionId: view.transactionId } : {}),
            action: view.action,
            // v4.0.4: ONE source — the committed result. Explain, Replay, the
            // receipt and resume all read this same field.
            loopStopReason: view.result?.stopReason ?? null,
            agentOutcome: view.agentOutcome,
            agentShouldContinue: view.evaluation?.should_continue ?? null,
            evidencePosture: view.evidencePosture,
            enforcementReason: view.result?.enforcementReason ?? null,
            context: view.promptArtifact
                ? {
                    mode: view.promptArtifact.contextMode,
                    reason: view.promptArtifact.contextReason,
                    userInstruction: view.promptArtifact.currentUserInstruction ?? null,
                }
                : null,
            nextContext: view.evaluation?.next_context ?? null,
            report: view.evaluation
                ? {
                    output_summary: reportText.text,
                    objective_refinement: objectiveRefinement.text || null,
                    claims: (view.claims ?? [])
                        .map((claim) => ({
                        id: claim.id,
                        outcome: claim.outcome,
                    })),
                    worker_results: workerResults,
                    discovered_constraints: discoveredConstraints.values,
                    truncated: {
                        output_summary: reportText.truncated,
                        worker_results: workerTruncated,
                        discovered_constraints: discoveredConstraints.truncated,
                    },
                }
                : null,
            memoryPatch: view.evaluation?.memory_patch
                ? {
                    upserted: (view.evaluation.memory_patch.upsert ?? [])
                        .map((entry) => ({ id: entry.id, text: entry.text })),
                    removed: [...(view.evaluation.memory_patch.remove ?? [])],
                }
                : null,
            memoryDreams: view.dreams.map((patch) => ({
                upserted: (patch.upsert ?? [])
                    .map((entry) => ({ id: entry.id, text: entry.text })),
                removed: [...(patch.remove ?? [])],
            })),
            retractedConstraints: retracted.values,
            blocker: view.evaluation?.blocker ? blocker.text : null,
            observations: {
                before: view.beforeEvidence.map(observationView),
                after: view.afterEvidence.map(observationView),
            },
            observationDelta: view.observationDelta.map((delta) => ({
                providerId: delta.providerId,
                kind: delta.kind,
                changedFiles: delta.changedFiles === null ? null : [...delta.changedFiles],
                beforeStatus: delta.before?.status ?? null,
                afterStatus: delta.after?.status ?? null,
                progress: delta.progress
                    ? {
                        kind: delta.progress.kind,
                        coverage: { ...delta.progress.coverage },
                        state: delta.progress.state,
                        complete: delta.progress.complete,
                        ...(delta.progress.detail ? { detail: delta.progress.detail } : {}),
                    }
                    : null,
            })),
            files_changed: git.changedFiles,
            git_change_state: git.state,
            head_before: git.headBefore,
            head_after: git.headAfter,
            git_status: git.status,
            coverage: typeof coverage?.data.coverage === "string"
                ? coverage.data.coverage
                : null,
            checkpoints,
            restore: view.restore
                ? {
                    directive_transaction_id: view.restore.directiveTransactionId,
                    redo_round: view.restore.redoRound,
                    verified_at: view.restore.verifiedAt,
                }
                : null,
            restore_verified: view.restore !== null,
            submission,
            evidenceIncomplete: view.evidenceIncomplete,
            truncated: {
                retracted_constraints: retracted.truncated,
                blocker: blocker.truncated,
            },
        };
    });
    const original = history.views[0]?.operatorAcceptance?.task ?? "";
    const refined = [...all].reverse().find(view => view.objectiveRefinement);
    // Keep loop-wide identity, integrity and terminal facts. Scope detailed
    // rows only after deriving the projection against the full history.
    const assistance = deriveOperatorAssistanceAudit(history.entries, all, history.governance.terminal !== null);
    const matches = query ? [...selected, ...directives] : [];
    const requests = selectedRequestIds(matches);
    const branches = new Set(matches.map(view => JSON.stringify([view.branchId, view.round])));
    const inScope = (item) => round === undefined || item.round === round;
    const restoredBy = round !== undefined && !query ? selected[0]?.restore?.directiveTransactionId : undefined;
    return {
        ...(query ? { query } : {}),
        objective: { original, working: refined?.objectiveRefinement ?? original, refinedAt: refined?.round ?? null },
        loopId,
        rounds,
        legacyRounds: history.legacyRounds.length,
        governance: {
            ...history.governance,
            events: history.governanceEvents.filter(event => query ?
                branches.has(JSON.stringify([event.branchId, event.round])) : inScope(event)),
            unavailable: history.governanceUnavailable,
        },
        operatorAssistance: {
            ...assistance,
            exchanges: assistance.exchanges.filter(item => query ? requests.has(item.requestId) : inScope(item)),
        },
        rollbacks: (restoredBy ? rollbacks.filter(view => inScope(view) ||
            view.transactionId === restoredBy) : directives).map((view) => ({
            backup: view.recovery?.backup,
            round: view.round,
            transactionId: view.transactionId ?? view.roundId,
            redoRound: view.recovery?.target.redo_round ?? 0,
            targetCheckpointId: view.recovery?.target.checkpoint_id ?? "",
            reason: clip(view.recovery?.reason, 500).text,
            skippedFiles: [...(view.recovery?.skipped_files ?? [])],
            abandonedRounds: [...(view.recovery?.abandoned_rounds ?? [])],
            memoryPatch: view.recovery?.memory_patch
                ? {
                    upserted: (view.recovery.memory_patch.upsert ?? [])
                        .map((entry) => ({ id: entry.id, text: entry.text })),
                    removed: [...(view.recovery.memory_patch.remove ?? [])],
                }
                : null,
        })),
    };
}
/** Human-readable rendering of the explain view (CLI default).
 *
 *  v4.0.4: every round renders the three fact blocks (Agent report,
 *  LoopForge decision, Machine evidence) through `renderResultFacts`, then the
 *  detailed audit rows. Agent claims are labelled `(Agent report)`, the
 *  machine evidence is rendered ONLY by the shared posture formatter. No
 *  "changed"/"conflict" boolean is derived here. */
export function renderExplain(result) {
    const lines = [`Loop ${result.loopId}`];
    if (result.query) {
        const { matchedEvaluations, matchedDirectives, gitCoverage } = result.query;
        lines.push(`Matched ${matchedEvaluations} evaluations and ${matchedDirectives} rollback directives.`);
        if (gitCoverage)
            lines.push(`Git coverage unknown for ${gitCoverage.unknown}, not applicable for ${gitCoverage.notApplicable}.`);
    }
    // v4.0.4: a legacy round is reported, never silently omitted and never
    // decoded into a fake row.
    lines.push("Original Operator Task: " + result.objective.original, "Working Objective: " + result.objective.working + (result.objective.refinedAt ? " (R" + result.objective.refinedAt + ")" : ""));
    if (result.legacyRounds > 0) {
        lines.push(`${result.legacyRounds} 4.0.3 legacy round(s) not decoded; ` +
            "use inspect/raw vault.");
    }
    if (!result.governance.valid) {
        lines.push(`Governance projection unavailable: ${result.governance.invalidReason ?? "unsupported state"}.`);
    }
    if (result.governance.terminal) {
        lines.push(`Governance terminal: ${result.governance.terminal.stopReason} ` +
            `(${result.governance.terminal.kind}, ${result.governance.terminal.eventId}).`);
    }
    if (result.operatorAssistance.exchanges.length > 0) {
        lines.push("", "Operator Assistance (operator-provided; relayed by the Agent; not machine-verified)");
        for (const exchange of result.operatorAssistance.exchanges) {
            lines.push(`  ${exchange.requestId} r${exchange.round}.${exchange.attempt} ` +
                `[${exchange.state}]` +
                (exchange.usedByRound !== null
                    ? ` used by round ${exchange.usedByRound}`
                    : ""), `    question (Agent report): ${exchange.question}`, ...(exchange.response !== null
                ? [`    operator response: ${exchange.response}`]
                : []), `    requested ${exchange.requestedAt}` +
                (exchange.respondedAt
                    ? ` · responded ${exchange.respondedAt}`
                    : ""));
        }
    }
    for (const problem of result.operatorAssistance.invalid) {
        lines.push(`  operator assistance invalid: ${problem.taskId} — ${problem.detail}`);
    }
    for (const problem of result.operatorAssistance.unavailable) {
        lines.push(`  operator assistance unavailable: ${problem.taskId} ` +
            `(schema ${problem.schemaVersion})`);
    }
    for (const round of result.rounds) {
        lines.push("", `Round ${round.round} (${round.roundId}, attempt ${round.attempt})`);
        if (round.context) {
            lines.push(`  context: ${formatContextBoundaryLabel(round.context.mode, round.context.reason, { recoveryBoundary: round.restore_verified, attempt: round.attempt })}`);
            // v4.0.5: host input projected from the committed artifact. Bounded for
            // display; the full text stays in the artifact.
            if (round.context.userInstruction) {
                const instruction = clip(round.context.userInstruction, 500);
                lines.push(`  current user instruction: ${instruction.text}` +
                    (instruction.truncated ? " …" : ""));
            }
        }
        if (round.branchId &&
            round.branchId !== `loop:${result.loopId}:branch:root`) {
            lines.push(`  branch: ${round.branchId}`);
        }
        lines.push(...renderResultFacts({
            agent: {
                outcome: round.agentOutcome,
                shouldContinue: round.agentShouldContinue,
                blocker: round.blocker,
            },
            loopforge: {
                action: round.action,
                loopStopReason: round.loopStopReason,
                enforcementReason: round.enforcementReason,
            },
            machine: {
                posture: round.evidencePosture,
                // Explain only decodes committed evaluation rounds.
                committed: true,
            },
        }, "explain"));
        if (round.report) {
            const truncated = round.report.truncated.output_summary ? " [truncated]" : "";
            lines.push(`  output_summary (Agent report): ` +
                `${round.report.output_summary.slice(0, 200)}${truncated}`);
            for (const claim of round.report.claims) {
                lines.push(`    criterion claim (Agent report): ${claim.id} → ${claim.outcome}`);
            }
            if (round.report.objective_refinement) {
                lines.push(`    objective refinement (Agent report): ${round.report.objective_refinement}`);
            }
            for (const worker of round.report.worker_results) {
                lines.push(`    worker ${worker.agent_id} (${worker.outcome}): ${worker.result_summary.slice(0, 160)}`);
            }
            for (const discovered of round.report.discovered_constraints) {
                lines.push(`    discovered constraint (Agent report): ${discovered.slice(0, 160)}`);
            }
        }
        // v4.1.4: dreams are printed before the evaluation patch, in the order
        // they folded. Each operation names the dream it belongs to.
        round.memoryDreams.forEach((dream, index) => {
            for (const entry of dream.upserted) {
                lines.push(`  loop memory upsert [${entry.id}] (Agent memory, dream ${index + 1}): ${entry.text}`);
            }
            for (const id of dream.removed) {
                lines.push(`  loop memory remove: ${id} (Agent memory, dream ${index + 1})`);
            }
        });
        if (round.memoryPatch) {
            for (const entry of round.memoryPatch.upserted) {
                lines.push(`  loop memory upsert [${entry.id}] (Agent memory): ${entry.text}`);
            }
            for (const id of round.memoryPatch.removed) {
                lines.push(`  loop memory remove: ${id} (Agent memory)`);
            }
        }
        for (const retraction of round.retractedConstraints) {
            lines.push(`  retracted constraint (Agent report): ${retraction.slice(0, 160)}`);
        }
        for (const observation of round.observations.after) {
            lines.push(`  observation: ${observation.providerId} [${observation.status}] ${observation.files.length} file(s)`);
            if (observation.kind === "command") {
                const data = observation.data;
                const argv = Array.isArray(data.argv) ? data.argv.join(" ") : "";
                const exit = data.exitCode === null || data.exitCode === undefined
                    ? "no exit code"
                    : `exit ${String(data.exitCode)}`;
                lines.push(`    command: ${String(data.commandId ?? observation.providerId)} — ${argv} (${exit})`);
            }
        }
        for (const checkpoint of round.checkpoints) {
            lines.push(`  checkpoint: ${checkpoint.checkpoint_id} (${checkpoint.role}, R${checkpoint.round})`);
        }
        if (round.restore_verified) {
            lines.push(`  restore: verified (redo R${round.restore?.redo_round ?? "?"})`);
        }
        if (round.evidenceIncomplete) {
            lines.push("  Evidence boundary: INCOMPLETE — no after-phase observations");
        }
    }
    for (const rollback of result.rollbacks) {
        if (rollback.backup)
            lines.push("Export backup: loopforge recovery export --loop " + result.loopId + " --transaction " + rollback.transactionId + " --output DIR");
        lines.push("", `Rollback R${rollback.round} → redo R${rollback.redoRound}` +
            `, checkpoint ${rollback.targetCheckpointId}`);
        if (rollback.reason) {
            lines.push(`  reason: ${rollback.reason.slice(0, 200)}`);
        }
        if (rollback.abandonedRounds.length > 0) {
            lines.push(`  abandoned rounds: R${rollback.abandonedRounds.join(", R")}`);
        }
        if (rollback.skippedFiles.length > 0) {
            lines.push(`  machine-observed skipped files: ${rollback.skippedFiles.length} ` +
                "(paths in the state file §Recovery)");
        }
        if (rollback.memoryPatch) {
            for (const entry of rollback.memoryPatch.upserted) {
                lines.push(`  loop memory upsert [${entry.id}] (Agent memory): ${entry.text}`);
            }
        }
    }
    return lines.join("\n");
}
//# sourceMappingURL=explain.js.map