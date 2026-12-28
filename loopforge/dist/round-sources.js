import { validToolPositions } from "./tool-observations.js";
import { splitsPair } from "./initial-input.js";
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
const trustedFields = ["sourceKey", "requestId", "original", "parts", "relation", "focusRequestIds", "inactiveRequestIds"];
function requestList(value) {
    return Array.isArray(value) && value.every(name) && new Set(value).size === value.length;
}
export function validTrustedInput(v) {
    if (!record(v, trustedFields) || !sourceKey(v.sourceKey) || !name(v.requestId) ||
        typeof v.original !== "string" || !v.original.trim() || !relation(v.relation))
        return false;
    if ("focusRequestIds" in v && !requestList(v.focusRequestIds))
        return false;
    if ("inactiveRequestIds" in v && (!requestList(v.inactiveRequestIds) ||
        v.relation.kind === "withdraw" || v.relation.kind === "unspecified"))
        return false;
    if (!("parts" in v))
        return true;
    if (!Array.isArray(v.parts) || !v.parts.length)
        return false;
    const ids = new Set();
    let end = 0;
    const text = v.original;
    for (const p of v.parts) {
        if (!record(p, ["id", "start", "end", "shareKey", "scope"]) || !name(p.id) || ids.has(p.id) ||
            ("shareKey" in p && !name(p.shareKey)) ||
            ("scope" in p && p.scope !== "persistent" && p.scope !== "request" && p.scope !== "reference") ||
            typeof p.start !== "number" || typeof p.end !== "number" ||
            !Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) ||
            p.start < end || p.end <= p.start || p.end > text.length ||
            splitsPair(text, p.start) || splitsPair(text, p.end) || !text.slice(p.start, p.end).trim())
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
/** Focus may include the incoming request. An exclusion needs a prior,
 * explicitly scoped original from the same issuer. */
export function requestSelectionIssue(inputs, next) {
    if (!next.focusRequestIds?.length && !next.inactiveRequestIds?.length)
        return;
    const known = new Set([next.requestId]), scoped = new Set();
    for (const input of inputs) {
        if (input.origin !== "operator" || input.sourceKey?.source !== next.sourceKey.source || !input.requestId)
            continue;
        known.add(input.requestId);
        if (input.parts?.some(p => p.scope === "request"))
            scoped.add(input.requestId);
    }
    if (next.focusRequestIds?.some(id => !known.has(id)))
        return "unknown_focus_request";
    if (next.inactiveRequestIds?.some(id => !scoped.has(id)))
        return "unknown_scoped_request";
    return undefined;
}
export function beforeRef(s, index) {
    return s.heldId + "/before/" + index;
}
export function validSources(t) {
    if (t.promptArtifact?.delivery?.continuation)
        return false;
    const s = t.sources;
    if (!Array.isArray(t.beforeEvidence) || !Array.isArray(t.dreams) ||
        !record(s, ["heldId", "inputs", "dreamInputCounts", "openingAcks", "toolObservations"]) ||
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
    if (!validToolPositions(s) || (t.kind === "rollback" && s.toolObservations))
        return false;
    const artifact = t.promptArtifact;
    if (artifact) {
        // A rollback discards the abandoned records. Its historical prompt may
        // still name their digest, but no record is available to the new branch.
        const tools = t.kind === "rollback" ? artifact.toolDigest : toolDigest(s);
        if (tools !== artifact.toolDigest || (tools !== undefined && !/^[a-f0-9]{64}$/.test(tools)) ||
            artifact.inputDigest !== (s.inputs.length || tools ? inputDigest(s.inputs, tools) : undefined))
            return false;
    }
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
    // Keep every identity for duplicate detection. Only a resolved original
    // with surviving text can anchor a subsequent relation.
    const known = new Map();
    const active = [], retired = [];
    const retiredRefs = new Set();
    const unresolved = [];
    function add(item) {
        if (item.origin !== "operator" || !item.sourceKey)
            return false;
        const { localRef, original, relation: r } = item;
        const identity = key(item.sourceKey);
        if (known.has(identity))
            throw new Error("Duplicate visible source identity");
        const target = "target" in r ? known.get(key(r.target)) : undefined;
        known.set(identity, null);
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
            let kept = 0, survives = false;
            for (const p of active) {
                if (removed.has(p))
                    retired.push({ ...p, changedBy: localRef });
                else {
                    if (p.localRef === targetRef)
                        survives = true;
                    active[kept++] = p;
                }
            }
            active.length = kept;
            if (!survives)
                known.set(key(r.target), null);
            if (r.kind === "withdraw")
                return true;
        }
        const position = r.kind === "supplement" ? { localRef, supplementOf: target.localRef } : { localRef };
        if (item.parts) {
            // Part labels give edits an address. They do not limit the source
            // text to be delivered. Keep the residual spans in original order.
            let start = 0;
            const gap = (end) => {
                const text = original.slice(start, end);
                if (text.trim())
                    active.push({ ...position, text, span: { start, end } });
            };
            for (const p of item.parts) {
                gap(p.start);
                active.push({ ...position, partId: p.id, text: original.slice(p.start, p.end),
                    ...(p.scope ? { scope: p.scope } : {}),
                    ...(p.scope === "request" ? { request: { source: item.sourceKey.source, requestId: item.requestId } } : {}) });
                start = p.end;
            }
            gap(original.length);
        }
        else
            active.push({ ...position, text: original });
        known.set(identity, item);
        return true;
    }
    return { add, active, retired, unresolved };
}
export function resolveInputs(inputs, prior) {
    const { add, active, retired, unresolved } = inputResolver();
    const exclusions = new Map();
    for (const [index, input] of inputs.entries()) {
        if (add(input) && input.inactiveRequestIds && !prior?.has(input.localRef))
            exclusions.set(input.sourceKey.source, { index, requests: new Set(input.inactiveRequestIds) });
    }
    if (exclusions.size) {
        // A later use of the same request ID cannot inherit a past exclusion.
        // Editing the declaration itself restores the conservative default.
        const positions = new Map(inputs.map((i, index) => [i.localRef, index]));
        const edited = new Set(retired.map(p => p.localRef));
        for (const p of active) {
            if (!p.request || prior?.has(p.localRef))
                continue;
            const index = positions.get(p.localRef);
            const rule = exclusions.get(p.request.source);
            if (rule && index < rule.index && rule.requests.has(p.request.requestId) &&
                !edited.has(inputs[rule.index].localRef))
                p.inactiveBy = inputs[rule.index].localRef;
        }
    }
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
export function toolDigest(s) {
    return s.toolObservations?.length ? digest(s.toolObservations) : undefined;
}
export function inputDigest(inputs, tools) {
    return digest(tools ? [inputs, tools] : inputs);
}
//# sourceMappingURL=round-sources.js.map