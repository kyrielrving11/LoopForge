import { memoryFrame } from "./loop-memory.js";
import { splitsPair } from "./initial-input.js";
export const memorySelectors = ["memoryIds", "search", "versionRef", "textRef", "section",
    "watchId", "sourceRef", "objectRef", "on"];
/** One selector for both single and ordered batch reads. Check before replay. */
export function memoryQueryIssue(q) {
    const keys = Object.keys(q).filter(k => !["pageSize", "cursor", "section"].includes(k));
    const only = (...allowed) => keys.every(k => allowed.includes(k));
    const name = (s) => typeof s === "string" && s.length > 0;
    if ("memoryIds" in q && (!Array.isArray(q.memoryIds) || !q.memoryIds.length || !q.memoryIds.every(name)))
        return "Use a non-empty array of non-empty IDs for memoryIds.";
    if (keys.some(k => k !== "memoryIds" && !name(q[k])))
        return "Use non-empty strings for memory selectors other than memoryIds.";
    const single = q.memoryIds?.length === 1;
    switch (q.section) {
        case "revisions":
            if (single && only("memoryIds", "textRef"))
                return;
            return "Use section=revisions with one ID in memoryIds and optional textRef.";
        case "links":
            if (keys.length === 1 && (single || only("objectRef", "sourceRef")))
                return;
            return "Use section=links with exactly one memory ID, objectRef or sourceRef.";
        case "all":
        case "revisit":
        case "matches":
            if (!keys.length)
                return;
            if (q.memoryIds)
                return "Keep memoryIds and omit section for current text, or use section=revisions for one ID.";
            return "Use section=" + q.section + " without filters.";
        case "changes":
            if (only("watchId") || (only("sourceRef", "on") && q.sourceRef &&
                (q.on === "revision" || q.on === "addition")))
                return;
            return "Use section=changes alone, with watchId, or with sourceRef and on=revision or addition.";
        case undefined:
            if (q.versionRef)
                return single && only("memoryIds", "versionRef") ? undefined :
                    "Use versionRef with one ID in memoryIds and no other selectors.";
            if (q.textRef)
                return "Use textRef with section=revisions and one ID in memoryIds.";
            if (keys.length <= 1 && only("memoryIds", "search"))
                return;
            return "Choose memoryIds for current text or search for matching excerpts.";
        default: return "Omit section for the directory or use all, revisions, links, changes, revisit or matches.";
    }
}
/** Prefer an already visible field. Only an explicit search exposes an excerpt. */
function literalMatch(v, text, literal) {
    const fields = { id: v.id, title: v.title, text };
    for (const matchedField of ["id", "title", "text"]) {
        const value = fields[matchedField];
        if (!value)
            continue;
        const at = value.indexOf(literal);
        if (at < 0)
            continue;
        let start = Math.max(0, at - 48);
        if (splitsPair(value, start))
            start--;
        let end = Math.min(value.length, at + literal.length + 48, start + 160);
        if (splitsPair(value, end))
            end--;
        return { matchedField, excerpt: value.slice(start, end), range: [start, end] };
    }
    return false;
}
/** Reference selection and review marks can age independently. */
export function inheritedLinks(v) {
    const inheritedSources = v.sources.filter(s => s.selectedFor !== v.textRef).map(s => s.ref);
    return inheritedSources.length ? { inheritedSources } : {};
}
/** Build every result from one fold. Citations are one-hop references,
 * including citations of other author statements. No recursive expansion. */
export function queryMemory(history, held, q, observation) {
    // Fold the complete visible branch but retain only rows this read needs.
    // Directory/current queries need one live position per ID, never its entire edit history.
    const revisions = [];
    const latest = new Map();
    const wanted = q.memoryIds && new Set(q.memoryIds);
    const metadataOnly = q.section === "revisit" || q.section === "matches" || q.section === "changes" || q.section === "links";
    function collect(r) {
        const id = r.entry.id;
        if (wanted && !wanted.has(id))
            return;
        if (q.section === "revisions") {
            if (!q.textRef || r.version.textRef === q.textRef)
                revisions.push(r);
        }
        else if (q.versionRef) {
            if (r.position === q.versionRef)
                revisions.push(r);
        }
        else if (r.removed)
            latest.delete(id);
        else
            latest.set(id, r);
    }
    const frame = memoryFrame(history, { onRevision: metadataOnly ? undefined : collect, ...(held
            ? { until: held.round, heldDreams: held.dreams, held } : {}) });
    const { catalog } = frame.state;
    const view = frame.state.view(frame.round, held?.sources.heldId);
    const planned = held?.promptArtifact?.delivery;
    const shown = new Set(planned ? planned.items.filter(i => i.role === "memory" && i.form === "body")
        .map(i => i.ref) : []);
    const current = new Map(view.versions.map(v => [v.id, v]));
    const showNext = new Set(view.showNext);
    const watches = new Map(view.watches.map(w => [w.id, w]));
    const unavailable = { available: false };
    function item(r) {
        const { version: v } = r;
        const isCurrent = current.get(v.id)?.versionRef === r.position;
        return { ...r, available: true, current: isCurrent,
            ...(isCurrent ? { shown: shown.has(v.id), showNext: showNext.has(v.id) } : {}),
            basis: v.sources.map(link => {
                const kind = catalog.refs.get(link.ref);
                const source = kind === "initial" ? { ref: link.ref, kind, read: { view: "inputs", select: "initial" } }
                    : kind === "memory" || kind === "input" ? { ref: link.ref, kind }
                        : observation(link.ref) ?? { ref: link.ref, available: false };
                return link.selectedFor === v.textRef ? source : { ...source, selectedForEarlierText: true };
            }) };
    }
    if (q.section === "revisions") {
        return revisions.map(item);
    }
    if (q.section === "links") {
        const citations = view.versions.flatMap(v => v.sources.filter(s => !q.objectRef && (!wanted || wanted.has(v.id)) && (!q.sourceRef || s.ref === q.sourceRef))
            .map(s => ({ kind: "citation", memoryId: v.id, ...s,
            ...(s.selectedFor !== v.textRef && { selectedForEarlierText: true }) })));
        const registrations = view.watches.filter(w => (!wanted || wanted.has(w.memoryId)) &&
            (!q.sourceRef || w.ref === q.sourceRef) && (!q.objectRef || (w.on === "object" && w.ref === q.objectRef)));
        return [...citations, ...registrations.map(w => ({ kind: "watch", ...w }))];
    }
    if (q.section === "revisit") {
        const matches = new Map(view.matches.map(m => [m.memoryId, m.watchIds]));
        const changes = new Map();
        for (const c of view.changes ?? []) {
            const rows = changes.get(c.watchId) ?? [];
            rows.push(c);
            changes.set(c.watchId, rows);
        }
        const registrations = new Map();
        for (const w of view.watches) {
            const ids = registrations.get(w.memoryId) ?? [];
            ids.push(w.id);
            registrations.set(w.memoryId, ids);
        }
        return view.versions.flatMap(v => v.revisit ? [{
                id: v.id, title: v.title, versionRef: v.versionRef, textRef: v.textRef,
                mark: v.revisit, earlierText: v.revisit.textRef !== v.textRef,
                sources: v.sources.map(s => s.ref), ...inheritedLinks(v), matches: matches.get(v.id) ?? [],
                watches: (registrations.get(v.id) ?? []).map(id => ({ id, muted: watches.get(id).muted,
                    changes: changes.get(id) ?? [] })),
            }] : []);
    }
    if (q.section === "matches") {
        return view.matches.map(m => ({ ...m, encounters: m.watchIds.map(id => ({ watchId: id, refs: catalog.encounters(watches.get(id), held?.sources.heldId) })) }));
    }
    if (q.section === "changes") {
        if (q.sourceRef && !catalog.trusted.has(q.sourceRef))
            return [unavailable];
        if (q.watchId && !watches.has(q.watchId))
            return [unavailable];
        const selected = q.sourceRef
            ? [{ id: "", memoryId: "", ref: q.sourceRef, on: q.on, boundAt: "", changedAt: "", muted: false }]
            : view.watches.filter(w => !q.watchId || w.id === q.watchId);
        return selected.flatMap(w => catalog.pending(w).map(({ through, ...row }) => ({
            ...row, on: w.on, from: w.ref, ...(q.sourceRef ? {} :
                { watchId: w.id, memoryId: w.memoryId, muted: w.muted, through }),
        })));
    }
    if (q.versionRef) {
        return [revisions.length ? item(revisions[0]) : unavailable];
    }
    // Keep ordinary reads small. The version reference opens the full row
    // with citation details, display state and exact edit positions.
    function summary(r) {
        const v = r.version;
        return { id: v.id, round: r.entry.round, versionRef: v.versionRef,
            ...(v.title && { title: v.title }), ...(r.held && { held: true }),
            ...(v.revisit && { revisit: v.revisit.textRef === v.textRef ? "marked" : "earlier_text" }) };
    }
    function body(r) {
        const { sources } = r.version;
        return { ...summary(r), text: r.entry.text,
            ...(sources.length && { sources: sources.map(s => s.ref), ...inheritedLinks(r.version) }) };
    }
    if (q.memoryIds)
        return q.memoryIds.map(id => {
            const row = latest.get(id);
            return row ? body(row) : { id, available: false };
        });
    const rows = [];
    for (const e of view.entries) {
        const r = latest.get(e.id);
        if (q.section === "all")
            rows.push(body(r));
        else if (!q.search)
            rows.push(summary(r));
        else {
            const match = literalMatch(r.version, e.text, q.search);
            if (match)
                rows.push({ ...summary(r), ...match });
        }
    }
    return rows;
}
//# sourceMappingURL=memory-query.js.map