import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { isRecord } from "./token-utils.js";
const fields = ["providerId", "resultId", "observedAt", "dimensions", "material"];
const only = (value, allowed) => Object.keys(value).every(k => allowed.includes(k));
const tag = (value) => typeof value === "string" && value.length > 0 &&
    value.length <= 256 && value.trim() === value && !/[\x00-\x1f]/.test(value);
const position = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
// Keep the open vocabulary separate from trusted identity and payload
// fields. Bound serialized size independently of the retained excerpt.
function validDimensions(value) {
    if (!isRecord(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value)))
        return false;
    for (const [key, label] of Object.entries(value)) {
        if (!tag(key) || key === "prototype" || Object.hasOwn(Object.prototype, key) || !tag(label))
            return false;
    }
    return Buffer.byteLength(JSON.stringify(value)) <= 4096;
}
export function validObservation(v) {
    if (!isRecord(v) || !only(v, fields) || !tag(v.providerId) || !tag(v.resultId) ||
        !position(v.observedAt) || !isRecord(v.material))
        return false;
    if ("dimensions" in v && !validDimensions(v.dimensions))
        return false;
    const m = v.material;
    switch (m.kind) {
        case "metadata": return only(m, ["kind"]);
        case "pointer": return only(m, ["kind", "lifetime", "scopeId"]) && tag(m.scopeId) &&
            (m.lifetime === "session" || m.lifetime === "workspace" || m.lifetime === "version");
        case "excerpt": return only(m, ["kind", "start", "text"]) && position(m.start) &&
            typeof m.text === "string" && m.text.length > 0 && Number.isSafeInteger(m.start + m.text.length) &&
            Buffer.byteLength(m.text) <= 8192;
        default: return false;
    }
}
const identity = (r) => JSON.stringify([r.providerId, r.resultId]);
export function toolRef(s, row) {
    return s.heldId + "/tool/" + createHash("sha256").update(identity(row.record)).digest("hex");
}
export function validToolPositions(s) {
    if (!("toolObservations" in s))
        return true;
    if (!Array.isArray(s.toolObservations) || !s.toolObservations.length)
        return false;
    const seen = new Set();
    let dreams = 0, inputs = 0;
    for (const row of s.toolObservations) {
        if (!isRecord(row) || !only(row, ["afterDreams", "afterInputs", "record"]) ||
            !validObservation(row.record) || seen.has(identity(row.record)))
            return false;
        const { afterDreams: d, afterInputs: i } = row;
        if (!position(d) || !position(i) || d < dreams || d > s.dreamInputCounts.length ||
            i < inputs || i > s.inputs.length || i < (s.dreamInputCounts[d - 1] ?? 0) ||
            i > (s.dreamInputCounts[d] ?? s.inputs.length))
            return false;
        seen.add(identity(row.record));
        dreams = d;
        inputs = i;
    }
    return true;
}
/** Only already visible records can satisfy idempotence or a source read. */
export function priorTool(scopes, record) {
    const key = identity(record);
    for (const { sources } of scopes) {
        if (!sources?.toolObservations)
            continue;
        const row = sources.toolObservations.find(r => identity(r.record) === key);
        if (row)
            return isDeepStrictEqual(record, row.record) ? toolRef(sources, row) : "conflict";
    }
    return undefined;
}
export function toolLookup(scopes, held) {
    let records;
    return (ref) => {
        if (!ref.includes("/tool/"))
            return;
        if (!records) {
            records = new Map();
            for (const { sources } of held ? [...scopes, held] : scopes) {
                if (sources?.toolObservations)
                    for (const row of sources.toolObservations)
                        records.set(toolRef(sources, row), row);
            }
        }
        return records.get(ref);
    };
}
/** A provider's pointer is a historical locator. Only a fresh provider
 * response can say whether it still works. No IO is allowed here. */
export function toolView(ref, row, detail = false) {
    const { record: { material, ...facts }, afterInputs, afterDreams } = row;
    return { ref, kind: "tool", phase: "during", ...facts, afterInputs, afterDreams,
        availability: material.kind === "excerpt" ? "retained_excerpt" :
            material.kind === "pointer" ? "recheck_provider" : "not_retained",
        material: material.kind === "excerpt" && !detail ? { kind: material.kind,
            start: material.start, end: material.start + material.text.length } : material };
}
//# sourceMappingURL=tool-observations.js.map