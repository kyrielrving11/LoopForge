/** A live delivery can abbreviate independently readable background. The
 * held artifact remains the full, deterministic recovery source. */
import { createHash } from "node:crypto";
import { digest, verifiedDelivery } from "./context-delivery.js";
import { INPUT_READ_ROUTE } from "./input-plan.js";
const pointer = "[unchanged · view=inputs select=read]";
function adjacent(a, b) {
    if (a.invocationStartRound !== b.invocationStartRound || a.guidanceId !== b.guidanceId)
        return false;
    return b.level === "l1" && b.contextMode === "same_invocation" && b.delivery?.event === "continue"
        ? b.round === a.round + 1 && b.attempt === 1 && !b.inputDigest
        : b.level === "l0" && b.contextMode === "same_round_retry" && b.delivery?.event === "retry" &&
            b.roundId === a.roundId && b.attempt === a.attempt + 1 &&
            b.delivery.scope === a.delivery?.scope && b.inputDigest === a.inputDigest;
}
function payload(item, text) {
    const range = item.range;
    if (!range || range.length !== 2 || range[0] < 0 || range[1] > text.length)
        return;
    const end = range[1];
    if (item.form === "body" && item.bodyRange?.[1] === end && item.bodyRange[0] > range[0])
        return item.bodyRange[0];
    if (item.form === "pointer" && item.reasons.includes("read_on_demand") &&
        end - INPUT_READ_ROUTE.length > range[0] && text.endsWith(INPUT_READ_ROUTE, end))
        return end - INPUT_READ_ROUTE.length;
    return undefined;
}
function background(item) {
    return item.role === "input" && item.partId && item.backgroundRef && !item.sharedWith && !item.gap &&
        !item.reasons.includes("opening") && (item.reasons.includes("reference") || item.reasons.includes("inactive_request"));
}
/** Both inputs are canonical artifacts. The caller has checked the actual
 * preceding delivery (including any earlier projection) and live owner.
 * A previously displayed pointer alone cannot stand in for a new body. */
export function continuationPrompt(previous, baseDeliveryRef, current) {
    const before = verifiedDelivery(previous), full = verifiedDelivery(current);
    if (!before || !full || before.continuation || full.continuation || full.openingSource ||
        !adjacent(previous, current))
        return;
    const earlier = new Map(before.items.filter(background).map(i => [i.backgroundRef, i]));
    const text = current.renderedPrompt;
    const edits = new Map();
    for (const item of full.items) {
        if (!background(item))
            continue;
        const prior = earlier.get(item.backgroundRef);
        if (!prior || prior.ref !== item.ref || prior.version !== item.version || prior.partId !== item.partId)
            continue;
        const start = payload(item, text);
        if (start === undefined || payload(prior, previous.renderedPrompt) === undefined)
            return;
        if (item.form === "body" && (prior.form !== "body" ||
            text.slice(...item.bodyRange) !== previous.renderedPrompt.slice(...prior.bodyRange)))
            continue;
        const body = text.slice(start, item.range[1]);
        if (body.length > pointer.length && Buffer.byteLength(body) > Buffer.byteLength(pointer))
            edits.set(item, start);
    }
    if (!edits.size)
        return;
    // Edit only verified ranges in delivery order. Map every endpoint,
    // including containing sections, shared targets and memory rows.
    const pieces = [];
    const breaks = [];
    let cursor = 0, removed = 0;
    for (const [item, start] of edits) {
        if (start < cursor)
            return;
        pieces.push(text.slice(cursor, start), pointer);
        cursor = item.range[1];
        removed += cursor - start - pointer.length;
        breaks.push({ start, end: cursor, removed });
    }
    pieces.push(text.slice(cursor));
    const renderedPrompt = pieces.join("");
    function offset(n) {
        let low = 0, high = breaks.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (breaks[mid].end <= n)
                low = mid + 1;
            else
                high = mid;
        }
        if (low < high && breaks[low].start < n)
            return NaN;
        return n - (breaks[low - 1]?.removed ?? 0);
    }
    const items = [];
    for (const item of full.items) {
        const row = { ...item };
        if (item.range) {
            row.range = item.range.map(offset);
            if (!row.range.every(Number.isSafeInteger))
                return;
            const actual = renderedPrompt.slice(...row.range);
            const start = edits.get(item);
            if (start !== undefined) {
                if (actual !== text.slice(item.range[0], start) + pointer)
                    return;
                delete row.bodyRange;
                row.form = "pointer";
                row.reasons = [...item.reasons, item.form === "body" ? "unchanged_background" : "unchanged_route"];
            }
            else if (item.role !== "section" && actual !== text.slice(...item.range))
                return;
        }
        if (row.bodyRange) {
            row.bodyRange = row.bodyRange.map(offset);
            if (!row.bodyRange.every(Number.isSafeInteger) ||
                renderedPrompt.slice(...row.bodyRange) !== text.slice(...item.bodyRange))
                return;
        }
        items.push(row);
    }
    const promptHash = createHash("sha256").update(renderedPrompt).digest("hex");
    const { deliveryRef: fullDeliveryRef, ...facts } = full;
    const promptBytes = Buffer.byteLength(renderedPrompt);
    const description = { ...facts, items, promptBytes, softOverflow: Math.max(0, full.softOverflow - removed),
        continuation: { baseDeliveryRef, fullDeliveryRef, savedBytes: full.promptBytes - promptBytes } };
    return { ...current, renderedPrompt, promptHash,
        delivery: { ...description, deliveryRef: digest([description, promptHash]) } };
}
//# sourceMappingURL=continuation.js.map