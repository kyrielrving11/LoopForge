import { excerptText } from "./initial-input.js";
import { createHash } from "node:crypto";
import { MemorySources } from "./memory-sources.js";
import { parseMemoryPatch } from "./memory-patch.js";
/** Used on an isolated replay or a disposable candidate. No state escapes a
 * failed operation. Historical revisions are collected only on demand. */
export class MemoryState {
    catalog;
    entries = new Map();
    versions = new Map();
    watches = new Map();
    expanded = new Set();
    next = new Set();
    opening;
    chars = 0;
    /** Scope is evaluated at each operation and again at read time. */
    pending(round, changes) {
        const opening = this.opening;
        if (!opening || opening.request !== this.catalog.epoch ||
            (opening.scope !== "request" && opening.round !== round))
            return;
        const refs = opening.items.some(i => i.kind === "change")
            ? new Set((changes ?? this.changes()).map(c => c.through)) : undefined;
        const items = opening.items.filter(item => item.kind === "input"
            ? this.catalog.hasInputPart(item.ref, item.partId)
            : item.kind !== "change" || refs.has(item.ref));
        return items.length ? { ...opening, items } : undefined;
    }
    consume(source) {
        if (this.opening?.source !== source)
            throw new Error("loop_memory_invalid: opening source mismatch");
        this.opening = undefined;
    }
    changes() {
        return [...this.watches.values()].flatMap(w => w.muted ? [] :
            this.catalog.pending(w).map(row => ({ ...row, memoryId: w.memoryId, watchId: w.id, from: w.ref })));
    }
    get size() { return this.entries.size; }
    constructor(catalog = new MemorySources(), base) {
        this.catalog = catalog;
        if (!base)
            return;
        for (const e of base.entries)
            this.entries.set(e.id, e);
        for (const v of base.versions)
            this.versions.set(v.id, v);
        for (const w of base.watches)
            this.watches.set(w.id, w);
        this.expanded = new Set(base.expanded);
        this.next = new Set(base.showNext);
        this.chars = base.chars;
        this.opening = base.opening;
    }
    apply(raw, options, at, onRevision) {
        const { patch, issues } = parseMemoryPatch(raw);
        if (!patch)
            return { issues };
        const issue = (path, code, detail) => issues.push({ path: "memory_patch." + path, code, detail });
        if (!options.allowRemove) {
            for (const field of Object.keys(patch)) {
                if (field !== "upsert")
                    issue(field, field === "remove" ? "remove_not_allowed"
                        : "invalid_relation", "a recovery patch may only upsert");
            }
        }
        if (patch.show_next && !options.continuing)
            issue("show_next", "invalid_relation", "requires a continuing evaluation");
        const classification = {
            addedIds: [], rewrittenIds: [], noOpUpsertIds: [], upsertedIds: [],
            removedIds: patch.remove ?? [],
        };
        const { round, prefix } = at;
        const oldOpening = this.pending(round);
        this.opening = options.allowRemove ? oldOpening : undefined;
        if (!options.allowRemove) {
            // A rollback directive cuts successor display and request continuity,
            // even when the redo happens to reuse the same numeric round.
            this.catalog.resetRequest();
            for (const id of this.next) {
                const { showRound, ...version } = this.versions.get(id);
                this.versions.set(id, version);
            }
            this.next.clear();
        }
        const invalidated = new Set([...(patch.shelve ?? []), ...(patch.remove ?? [])]);
        const removed = new Set(patch.remove);
        const changed = new Set();
        const registrations = new Set();
        const position = (id) => prefix + "/" + id;
        const save = (version) => {
            this.versions.set(version.id, version);
            changed.add(version.id);
        };
        let sourceHint = " Use a localRef from view=inputs, an observation ref from view=history " +
            "or a versionRef from view=memory. Keep file paths in the entry text.";
        for (const [i, e] of (patch.upsert ?? []).entries()) {
            const { id, text } = e;
            const old = this.entries.get(id);
            const prior = this.versions.get(id);
            const ref = position(id);
            const title = e.title === undefined ? prior?.title ?? null : e.title;
            const edited = old?.text !== text;
            if (!old)
                classification.addedIds.push(id);
            else if (edited)
                classification.rewrittenIds.push(id);
            else
                classification.noOpUpsertIds.push(id);
            if (edited)
                classification.upsertedIds.push(id);
            const previous = prior?.sources ?? [];
            const priorByRef = new Map(previous.map(s => [s.ref, s]));
            const sources = e.sources?.map((source, index) => {
                if (!this.catalog.refs.has(source)) {
                    issue(`upsert[${i}].sources[${index}]`, "invalid_relation", "Source unavailable here." + sourceHint);
                    sourceHint = ""; // One correction per patch, one path per rejected reference.
                }
                const link = priorByRef.get(source);
                if (!edited && link && link.selectedFor === prior?.textRef)
                    return link;
                return { ref: source, first: link?.first ?? ref, selected: ref, selectedFor: edited ? ref : prior.textRef };
            }) ?? previous;
            const relinked = JSON.stringify(sources) !== JSON.stringify(previous);
            if (!edited && prior && title === prior.title && !relinked)
                continue;
            invalidated.add(id);
            const textRef = edited ? ref : prior.textRef;
            this.chars += text.length - (old?.text.length ?? 0);
            this.entries.set(id, { id, text, round: edited ? round : old.round });
            this.next.delete(id);
            save({ id, lifetime: prior?.lifetime ?? ref, versionRef: ref, textRef, title,
                ...(prior?.revisit && { revisit: prior.revisit }),
                titleRef: prior && title === prior.title ? prior.titleRef : ref,
                sources, sourcesRef: prior && !relinked ? prior.sourcesRef : ref,
                expanded: prior?.expanded ?? false, visibilityRef: prior?.visibilityRef ?? ref });
        }
        for (const op of ["expand", "shelve"]) {
            const expanded = op === "expand";
            for (const id of patch[op] ?? []) {
                const prior = this.versions.get(id);
                if (!prior) {
                    issue(op, "unknown_id", "missing entry " + id);
                    continue;
                }
                if (prior.expanded === expanded && prior.showRound !== round)
                    continue;
                const { showRound, ...rest } = prior;
                this.next.delete(id);
                if (expanded)
                    this.expanded.add(id);
                else
                    this.expanded.delete(id);
                save({ ...rest, expanded, versionRef: position(id), visibilityRef: position(id) });
            }
        }
        const exists = (id) => this.entries.has(id) && !removed.has(id);
        for (const [i, op] of (patch.watch ?? []).entries()) {
            const { id } = op;
            const prior = this.watches.get(id);
            const path = `watch[${i}]`;
            const reject = (detail) => issue(path, "invalid_relation", detail);
            const changedAt = prefix + "/watch/" + i;
            let watch;
            if (op.op === "bind") {
                if (prior) {
                    if (prior.memoryId !== op.memoryId || prior.on !== op.on || prior.ref !== op.ref)
                        reject("watch ID is already bound");
                    continue;
                }
                if (!exists(op.memoryId) || !this.catalog.trusted.has(op.ref)) {
                    reject("requires a current entry and a trusted input reference");
                    continue;
                }
                watch = { id, memoryId: op.memoryId, on: op.on, ref: op.ref, muted: false,
                    boundAt: changedAt, changedAt, ...(op.on === "object" ? { encounterAfter: this.catalog.latest } : {}) };
            }
            else if (!prior) {
                reject("unknown watch");
                continue;
            }
            else if (op.op === "transfer") {
                if (!exists(op.to)) {
                    reject("missing destination");
                    continue;
                }
                if (prior.memoryId === op.to)
                    continue;
                watch = { ...prior, memoryId: op.to, changedAt };
            }
            else if (op.op === "seen") {
                const rows = this.catalog.changes(prior);
                const index = rows.findIndex(r => r.through === op.through);
                const row = rows[index];
                if (row && row.ref === prior.seenRef)
                    continue;
                if (!row || index < rows.findIndex(r => r.ref === prior.seenRef)) {
                    reject("use a covered forward position from this watch's changes");
                    continue;
                }
                watch = { ...prior, seenRef: row.ref, changedAt };
            }
            else if (op.op !== "unbind") {
                const muted = op.op === "mute";
                if (prior.muted === muted)
                    continue;
                watch = { ...prior, muted, changedAt, ...(!muted && prior.on === "object"
                        ? { encounterAfter: this.catalog.latest } : {}) };
            }
            if (watch)
                this.watches.set(id, watch);
            else
                this.watches.delete(id);
            registrations.add(id);
        }
        for (const [id, w] of this.watches) {
            if (removed.has(w.memoryId)) {
                this.watches.delete(id);
                registrations.add(id);
            }
        }
        for (const id of removed) {
            const entry = this.entries.get(id);
            if (!entry) {
                issue("remove", "unknown_id", "missing entry " + id);
                continue;
            }
            onRevision?.({ position: position(id), round, held: at.held,
                entry, version: this.versions.get(id), removed: true });
            this.chars -= entry.text.length;
            this.entries.delete(id);
            this.versions.delete(id);
            this.expanded.delete(id);
            this.next.delete(id);
        }
        const cleared = new Set();
        for (const [i, { memoryId, op }] of (patch.revisit ?? []).entries()) {
            const entry = this.versions.get(memoryId);
            if (!entry) {
                issue("revisit[" + i + "]", "unavailable", "mark or clear an existing entry");
                continue;
            }
            const { revisit, ...rest } = entry;
            if (op === "clear" ? !revisit : revisit?.textRef === rest.textRef)
                continue;
            const versionRef = position(memoryId);
            if (op === "clear")
                cleared.add(memoryId);
            save({ ...rest, versionRef, ...(op === "mark" && {
                    revisit: { markedAt: versionRef, textRef: rest.textRef },
                }) });
        }
        for (const id of patch.show_next ?? []) {
            const v = this.versions.get(id);
            if (!v || v.expanded) {
                issue("show_next", "invalid_relation", "requires a shelved entry");
                continue;
            }
            this.next.delete(id);
            this.next.add(id);
            save({ ...v, versionRef: position(id), showRound: round + 1, visibilityRef: position(id) });
        }
        if (this.opening) {
            const items = this.opening.items.filter(i => i.kind !== "memory" || !invalidated.has(i.ref))
                .map(i => i.kind === "memory" && changed.has(i.ref)
                ? { ...i, version: this.versions.get(i.ref).versionRef } : i);
            this.opening = items.length ? { ...this.opening, items } : undefined;
        }
        if (patch.opening === null)
            this.opening = undefined;
        if (patch.opening) {
            const { scope } = patch.opening;
            if ((scope === "held" && !at.dream) || (scope === "successor" && !options.continuing))
                issue("opening.scope", "invalid_relation", "held requires Dream, successor requires continue");
            if (scope === "request" && !this.catalog.request)
                issue("opening.scope", "unavailable", "request requires a current trusted request identity");
            const changes = new Set(this.changes().map(c => c.through));
            const items = patch.opening.items.map((i, index) => {
                if (i.kind === "initial") {
                    if (excerptText(this.catalog.initial, i.excerpt) === undefined)
                        issue("opening.items[" + index + "]", "unavailable", "Use a valid initial task excerpt on this loop");
                    return { kind: i.kind, ...i.excerpt, version: i.excerpt.ref };
                }
                const ref = i.kind === "memory" ? i.memoryId : i.ref;
                if (i.kind === "input") {
                    if (!this.catalog.hasInputPart(ref, i.partId))
                        issue("opening.items[" + index + "]", "unavailable", "Use a surviving localRef and partId from view=inputs select=active on this branch");
                    return { kind: i.kind, ref, partId: i.partId, version: ref };
                }
                const version = i.kind === "memory" ? this.versions.get(ref)?.versionRef
                    : i.kind === "change" ? changes.has(ref) && ref
                        : ["before", "after", "tool"].includes(this.catalog.refs.get(ref) ?? "") && ref;
                if (!version)
                    issue("opening.items[" + index + "]", "unavailable", "reference unavailable at this position");
                return { kind: i.kind, ref, version: version || "" };
            });
            this.opening = { source: prefix + "/opening", scope, items,
                round: scope === "successor" ? round + 1 : round,
                ...(this.catalog.epoch ? { request: this.catalog.epoch } : {}) };
        }
        if (issues.length)
            return { issues };
        for (const id of changed) {
            const version = this.versions.get(id);
            this.catalog.refs.set(version.versionRef, "memory");
            onRevision?.({ position: version.versionRef, round, held: at.held,
                entry: this.entries.get(id), version, removed: false });
        }
        const openingChanged = oldOpening?.source !== this.opening?.source ||
            oldOpening?.items.length !== this.opening?.items.length;
        const detailed = at.held || patch.revisit || patch.expand || patch.shelve || patch.show_next ||
            patch.upsert?.some(e => e.sources || e.title !== undefined);
        // A submission can move a review mark onto earlier text without
        // explicitly touching revisit. Keep unrelated bare edits compact.
        const reported = [...changed].filter(id => detailed || this.versions.get(id).revisit);
        const effect = !changed.size && !removed.size && !registrations.size && !openingChanged ? null : {
            ...(openingChanged ? { opening: this.opening
                    ? { scope: this.opening.scope, count: this.opening.items.length } : null } : {}),
            upserted: classification.upsertedIds, removed: classification.removedIds,
            entries_after: this.size, chars_after: this.chars,
            ...(reported.length ? {
                changed: reported.map(id => {
                    const { versionRef, expanded, showRound, revisit, textRef } = this.versions.get(id);
                    const mark = revisit ? (revisit.textRef === textRef ? "marked" : "earlier_text")
                        : cleared.has(id) ? "cleared" : undefined;
                    return { id, versionRef, expanded, ...(showRound ? { showRound } : {}),
                        ...(mark && { revisit: mark }) };
                }),
            } : {}),
            ...(registrations.size ? { registrations: [...registrations].map(id => this.watches.get(id) ?? { id, unbound: true }) } : {}),
        };
        return { patch, issues, classification, effect };
    }
    view(round, heldId) {
        const showNext = [...this.next].filter(id => this.versions.get(id)?.showRound === round);
        const matches = new Map();
        const changes = this.changes();
        const opening = this.pending(round, changes);
        for (const w of this.watches.values()) {
            if (w.muted)
                continue;
            if (this.catalog.encounters(w, heldId).length) {
                const group = matches.get(w.memoryId) ?? [];
                group.push(w.id);
                matches.set(w.memoryId, group);
            }
        }
        const data = { entries: [...this.entries.values()], versions: [...this.versions.values()],
            watches: [...this.watches.values()], expanded: [...this.expanded], showNext,
            matches: [...matches].map(([memoryId, watchIds]) => ({ memoryId, watchIds })),
            ...(changes.length ? { changes } : {}), ...(opening ? { opening } : {}),
            pendingChanges: changes.length, chars: this.chars };
        return { ...data, hash: createHash("sha256").update(JSON.stringify(data)).digest("hex") };
    }
}
//# sourceMappingURL=memory-fold.js.map