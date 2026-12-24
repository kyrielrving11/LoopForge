/** 4.2.0 source reads. No lease, session reconstruction, commands or writes.
 * The caller supplies an already selected local Vault and loop. */
import { createHash } from "node:crypto";
import { boundaryResolverFor } from "./loop-store.js";
import { loadCommittedHistory, resolveTerminalCause } from "./history.js";
import { parseRoundTransactionSnapshot, rootBranchId } from "./round-transaction.js";
import { beforeRef, priorBranchRefs, resolveInputs, visibleInputs, workingInputs } from "./round-sources.js";
import { parseHistoryFilter, selectHistory } from "./history-query.js";
import { memorySelectors, queryMemory, validMemoryQuery } from "./memory-query.js";
import { gitRoundFacts } from "./git-facts.js";
import { DELIVERY_RULES, boundaryChanges, observation, observationLookup, verifiedDelivery, memoryDisplay } from "./context-delivery.js";
import { replayLoopMemory } from "./loop-memory.js";
import { resolveOperatorAssistance } from "./operator-assistance.js";
import { readPage } from "./read-page.js";
function observations(s, before, after = [], detail = false) {
    return [...before, ...after].map((o, i) => observation(i < before.length
        ? beforeRef(s, i) : s.heldId + "/after/" + (i - before.length), o, detail));
}
const invalid = { error: "invalid_argument", errorMessage: "Invalid source query for this view." };
const unavailable = { error: "source_unavailable", errorMessage: "Requested material is unavailable." };
export function readSourceView(store, loopId, view, query = {}, maxToolResultBytes) {
    if (!loopId || !["current", "inputs", "memory", "history", "delivery"].includes(view) ||
        !query || typeof query !== "object" || Array.isArray(query))
        return invalid;
    const { select, refs, round, filter, pageSize } = query;
    const keys = view === "delivery" ? ["round", "memoryId", "deliveryRef", "sourceRef"] : view === "memory" ? memorySelectors : view === "inputs" ? ["select", "refs"]
        : view === "history" ? ["round", "filter", "refs"] : [];
    if (Object.keys(query).some(k => !["cursor", "pageSize", ...keys].includes(k)) ||
        (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1)) ||
        (view === "memory" && !validMemoryQuery(query)) ||
        (view === "delivery" && ((!!query.memoryId && !!query.sourceRef) ||
            ["deliveryRef", "memoryId", "sourceRef"].some(k => k in query &&
                (typeof query[k] !== "string" || !query[k])))) ||
        (select !== undefined && !["active", "read"].includes(select)) ||
        (refs !== undefined && (!Array.isArray(refs) || !refs.length ||
            !refs.every(r => typeof r === "string" && r.length))) ||
        (view === "inputs" && (select === "read") !== !!refs) ||
        (view === "history" && refs && (filter || round !== undefined)) ||
        (round !== undefined && (!Number.isSafeInteger(round) || round < 1)))
        return invalid;
    try {
        parseHistoryFilter(filter);
    }
    catch {
        return invalid;
    }
    const history = loadCommittedHistory(store, loopId);
    if (history.legacyRounds.length)
        return { error: "legacy_history" };
    if (!history.governance.valid || history.loopId !== loopId ||
        history.rounds.some(r => r.loopId !== loopId))
        return unavailable;
    const session = history.entries.find(e => e.task_type === "session_state" && e.loop_id === loopId);
    const lineage = session?.loop_lineage;
    const raw = lineage?.round_snapshot;
    const snapshot = raw == null ? null :
        parseRoundTransactionSnapshot(raw, boundaryResolverFor(store, loopId));
    if (raw != null && (!snapshot || snapshot.loopId !== loopId))
        return unavailable;
    const terminal = resolveTerminalCause(history);
    const branchId = history.branch.branchId || rootBranchId(loopId);
    // A session may lag its commit. Never fold a committed Dream a second time
    // or follow a held snapshot back onto an abandoned branch.
    const last = history.rounds.at(-1);
    const pending = snapshot && snapshot.branchId === branchId &&
        snapshot.kind === "evaluation" && snapshot.round > (last?.round ?? 0) &&
        snapshot.round === lineage?.current_round ? snapshot : null;
    const cancelled = terminal?.source === "governance" && terminal.event.kind === "cancelled"
        ? terminal.event : null;
    const sealed = cancelled && pending && cancelled.transactionId === pending.transactionId &&
        cancelled.branchId === pending.branchId && cancelled.round === pending.round &&
        cancelled.attempt === pending.attempt && cancelled.sessionId === lineage?.session_id;
    if (cancelled?.transactionId && !sealed &&
        !history.views.some(v => v.transactionId === cancelled.transactionId))
        return unavailable;
    const held = terminal ? null : pending;
    const snapshotRef = createHash("sha256").update(JSON.stringify([loopId, branchId,
        last?.transactionId, pending?.transactionId, lineage?.status, history.governanceEvents.at(-1)?.eventId,
        pending?.promptArtifact?.stateHash, pending?.attempt, pending?.phase,
    ])).digest("hex");
    const common = { ...(view === "delivery" ? { view: "explain", section: "delivery" } : { view }),
        loopId, branchId, snapshotRef, version: 3, scope: "visible_branch", rules: DELIVERY_RULES,
        purpose: view === "current" ? "restore" : "read", event: "read" };
    const page = (rows, gaps) => readPage(common, query, rows, gaps, maxToolResultBytes);
    if (view === "delivery") {
        const all = [...history.rounds, ...(held ? [held] : [])];
        const candidates = round ? all.filter(r => r.round === round) : all;
        const target = query.deliveryRef ? candidates.find(r => r.promptArtifact?.delivery?.deliveryRef === query.deliveryRef ||
            r.sources?.openingAcks?.some(a => a.plan.deliveryRef === query.deliveryRef)) : candidates.at(-1);
        const ack = target?.sources?.openingAcks?.find(a => a.plan.deliveryRef === query.deliveryRef);
        const plan = ack?.plan ?? verifiedDelivery(target?.promptArtifact ?? undefined);
        if (!target || !plan || target.sources?.heldId !== plan.scope)
            return page([], [{ reason: "not_reconstructable" }]);
        const { items, ...metadata } = plan;
        const facts = { ...metadata, stage: ack ? "confirmed" : "compiled", round: target.round,
            attempt: ack?.attempt ?? target.attempt, ...(ack ? { instanceId: ack.instanceId } : {}) };
        if (query.memoryId) {
            const match = items.find(i => i.role === "memory" && i.ref === query.memoryId);
            if (match)
                return page([{ ...facts, item: match }]);
            // A confirmed opening can precede a later patch in the same attempt.
            // Never infer negative evidence from the replacement prompt.
            if (ack)
                return page([{ available: false }]);
            // Rebuild the *start* of that attempt, never include its later evaluation.
            const memory = replayLoopMemory(history, { until: target.round, heldDreams: target.dreams, held: target });
            const version = memory.versions.find(v => v.id === query.memoryId);
            if (!version)
                return page([{ available: false }]);
            const reasons = ["shelved"];
            if (memory.changes?.some(c => c.memoryId === version.id))
                reasons.push("source_change");
            if (memory.watches.some(w => w.memoryId === version.id && w.muted))
                reasons.push("muted");
            if (memory.opening?.items.some(i => i.kind === "memory" && i.ref === version.id))
                reasons.push("opening_pending");
            if (version.showRound && version.showRound < target.round)
                reasons.push("show_next_expired");
            return page([{ ...facts, item: { ref: version.id, role: "memory", version: version.versionRef,
                        form: "omit", reasons } }]);
        }
        const visible = query.sourceRef ? items.filter(i => i.ref === query.sourceRef) : items;
        return visible.length ? page(visible.map(item => ({ ...facts, item }))) : page([{ available: false }]);
    }
    if (view === "history") {
        const row = (r) => ({
            round: r.round, heldId: r.sources?.heldId, attempt: r.attempt,
            transactionId: r.transactionId, inputs: r.sources?.inputs.map(i => i.localRef) ?? [],
            workspace: gitRoundFacts(r.observationDelta),
            reportRef: r.sources.heldId + "/report", report: r.evaluation?.output_summary ?? null,
            decision: r.agentDecision, deliveryRef: r.promptArtifact?.delivery?.deliveryRef,
            observations: observations(r.sources, r.beforeEvidence, r.afterEvidence, !!refs),
        });
        if (refs) {
            const wanted = new Set(refs);
            const byRef = new Map();
            for (const r of history.rounds) {
                if (r.transactionId && wanted.has(r.transactionId))
                    byRef.set(r.transactionId, row(r));
                const ref = r.sources.heldId + "/report";
                if (wanted.has(ref))
                    byRef.set(ref, { ref, report: r.evaluation?.output_summary ?? null });
            }
            const lookup = observationLookup(history.rounds, held);
            for (const ref of wanted) {
                const o = lookup(ref);
                if (o)
                    byRef.set(ref, observation(ref, o, true));
            }
            return page(refs.map(ref => byRef.get(ref) ?? { available: false }));
        }
        const selected = selectHistory(history, filter, round);
        return page(selected.rounds.map(row), selected.query?.gitCoverage?.unknown ? [{ reason: "unknown_git_coverage" }] : []);
    }
    if (view === "memory") {
        const lookup = observationLookup(history.rounds, held);
        return page(queryMemory(history, held, query, ref => {
            const o = lookup(ref);
            return o && observation(ref, o);
        }));
    }
    const inputs = visibleInputs(history, (sealed ? pending : held)?.sources);
    const prior = priorBranchRefs(history);
    if (view === "inputs") {
        if (refs) {
            const byRef = new Map(inputs.map(i => [i.localRef, i]));
            if (!refs.every(ref => byRef.has(ref)))
                return unavailable;
            return page(refs.map(ref => prior.has(ref)
                ? { ...byRef.get(ref), requiresRevalidation: true } : byRef.get(ref)));
        }
        if (select === "active")
            return page([{ ...workingInputs(inputs, prior).current, sealed: !!sealed }]);
        return page([{ ...resolveInputs(inputs, prior), sealed: !!sealed, inputs }]);
    }
    const before = held ? observations(held.sources, held.beforeEvidence) : [];
    const memory = held && replayLoopMemory(history, { until: held.round, heldDreams: held.dreams, held });
    const { current: resolved } = workingInputs(inputs, prior);
    const unresolved = new Set(resolved.unresolved);
    const instruction = held?.promptArtifact?.currentUserInstruction;
    const constraints = new Set(held?.operatorAcceptance?.hard_constraints);
    const work = held && memory ? {
        context: { mode: held.promptArtifact?.contextMode, reason: held.promptArtifact?.contextReason,
            invocationStartRound: held.promptArtifact?.invocationStartRound },
        restore: held.restore, changes: boundaryChanges(held.sources, last?.evidencePosture),
        acceptance: held.operatorAcceptance,
        planConstraints: held.compiled?.planConstraints.filter(c => !constraints.has(c)) ?? [],
        ...(instruction && instruction !== held.operatorAcceptance?.task.trim()
            ? { instruction: { origin: "unverified_relay", text: instruction } } : {}),
        retry: held.retryContext,
        assistance: resolveOperatorAssistance(history.entries, held.operatorAssistanceRequestIds ?? [], undefined, { loopId, round: held.round }),
        heldDreams: held.dreams.length, memory: memoryDisplay(memory).text,
        unresolvedInputs: inputs.filter(i => unresolved.has(i.localRef)),
        withdrawals: inputs.filter(i => i.relation.kind === "withdraw" && !unresolved.has(i.localRef)),
        pendingOpening: memory.opening, lastObservation: last?.evidencePosture,
        confirmedOpenings: held.sources.openingAcks?.map(({ plan }) => ({
            deliveryRef: plan.deliveryRef, items: plan.items.filter(i => i.reasons.includes("opening")),
        })),
        deliveryRef: held.promptArtifact?.delivery?.deliveryRef,
        read: ["inputs", "memory", "history", "explain/delivery"],
    } : undefined;
    return page([{ work, status: terminal ? "stopped" : lineage?.status ?? "unknown",
            heldId: held?.sources.heldId ?? null, round: held?.round ?? last?.round ?? lineage?.current_round ?? 1,
            attempt: held?.attempt ?? null, committedThrough: last?.round ?? 0,
            inputCount: inputs.length, ...resolved,
            observations: before }]);
}
//# sourceMappingURL=source-views.js.map