import { validPlan } from "./context-delivery.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
function digest(value) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
/** The branch distinguishes a redo from the abandoned numeric round. */
export function newSources(loopId, branch, round) {
    return { heldId: "h-" + digest([loopId, branch, round]), inputs: [], dreamInputCounts: [] };
}
function record(v, keys) {
    return !!v && typeof v === "object" && !Array.isArray(v) &&
        Object.keys(v).every(k => keys.includes(k));
}
function name(v) {
    return typeof v === "string" && v.length > 0 && v === v.trim() && !/[\x00-\x1f]/.test(v);
}
function sourceKey(v) {
    return record(v, ["source", "messageId", "revision"]) &&
        name(v.source) && name(v.messageId) && name(v.revision);
}
function relation(v) {
    if (!record(v, ["kind", "target", "range"]))
        return false;
    if (v.kind === "new" || v.kind === "unspecified")
        return Object.keys(v).length === 1;
    if (!sourceKey(v.target))
        return false;
    if (v.kind === "supplement")
        return !("range" in v);
    if (v.kind !== "replace" && v.kind !== "withdraw")
        return false;
    const range = v.range;
    if (record(range, ["whole"]) && range.whole === true)
        return true;
    return record(range, ["partIds"]) && Array.isArray(range.partIds) &&
        range.partIds.length > 0 && range.partIds.every(name) &&
        new Set(range.partIds).size === range.partIds.length;
}
const trustedFields = ["sourceKey", "requestId", "original", "parts", "relation"];
export function validTrustedInput(v) {
    if (!record(v, trustedFields) || !sourceKey(v.sourceKey) || !name(v.requestId) ||
        typeof v.original !== "string" || !v.original.trim() || !relation(v.relation))
        return false;
    if (!("parts" in v))
        return true;
    if (!Array.isArray(v.parts) || !v.parts.length)
        return false;
    const ids = new Set();
    let end = 0;
    const text = v.original;
    const splitsPair = (i) => /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) &&
        /[\uDC00-\uDFFF]/.test(text.charAt(i));
    for (const p of v.parts) {
        if (!record(p, ["id", "start", "end"]) || !name(p.id) || ids.has(p.id) ||
            typeof p.start !== "number" || typeof p.end !== "number" ||
            !Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) ||
            p.start < end || p.end <= p.start || p.end > text.length ||
            splitsPair(p.start) || splitsPair(p.end) || !text.slice(p.start, p.end).trim())
            return false;
        ids.add(p.id);
        end = p.end;
    }
    return true;
}
export function appendInput(sources, input) {
    const receivedOrder = sources.inputs.length + 1;
    const localRef = sources.heldId + "/u" + receivedOrder;
    const next = typeof input === "string"
        ? { origin: "unverified_relay", original: input, relation: { kind: "unspecified" },
            localRef, receivedOrder }
        : { ...structuredClone(input), origin: "operator", localRef, receivedOrder };
    return { ...sources, inputs: [...sources.inputs, next] };
}
export function visibleInputs(history, held) {
    return history.rounds.flatMap(r => r.sources?.inputs ?? []).concat(held?.inputs ?? []);
}
function key(k) { return JSON.stringify([k.source, k.messageId, k.revision]); }
export function priorInput(inputs, next) {
    const prior = inputs.find(i => i.sourceKey && key(i.sourceKey) === key(next.sourceKey));
    if (!prior)
        return;
    const { localRef, receivedOrder, origin, ...body } = prior;
    return isDeepStrictEqual(body, next) ? prior : "conflict";
}
export function beforeRef(s, index) {
    return s.heldId + "/before/" + index;
}
export function validSources(t) {
    const s = t.sources;
    if (!Array.isArray(t.beforeEvidence) || !Array.isArray(t.dreams) ||
        !record(s, ["heldId", "inputs", "dreamInputCounts", "openingAcks"]) ||
        s.heldId !== newSources(t.loopId, t.branchId, t.round).heldId ||
        !Array.isArray(s.inputs) || !Array.isArray(s.dreamInputCounts) ||
        s.dreamInputCounts.length !== t.dreams.length)
        return false;
    if (s.openingAcks !== undefined) {
        if (!Array.isArray(s.openingAcks))
            return false;
        let previous = -1;
        const used = new Set();
        for (const ack of s.openingAcks) {
            if (!record(ack, ["plan", "instanceId", "attempt", "promptHash", "afterDreams"]) ||
                !name(ack.instanceId) || ack.instanceId.length > 256 || !validPlan(ack.plan, ack.promptHash) ||
                ack.plan.scope !== s.heldId || !name(ack.plan.openingSource) || used.has(ack.plan.openingSource) ||
                !Number.isSafeInteger(ack.attempt) || ack.attempt < 1 || ack.attempt > t.attempt ||
                !Number.isSafeInteger(ack.afterDreams) || ack.afterDreams <= previous ||
                ack.afterDreams > t.dreams.length)
                return false;
            previous = ack.afterDreams;
            used.add(ack.plan.openingSource);
        }
    }
    const seen = new Set();
    for (const [index, input] of s.inputs.entries()) {
        if (!record(input, [...trustedFields, "origin", "localRef", "receivedOrder"]))
            return false;
        const { localRef, receivedOrder, origin, ...body } = input;
        if (receivedOrder !== index + 1 || localRef !== s.heldId + "/u" + (index + 1))
            return false;
        if (origin === "operator") {
            if (!validTrustedInput(body) || seen.has(key(body.sourceKey)))
                return false;
            seen.add(key(body.sourceKey));
        }
        else if (origin !== "unverified_relay" || typeof body.original !== "string" ||
            !body.original.trim() || !isDeepStrictEqual(body, { original: body.original, relation: { kind: "unspecified" } }))
            return false;
    }
    if (t.promptArtifact && t.promptArtifact.inputDigest !==
        (s.inputs.length ? inputDigest(s.inputs) : undefined))
        return false;
    let last = 0;
    for (const count of s.dreamInputCounts) {
        if (!Number.isSafeInteger(count) || count < last || count > s.inputs.length)
            return false;
        last = count;
    }
    return true;
}
/** Read only the surviving chain. Never reopen a discarded branch to
 * discover whether a newer revocation or permission used to exist. */
export function priorBranchRefs(history) {
    const refs = new Set();
    if (history.directives.length) {
        for (const round of history.rounds) {
            if (round.branchId === history.branch.branchId)
                continue;
            for (const input of round.sources?.inputs ?? []) {
                if (input.origin === "operator")
                    refs.add(input.localRef);
            }
        }
    }
    return refs;
}
/** Apply only a precise earlier target in the same source and request. A
 * missing or conflicting target cannot silently withdraw an active part. */
export function inputResolver() {
    const known = new Map();
    const active = [], retired = [];
    const retiredRefs = new Set();
    const unresolved = [];
    function add(item) {
        if (item.origin !== "operator" || !item.sourceKey)
            return false;
        const { localRef, original, relation: r } = item;
        if (known.has(key(item.sourceKey)))
            throw new Error("Duplicate visible source identity");
        const target = "target" in r ? known.get(key(r.target)) : undefined;
        known.set(key(item.sourceKey), item);
        if (r.kind === "unspecified" || ("target" in r && (!target ||
            target.requestId !== item.requestId || target.sourceKey?.source !== item.sourceKey.source))) {
            unresolved.push(localRef);
            return false;
        }
        if (r.kind === "replace" || r.kind === "withdraw") {
            const targetRef = target.localRef;
            const requested = "partIds" in r.range ? r.range.partIds : undefined;
            const ids = requested && new Set(requested);
            const selected = active.filter(p => p.localRef === targetRef &&
                (!ids || (p.partId && ids.has(p.partId))));
            if (!selected.length || (requested && selected.length !== requested.length) ||
                (!ids && retiredRefs.has(targetRef))) {
                unresolved.push(localRef);
                return false;
            }
            retiredRefs.add(targetRef);
            const removed = new Set(selected);
            let kept = 0;
            for (const p of active) {
                if (removed.has(p))
                    retired.push({ ...p, changedBy: localRef });
                else
                    active[kept++] = p;
            }
            active.length = kept;
            if (r.kind === "withdraw")
                return true;
        }
        if (item.parts) {
            // Part labels give edits an address. They do not limit the source
            // text to be delivered. Keep the residual spans in original order.
            let start = 0;
            const gap = (end) => {
                const text = original.slice(start, end);
                if (text.trim())
                    active.push({ localRef, text, span: { start, end } });
            };
            for (const p of item.parts) {
                gap(p.start);
                active.push({ localRef, partId: p.id, text: original.slice(p.start, p.end) });
                start = p.end;
            }
            gap(original.length);
        }
        else
            active.push({ localRef, text: original });
        return true;
    }
    return { add, active, retired, unresolved };
}
export function resolveInputs(inputs, prior) {
    const { add, active, retired, unresolved } = inputResolver();
    for (const input of inputs)
        add(input);
    if (!prior?.size)
        return { active, retired, unresolved };
    const priorBranch = active.filter(p => prior.has(p.localRef))
        .map(p => ({ ...p, requiresRevalidation: true }));
    return { active: active.filter(p => !prior.has(p.localRef)), retired, unresolved,
        ...(priorBranch.length ? { priorBranch } : {}) };
}
/** Keep direct changes to surviving text and every withdrawal in working
 * context. Earlier edits remain individually addressable in the full view. */
export function workingInputs(inputs, prior) {
    const { retired, ...current } = resolveInputs(inputs, prior);
    const visible = new Set(current.active.map(p => p.localRef));
    for (const p of current.priorBranch ?? [])
        visible.add(p.localRef);
    for (const i of inputs)
        if (i.relation.kind === "withdraw")
            visible.add(i.localRef);
    const direct = retired.filter(p => visible.has(p.changedBy));
    const earlier = retired.length - direct.length;
    return {
        current: { ...current, retired: direct.map(({ text, ...position }) => position),
            ...(earlier ? { earlierRetiredParts: earlier } : {}) },
        retired,
    };
}
export function inputDigest(inputs) {
    return digest(inputs);
}
/** Materialize each visible part once. Keep the source positions as offsets,
 * so an explanation never needs to rediscover a source by matching prose. */
export function inputProjection(inputs, prior) {
    const { current: resolved, retired } = workingInputs(inputs, prior);
    const byRef = new Map(inputs.map(i => [i.localRef, i]));
    const inputItems = [];
    const active = new Set(resolved.active.map(p => p.localRef));
    let inputNotes = "";
    function append(ref, line, reason, form) {
        if (inputNotes)
            inputNotes += "\n";
        const start = inputNotes.length;
        inputNotes += line;
        inputItems.push({ role: "input", ref, version: ref, form,
            reasons: [reason, byRef.get(ref).relation.kind], range: [start, inputNotes.length] });
    }
    const address = (p) => p.localRef + (p.partId ? "#" + JSON.stringify(p.partId) :
        p.span ? "[" + p.span.start + "," + p.span.end + ")" : "");
    const part = (p) => address(p) + " " + JSON.stringify(p.text);
    for (const p of resolved.active)
        append(p.localRef, "Active " + part(p), "active", "body");
    if (resolved.priorBranch) {
        inputNotes += (inputNotes ? "\n" : "") +
            "Prior branch after restore. Recheck external permissions and effects before acting. Keep existing limits.";
        for (const p of resolved.priorBranch)
            append(p.localRef, "Prior " + part(p), "requires_revalidation", "body");
    }
    for (const p of resolved.retired) {
        const ref = p.changedBy;
        const target = address(p);
        append(ref, "Revision " + ref + " " + byRef.get(ref).relation.kind + " of " + target, "revision", "notice");
    }
    if (resolved.earlierRetiredParts) {
        inputNotes += "\n" + resolved.earlierRetiredParts + " earlier retired parts: see view=inputs.";
    }
    for (const p of retired) {
        inputItems.push({ role: "input", ref: p.localRef, version: p.localRef,
            form: "omit", reasons: ["retired", "by:" + p.changedBy] });
    }
    for (const ref of new Set(resolved.retired.map(p => p.changedBy))) {
        const change = byRef.get(ref);
        if (!active.has(ref) && change.relation.kind === "withdraw")
            append(ref, "Withdrawal " + ref + " " + JSON.stringify(change.original), "withdrawal", "body");
    }
    for (const ref of resolved.unresolved) {
        append(ref, "Unresolved " + ref + " " + JSON.stringify(byRef.get(ref).original), "unresolved", "body");
    }
    return { inputItems, inputNotes };
}
//# sourceMappingURL=round-sources.js.map