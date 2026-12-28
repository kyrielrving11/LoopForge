import { toolRef } from "./tool-observations.js";
import { initialInput } from "./initial-input.js";
import { beforeRef, inputResolver } from "./round-sources.js";
function key(k) {
    return JSON.stringify([k.source, k.messageId, k.revision]);
}
function inRequest(a, b) {
    return !!a.sourceKey && !!b.sourceKey && a.sourceKey.source === b.sourceKey.source &&
        a.requestId === b.requestId;
}
/** An ephemeral index of already encountered, branch-visible positions.
 * Never includes future inputs, future command results or external stores. */
export class MemorySources {
    initial;
    refs = new Map();
    trusted = new Map();
    resolution = inputResolver();
    named;
    offsets = new Map();
    /** A request epoch never revives after a switch, even when IDs recur. */
    request;
    epoch;
    requestKey;
    prior;
    observations = new Set();
    toolOffsets = new Map();
    /** A same-number redo has no current request until a new trusted
     * input is anchored. Old identities remain available for exact edits. */
    resetRequest() {
        this.request = this.requestKey = this.epoch = undefined;
        this.prior = new Set(this.trusted.keys());
        this.named = undefined;
    }
    /** Index only surviving named parts at the current fold position. */
    hasInputPart(ref, partId) {
        if (!this.named) {
            this.named = new Map();
            for (const p of this.resolution.active) {
                if (!p.partId || this.prior?.has(p.localRef))
                    continue;
                const names = this.named.get(p.localRef) ?? new Set();
                names.add(p.partId);
                this.named.set(p.localRef, names);
            }
        }
        return this.named.get(ref)?.has(partId) === true;
    }
    /** A reservation and a request-scoped opening require the same identity. */
    currentRequest() {
        const input = this.request ? this.trusted.get(this.request) : undefined;
        return input?.sourceKey && input.requestId
            ? { source: input.sourceKey.source, requestId: input.requestId } : null;
    }
    expose(scope, count, dreams = Infinity) {
        if (!this.initial) {
            this.initial = initialInput(scope.loopId, scope.operatorAcceptance);
            if (this.initial)
                this.refs.set(this.initial.ref, "initial");
        }
        const s = scope.sources;
        if (!s)
            return;
        if (!this.observations.has(s.heldId)) {
            this.observations.add(s.heldId);
            const n = scope.beforeCount ?? scope.beforeEvidence?.length ?? 0;
            for (let i = 0; i < n; i++)
                this.refs.set(beforeRef(s, i), "before");
        }
        if (s.toolObservations) {
            let i = this.toolOffsets.get(s.heldId) ?? 0;
            while (i < s.toolObservations.length) {
                const row = s.toolObservations[i];
                if (row.afterDreams > dreams || row.afterInputs > count)
                    break;
                this.refs.set(toolRef(s, row), "tool");
                i++;
            }
            this.toolOffsets.set(s.heldId, i);
        }
        const offset = this.offsets.get(s.heldId) ?? 0;
        if (!Number.isSafeInteger(count) || count < offset || count > s.inputs.length)
            throw new Error("loop_memory_invalid: invalid input position");
        if (count > offset)
            this.named = undefined;
        for (let i = offset; i < count; i++) {
            const input = s.inputs[i];
            this.refs.set(input.localRef, "input");
            // Use the very same part resolution as work prompts and original
            // reads. A dangling replacement or a fully withdrawn request cannot
            // establish continuity merely by repeating an earlier request ID.
            const resolved = this.resolution.add(input);
            const active = resolved && (input.relation.kind !== "withdraw" ||
                this.resolution.active.some(p => !this.prior?.has(p.localRef) &&
                    inRequest(input, this.trusted.get(p.localRef))));
            const current = active && input.sourceKey
                ? JSON.stringify([input.sourceKey.source, input.requestId]) : undefined;
            if (!current || this.requestKey !== current)
                this.epoch = input.localRef;
            this.requestKey = current;
            this.request = current ? this.epoch : undefined;
            if (input.origin !== "operator" || !input.sourceKey)
                continue;
            this.trusted.set(input.localRef, input);
        }
        this.offsets.set(s.heldId, count);
    }
    /** Order is local receipt order only. An explicit replacement may itself
     * be replaced under a new message ID. No interpretation of revision names. */
    changes(sourceRef) {
        const start = this.trusted.get(sourceRef);
        if (!start?.sourceKey)
            return;
        const known = new Set([key(start.sourceKey)]);
        const lineage = new Set([start.sourceKey.messageId]);
        const seen = new Set();
        const rows = [];
        let active = false;
        for (const item of this.trusted.values()) {
            if (!inRequest(start, item))
                continue;
            const message = item.sourceKey.messageId;
            const first = !seen.has(message);
            seen.add(message);
            if (item === start) {
                active = true;
                continue;
            }
            if (!active)
                continue;
            const r = item.relation;
            const edit = r.kind === "replace" || r.kind === "withdraw";
            const linked = edit && known.has(key(r.target));
            if (linked || lineage.has(message)) {
                known.add(key(item.sourceKey));
                lineage.add(message);
                rows.push({ ref: item.localRef, change: linked ? r.kind : "revision" });
            }
            else if (first && !edit) {
                rows.push({ ref: item.localRef, change: "addition" });
            }
        }
        return rows;
    }
}
//# sourceMappingURL=memory-sources.js.map