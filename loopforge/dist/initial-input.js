import { createHash } from "node:crypto";
/** This is a locator for the accepted task, never a reply or an authorization. */
export function initialInput(loopId, acceptance) {
    if (!loopId || !acceptance)
        return;
    const text = acceptance.task;
    const ref = "initial-" + createHash("sha256").update(JSON.stringify([loopId, text])).digest("hex");
    return { ref, text };
}
export function excerptShape(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3)
        return false;
    const { ref, start, end } = value;
    return typeof ref === "string" && /^initial-[a-f0-9]{64}$/.test(ref) &&
        Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end;
}
export function splitsPair(text, i) {
    return /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(i));
}
export function excerptText(initial, excerpt) {
    if (!initial || initial.ref !== excerpt.ref || excerpt.end > initial.text.length ||
        splitsPair(initial.text, excerpt.start) || splitsPair(initial.text, excerpt.end))
        return;
    return initial.text.slice(excerpt.start, excerpt.end);
}
//# sourceMappingURL=initial-input.js.map