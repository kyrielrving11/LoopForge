/** 4.2.0 source reads. No lease, session reconstruction, commands or writes.
 * The caller supplies an already selected local Vault and loop. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { boundaryResolverFor } from "./loop-store.js";
import { loadCommittedHistory, resolveTerminalCause } from "./history.js";
import { parseRoundTransactionSnapshot, rootBranchId } from "./round-transaction.js";
import { beforeRef, priorBranchRefs, resolveInputs, visibleInputs, workingInputs } from "./round-sources.js";
import { taskDeclaration, operatorFocus, orientation, planInputs } from "./input-plan.js";
import { parseHistoryFilter, selectHistory } from "./history-query.js";
import { inheritedLinks, memoryQueryIssue, memorySelectors, queryMemory } from "./memory-query.js";
import { gitRoundFacts } from "./git-facts.js";
import { DELIVERY_RULES, boundaryChanges, observation, observationLookup, verifiedDelivery, memoryDisplay } from "./context-delivery.js";
import { LOOP_MEMORY_LIMITS, replayLoopMemory } from "./loop-memory.js";
import { resolveOperatorAssistance } from "./operator-assistance.js";
import { excerptShape, excerptText, initialInput } from "./initial-input.js";
import { inputDirectory, inputReader } from "./input-directory.js";
import { compareSources, validComparison } from "./compare-sources.js";
import { toolLookup, toolView, toolRef } from "./tool-observations.js";
import { uniqueNormalized } from "./token-utils.js";
import { directHandoff } from "./committed-round.js";
import { pageBytes, readPage } from "./read-page.js";
function observations(s, before, after = [], detail = false) {
    return [
        ...before.map((o, i) => observation(beforeRef(s, i), o, detail)),
        ...(s.toolObservations ?? []).map(row => toolView(toolRef(s, row), row, detail)),
        ...after.map((o, i) => observation(s.heldId + "/after/" + i, o, detail)),
    ];
}
const invalid = { error: "invalid_argument", errorMessage: "Invalid source query for this view." };
const unavailable = { error: "source_unavailable", errorMessage: "Requested material is unavailable." };
const isDigest = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export function readSourceView(store, loopId, view, query = {}, maxToolResultBytes, live) {
    if (!loopId || !["current", "inputs", "memory", "history", "delivery"].includes(view) ||
        !query || typeof query !== "object" || Array.isArray(query))
        return invalid;
    const { select, refs, round, filter, pageSize } = query;
    const keys = view === "delivery" ? ["round", "memoryIds", "deliveryRef", "sourceRef"] : view === "memory" ? memorySelectors
        : view === "inputs" ? ["select", "refs", "partId", "excerpt", "snapshotRef", "deliveryRef"]
            : view === "history" && select === "compare" ? ["select", "basis", "previous", "current", "snapshotRef"]
                : view === "history" ? ["round", "filter", "refs"] : ["select", "snapshotRef"];
    if (Object.keys(query).some(k => !["cursor", "pageSize", ...keys].includes(k)) ||
        (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1)) ||
        (view === "delivery" && ((!!query.memoryIds && !!query.sourceRef) ||
            ("memoryIds" in query && (!Array.isArray(query.memoryIds) || query.memoryIds.length !== 1 ||
                typeof query.memoryIds[0] !== "string" || !query.memoryIds[0])) ||
            ["deliveryRef", "sourceRef"].some(k => k in query &&
                (typeof query[k] !== "string" || !query[k])))) ||
        ("snapshotRef" in query && !isDigest(query.snapshotRef)) ||
        (select === "compare" && !validComparison(query)) ||
        (select !== undefined && (view === "history" ? select !== "compare" : view === "current" ? !["focus", "handoff", "draft", "task", "restore"].includes(select) :
            view !== "inputs" || !["active", "read", "initial", "directory"].includes(select))) ||
        ("excerpt" in query && (select !== "initial" || !excerptShape(query.excerpt))) ||
        (refs !== undefined && (!Array.isArray(refs) || !refs.length ||
            !refs.every(r => typeof r === "string" && r.length))) ||
        (view === "inputs" && (select === "read") !== !!refs) ||
        (view === "inputs" && "deliveryRef" in query && !isDigest(query.deliveryRef)) ||
        ("partId" in query && (select !== "read" || refs?.length !== 1 ||
            typeof query.partId !== "string" || !query.partId.trim())) ||
        (view === "history" && refs && (filter || round !== undefined)) ||
        (round !== undefined && (!Number.isSafeInteger(round) || round < 1)))
        return invalid;
    if (view === "memory") {
        const issue = memoryQueryIssue(query);
        if (issue)
            return { error: "invalid_argument",
                errorMessage: issue + (query.cursor !== undefined ? " Drop cursor when changing selectors." : ""),
                details: { retry: "change_parameters" } };
    }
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
        pending?.promptArtifact?.stateHash, pending?.promptArtifact?.inputDigest, pending?.attempt, pending?.phase,
    ])).digest("hex");
    if (query.snapshotRef && query.snapshotRef !== snapshotRef)
        return { error: "cursor_expired", errorMessage: "Work changed. Read current again before following its routes." };
    const delivery = query.deliveryRef && held && (live || view === "inputs") &&
        verifiedDelivery(held.promptArtifact ?? undefined);
    const projection = delivery && live && live.plan.deliveryRef === query.deliveryRef &&
        lineage?.session_id === live.sessionId && lineage.status === "running" &&
        isDeepStrictEqual(lineage.host_control, live.owner) &&
        live.plan.continuation?.fullDeliveryRef === delivery.deliveryRef ? live.plan : undefined;
    if (view === "inputs" && query.deliveryRef && !projection &&
        (!delivery || query.deliveryRef !== delivery.deliveryRef))
        return { error: "cursor_expired", errorMessage: "Read current again before requesting inputs from this snapshot." };
    const acceptance = history.views.find(v => v.operatorAcceptance)?.operatorAcceptance ??
        (sealed ? pending : held)?.operatorAcceptance;
    const initial = view === "inputs" && (select === "initial" || select === "directory")
        ? initialInput(loopId, acceptance) : undefined;
    const common = { ...(view === "delivery" ? { view: "explain", section: "delivery" } : { view }),
        loopId, branchId, snapshotRef, version: 3, scope: "visible_branch", rules: DELIVERY_RULES,
        ...(select ? { select } : {}),
        ...(initial && { initialRef: initial.ref, taskLength: initial.text.length }),
        purpose: view === "current" && select === "restore" ? "restore" : "read", event: "read" };
    const page = (rows, gaps) => readPage(common, query, rows, gaps, maxToolResultBytes);
    if (view === "delivery") {
        const all = [...history.rounds, ...(held ? [held] : [])];
        const candidates = round ? all.filter(r => r.round === round) : all;
        const target = query.deliveryRef ? candidates.find(r => (projection && r === held) || r.promptArtifact?.delivery?.deliveryRef === query.deliveryRef ||
            r.sources?.openingAcks?.some(a => a.plan.deliveryRef === query.deliveryRef)) : candidates.at(-1);
        const ack = target?.sources?.openingAcks?.find(a => a.plan.deliveryRef === query.deliveryRef);
        const plan = projection ?? ack?.plan ?? verifiedDelivery(target?.promptArtifact ?? undefined);
        if (!target || !plan || target.sources?.heldId !== plan.scope)
            return page([], [{ reason: "not_reconstructable" }]);
        const { items, ...metadata } = plan;
        const facts = { ...metadata, stage: ack ? "confirmed" : "compiled", round: target.round,
            attempt: ack?.attempt ?? target.attempt, ...(ack ? { instanceId: ack.instanceId } : {}) };
        const memoryId = query.memoryIds?.[0];
        if (memoryId) {
            const match = items.find(i => i.role === "memory" && i.ref === memoryId);
            if (match)
                return page([{ ...facts, item: match }]);
            // A confirmed opening can precede a later patch in the same attempt.
            // Never infer negative evidence from the replacement prompt.
            if (ack)
                return page([{ available: false }]);
            // Rebuild the *start* of that attempt, never include its later evaluation.
            const memory = replayLoopMemory(history, { until: target.round, heldDreams: target.dreams, held: target });
            const version = memory.versions.find(v => v.id === memoryId);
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
    if (view === "history" && select === "compare") {
        const result = compareSources(history, held, acceptance, query, sealed ? pending : null);
        return page(result.rows, result.gaps);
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
            const tool = toolLookup(history.rounds, held);
            for (const ref of wanted) {
                const row = tool(ref);
                if (row)
                    byRef.set(ref, toolView(ref, row, true));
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
        const tool = toolLookup(history.rounds, held);
        const result = page(queryMemory(history, held, query, ref => {
            const record = tool(ref);
            if (record)
                return toolView(ref, record);
            const o = lookup(ref);
            return o && observation(ref, o);
        }));
        // Add guidance only from a complete, visible directory row. Never displace
        // data, alter pagination or copy search filters into an exact read.
        const directory = query.section === undefined && !query.memoryIds;
        const first = Array.isArray(result.items) && result.items[0];
        if (directory && query.cursor === undefined && typeof first?.id === "string") {
            const hint = { readCurrentExample: { loopId, view, memoryIds: [first.id] } };
            const guided = { ...result, ...hint };
            if (pageBytes(guided) <= Math.min(LOOP_MEMORY_LIMITS.pageBytes, maxToolResultBytes ?? Infinity))
                return guided;
        }
        return result;
    }
    if (view === "inputs" && select === "initial") {
        if (!acceptance || !initial)
            return unavailable;
        if (!query.excerpt)
            return page([acceptance]);
        const text = excerptText(initial, query.excerpt);
        if (text === undefined)
            return initial.ref === query.excerpt.ref ? invalid : unavailable;
        return page([{ ...query.excerpt, text }]);
    }
    const inputs = visibleInputs(history, (sealed ? pending : held)?.sources);
    const prior = priorBranchRefs(history);
    if (view === "inputs") {
        if (select === "directory") {
            const plan = projection ?? verifiedDelivery(held?.promptArtifact ?? undefined);
            const directory = { ...common, sealed: !!sealed, compiledDeliveryRef: plan?.deliveryRef ?? null };
            return readPage(directory, query, inputDirectory(inputs, prior, plan), [], maxToolResultBytes);
        }
        if (refs) {
            const read = inputReader(inputs, prior, !!sealed);
            const rows = refs.map(ref => read(ref, query.partId));
            return rows.every(Boolean) ? page(rows) : unavailable;
        }
        if (select === "active")
            return page([{ ...workingInputs(inputs, prior).current, sealed: !!sealed }]);
        return page([{ ...resolveInputs(inputs, prior), sealed: !!sealed, inputs }]);
    }
    const identity = { status: terminal ? "stopped" : lineage?.status ?? "unknown",
        heldId: held?.sources.heldId ?? null, round: held?.round ?? last?.round ?? lineage?.current_round ?? 1,
        attempt: held?.attempt ?? null, committedThrough: last?.round ?? 0, inputCount: inputs.length };
    const handoff = () => held?.attempt === 1 && !held.restore && !history.pendingDirective
        ? directHandoff(last, held.round) : null;
    if (select === "handoff")
        return page([{ ...identity, handoff: handoff() }]);
    if (select === "draft") {
        // This is a projection of saved work only. No draft, delivery acknowledgement or new lease.
        if (!held)
            return page([{ ...identity, draft: null }]);
        // A saved patch can contain redundant operations or implicitly drop
        // watches on removal. Project the same effects as the Dream receipt.
        const touched = new Set();
        const registrations = new Set();
        const memory = replayLoopMemory(history, { until: held.round, heldDreams: held.dreams, held,
            observe({ view, kind, effect }) {
                if (view || kind !== "dream" || !effect)
                    return;
                for (const change of effect.changed ?? [])
                    touched.add(change.id);
                for (const id of effect.removed)
                    touched.add(id);
                for (const change of effect.registrations ?? [])
                    registrations.add(change.id);
            },
        });
        const retained = new Set(memory.watches.map(w => w.id));
        const unbound = [...registrations].filter(id => !retained.has(id));
        const present = new Set(memory.versions.map(v => v.id));
        const relevant = memory.versions.filter(v => touched.has(v.id) || v.revisit);
        const tools = toolLookup(history.rounds, held);
        const refs = new Set((held.sources.toolObservations ?? []).map(row => toolRef(held.sources, row)));
        for (const entry of relevant)
            for (const source of entry.sources)
                refs.add(source.ref);
        const materials = [...refs].flatMap(ref => {
            const material = tools(ref)?.record.material;
            return !material || material.kind === "excerpt" ? [] : [{
                    ref, availability: material.kind === "pointer" ? "recheck_provider" : "not_retained",
                    ...(material.kind === "pointer" && { lifetime: material.lifetime }),
                }];
        });
        const edits = relevant.map(v => ({
            id: v.id, title: v.title, versionRef: v.versionRef, editedHere: touched.has(v.id), expanded: v.expanded,
            ...inheritedLinks(v), ...(v.revisit && { mark: v.revisit, earlierText: v.revisit.textRef !== v.textRef }),
        }));
        return page([{ ...identity, draft: {
                    savedDreams: held.dreams.length, materials, entries: edits, removed: [...touched].filter(id => !present.has(id)),
                    expanded: memory.expanded, pendingOpening: memory.opening, pendingChanges: memory.changes ?? [],
                    registrations: memory.watches.map(({ id, memoryId, on, muted }) => ({
                        id, memoryId, on, muted, ...(registrations.has(id) && { changedHere: true }),
                    })),
                    ...(unbound.length && { unbound }),
                    displayGaps: held.promptArtifact?.delivery?.items.filter(i => i.gap).map(i => ({ ref: i.ref, gap: i.gap })),
                } }]);
    }
    if (select === "focus" && !held)
        return page([{ ...identity, work: null }]);
    const { current: resolved, plan } = planInputs(inputs, prior, held?.sources);
    if (select === "task") {
        const compiled = (sealed ? pending : held)?.compiled ?? last?.compiled;
        return acceptance ? page([{ ...identity, sealed: !!sealed,
                task: taskDeclaration(acceptance, plan, compiled?.planConstraints) }]) : unavailable;
    }
    const focus = operatorFocus(plan);
    const restore = { loopId, view: "current", select: "restore" };
    const memory = held && select !== "focus"
        ? replayLoopMemory(history, { until: held.round, heldDreams: held.dreams, held }) : null;
    if (!select) {
        // Ordinarily returned to both the model and the compact hook. No source
        // text, memory bodies, observation payloads or unbounded ref lists.
        if (!held || !memory)
            return page([{ ...identity, work: null }]);
        return page([{ ...identity, work: {
                    forOrientationOnly: true,
                    deliveryRef: held.promptArtifact?.delivery?.deliveryRef,
                    selected: focus.selected.length, updated: focus.updated.length, continuingParts: focus.continuingParts,
                    revalidationParts: focus.revalidationParts, unresolved: resolved.unresolved.length,
                    retired: plan?.retired.length ?? 0,
                    withdrawals: plan?.groups.input_changes?.filter(line => line.reason === "withdrawal").length ?? 0,
                    scoped: resolved.active.some(p => p.request || p.inactiveBy || p.scope === "reference"),
                    hardConstraints: uniqueNormalized(held.operatorAcceptance?.hard_constraints ?? []).length,
                    relay: !!held.promptArtifact?.currentUserInstruction &&
                        held.promptArtifact.currentUserInstruction !== held.operatorAcceptance?.task.trim(),
                    answers: held.operatorAssistanceRequestIds?.length ?? 0,
                    heldDreams: held.dreams.length, memoryEntries: memory.entries.length, pendingChanges: memory.pendingChanges,
                    markedForReview: memory.versions.filter(v => v.revisit).length, objectMatches: memory.matches.length,
                    retryPending: !!held.retryContext, restored: !!held.restore,
                    handoff: !!handoff(),
                    read: { restore, select: ["task", "focus", "handoff", "draft"], views: ["inputs", "memory", "history"] },
                } }]);
    }
    const unresolved = new Set(resolved.unresolved);
    const instruction = held?.promptArtifact?.currentUserInstruction;
    const constraints = new Set(uniqueNormalized(held?.operatorAcceptance?.hard_constraints ?? []));
    const location = held && {
        focus,
        context: { mode: held.promptArtifact?.contextMode, reason: held.promptArtifact?.contextReason,
            invocationStartRound: held.promptArtifact?.invocationStartRound },
        changes: boundaryChanges(held.sources, last?.evidencePosture),
        planConstraints: held.compiled?.planConstraints.filter(c => !constraints.has(c)) ?? [],
        ...(instruction && instruction !== held.operatorAcceptance?.task.trim()
            ? { instruction: { origin: "unverified_relay", text: instruction } } : {}),
        deliveryRef: held.promptArtifact?.delivery?.deliveryRef,
    };
    if (select === "focus" && held) {
        // Orientation only. Never replay the memory fold or consume an opening.
        return page([{ ...identity, work: { ...location,
                    forOrientationOnly: true,
                    hardConstraints: [...constraints],
                    ...orientation(plan),
                    unresolved: resolved.unresolved,
                    retryPending: !!held.retryContext,
                    restored: !!held.restore,
                    read: {
                        restore,
                        initial: { loopId, view: "inputs", select: "initial" },
                        directory: { loopId, view: "inputs", select: "directory" },
                        active: { loopId, view: "inputs", select: "active" },
                    },
                } }]);
    }
    const before = held ? observations(held.sources, held.beforeEvidence) : [];
    const work = held && memory ? {
        ...location, restore: held.restore, acceptance: held.operatorAcceptance,
        retry: held.retryContext,
        assistance: resolveOperatorAssistance(history.entries, held.operatorAssistanceRequestIds ?? [], undefined, { loopId, round: held.round }),
        heldDreams: held.dreams.length, memory: memoryDisplay(memory).text,
        unresolvedInputs: inputs.filter(i => unresolved.has(i.localRef)),
        withdrawals: inputs.filter(i => i.relation.kind === "withdraw" && !unresolved.has(i.localRef)),
        pendingOpening: memory.opening, lastObservation: last?.evidencePosture,
        confirmedOpenings: held.sources.openingAcks?.map(({ plan }) => ({
            deliveryRef: plan.deliveryRef, items: plan.items.filter(i => i.reasons.includes("opening")),
        })),
        read: ["inputs", "memory", "history", "explain/delivery"],
    } : undefined;
    return page([{ work, ...identity, ...resolved, observations: before }]);
}
//# sourceMappingURL=source-views.js.map