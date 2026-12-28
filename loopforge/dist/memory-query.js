import { memoryFrame } from "./loop-memory.js";
import { splitsPair } from "./initial-input.js";
export const memorySelectors = ["memoryId", "memoryIds", "literal", "includeMatches", "idPrefix", "versionRef",
    "textRef", "section", "watchId", "sourceRef", "objectRef", "on"];
/** Validate before replay. Diagnostics describe valid selectors without
 * echoing arbitrary input or implying that a requested ID exists. */
export function memoryQueryIssue(q) {
    const keys = Object.keys(q).filter(k => !["pageSize", "cursor", "section", "includeMatches"].includes(k));
    const only = (...allowed) => keys.every(k => allowed.includes(k));
    const name = (s) => typeof s === "string" && s.length > 0;
    if ("includeMatches" in q && (typeof q.includeMatches !== "boolean" || !name(q.literal) ||
        (q.section !== undefined && q.section !== "directory")))
        return "Use boolean includeMatches only with literal in the memory directory.";
    if (Object.entries(q).some(([k, v]) => !["cursor", "pageSize", "memoryIds", "includeMatches"].includes(k) && !name(v)))
        return "Use non-empty strings for memory selectors other than memoryIds and includeMatches.";
    if ("memoryIds" in q && (!Array.isArray(q.memoryIds) || !q.memoryIds.length || !q.memoryIds.every(name)))
        return "Use a non-empty array of non-empty IDs for memoryIds.";
    switch (q.section) {
        case "revisions":
            if (q.memoryId && only("memoryId", "textRef"))
                return;
            return "Use section=revisions with one memoryId and optional textRef. For one version use memoryId + versionRef without section.";
        case "links":
            if (keys.length === 1 && only("memoryId", "objectRef", "sourceRef"))
                return;
            return "Use section=links with exactly one of memoryId, objectRef or sourceRef.";
        case "revisit":
        case "matches":
            if (!keys.length)
                return;
            return "Use section=" + q.section + " without filters.";
        case "changes":
            if (only("watchId") || (only("sourceRef", "on") && q.sourceRef &&
                (q.on === "revision" || q.on === "addition")))
                return;
            return "Use section=changes alone, with watchId, or with sourceRef and on=revision or addition.";
        case "directory":
        case "all":
            if (q.memoryId && only("memoryId"))
                return `section=${q.section} cannot select one memoryId. Keep memoryId and omit section for current text, or set section=revisions for its history.`;
            if (q.memoryIds && only("memoryIds"))
                return "Omit section to read current texts in memoryIds order.";
            if (keys.length <= 1 && only("literal", "idPrefix"))
                return;
            return "Use section=directory or section=all with at most one filter, literal or idPrefix. Omit section and filters for exact IDs.";
        case undefined:
            if (q.memoryId && only("memoryId", "versionRef"))
                return;
            if (keys.length <= 1 && only("memoryIds", "literal", "idPrefix"))
                return;
            if (q.textRef)
                return "Use textRef with section=revisions and one memoryId.";
            if (q.versionRef)
                return "Use versionRef with one memoryId and no other selectors.";
            return "Choose one of memoryId, memoryIds, literal or idPrefix. Use section for revisions, links, changes, revisit or matches.";
        default: return "For memory omit section or use directory, all, revisions, links, changes, revisit or matches.";
    }
}
/** Prefer an already visible field. Only an explicit request can expose body text. */
function literalMatch(v, text, literal, preview) {
    const fields = { id: v.id, title: v.title, text };
    for (const matchedField of ["id", "title", "text"]) {
        const value = fields[matchedField];
        if (!value)
            continue;
        const at = value.indexOf(literal);
        if (at < 0)
            continue;
        if (!preview)
            return true;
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
        if ((q.memoryId && id !== q.memoryId) || (wanted && !wanted.has(id)))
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
        const citations = view.versions.flatMap(v => v.sources.filter(s => !q.objectRef && (!q.memoryId || v.id === q.memoryId) && (!q.sourceRef || s.ref === q.sourceRef))
            .map(s => ({ kind: "citation", memoryId: v.id, ...s,
            ...(s.selectedFor !== v.textRef && { selectedForEarlierText: true }) })));
        const registrations = view.watches.filter(w => (!q.memoryId || w.memoryId === q.memoryId) &&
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
    if (q.memoryId || q.memoryIds) {
        return (q.memoryIds ?? [q.memoryId]).map(id => {
            const r = latest.get(id);
            return r ? item(r) : { id, ...unavailable };
        });
    }
    const rows = [];
    for (const e of view.entries) {
        if (q.idPrefix && !e.id.startsWith(q.idPrefix))
            continue;
        const v = current.get(e.id);
        const match = !q.literal || literalMatch(v, e.text, q.literal, q.includeMatches);
        if (!match)
            continue;
        const r = latest.get(v.id);
        rows.push(q.section === "all" ? item(r) :
            { id: v.id, title: v.title, round: e.round, ...(v.revisit && { revisit: v.revisit }),
                expanded: v.expanded, versionRef: v.versionRef, held: r.held, ...(match !== true && match) });
    }
    return rows;
}
//# sourceMappingURL=memory-query.js.map