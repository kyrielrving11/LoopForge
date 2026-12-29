import { createHash } from "node:crypto";
import { LOOP_MEMORY_LIMITS } from "./memory-patch.js";
/** Size of the serialized MCP CallToolResult, including the encoded inner
 * JSON, annotations and cursor. The transport's request ID is caller-owned. */
export function pageBytes(page) {
    const text = JSON.stringify({ ok: true, ...page });
    return Buffer.byteLength(JSON.stringify({ content: [
            { type: "text", text, annotations: { priority: 0.5, audience: ["assistant"] } },
        ] }));
}
const expired = { error: "cursor_expired", errorMessage: "Restart this query on the current snapshot." };
const overflow = { error: "view_unavailable", errorMessage: "Read envelope exceeds the page budget." };
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
/** Stateless, exact-query pagination. Authorization and branch selection must
 * run on every read before locating a cursor. Oversized rows are lossless
 * JSON fragments, split only between Unicode code points. */
export function readPage(common, query, rows, gaps = [], maxToolResultBytes = Infinity, cursorScope) {
    const { cursor, ...selectors } = query;
    // A byte offset in one projection cannot resume a different rendering.
    const binding = hash([common, maxToolResultBytes, Object.entries(selectors).sort(),
        ...(cursorScope ? [cursorScope] : [])]);
    const token = (index, offset) => [index, offset, hash([binding, index, offset])].join(".");
    let index = 0, offset = 0;
    if (cursor !== undefined) {
        if (typeof cursor !== "string")
            return expired;
        const parts = cursor.split(".");
        index = Number(parts[0]);
        offset = Number(parts[1]);
        if (!Number.isSafeInteger(index) || index < 0 || index >= rows.length ||
            !Number.isSafeInteger(offset) || offset < 0 || token(index, offset) !== cursor)
            return expired;
    }
    function page(items, i, off = 0) {
        const more = i < rows.length;
        return { ...common, items, gaps, coverage: more || gaps.length ? "partial" : "complete",
            ...(more ? { nextCursor: token(i, off) } : {}) };
    }
    const limit = Math.min(LOOP_MEMORY_LIMITS.pageBytes, maxToolResultBytes);
    const max = Math.min(rows.length, index + (query.pageSize ?? rows.length));
    if (max === index) {
        const empty = page([], index);
        return pageBytes(empty) <= limit ? empty : overflow;
    }
    if (!offset) {
        // The JSON array is inside an MCP text string. Count escaped row bytes
        // once. A partial cursor varies only in its decimal index width.
        const completeBytes = pageBytes(page([], rows.length));
        const partialBase = pageBytes(page([], 0)) - 1;
        let end = index, used = 0;
        for (let next = index + 1; next <= max; next++) {
            const json = JSON.stringify(rows[next - 1]) ?? "null";
            used += Buffer.byteLength(JSON.stringify(json)) - 2 + (next > index + 1 ? 1 : 0);
            const envelope = next === rows.length ? completeBytes : partialBase + String(next).length;
            if (used + envelope <= limit)
                end = next;
            // Dropping the last cursor can make a complete page smaller than
            // its prefix. Allow that case even if an intermediate page overflows.
            else if (max < rows.length || used + completeBytes > limit)
                break;
        }
        if (end > index)
            return page(rows.slice(index, end), end);
    }
    const json = JSON.stringify(rows[index]) ?? "null";
    if (offset >= json.length || /[\uDC00-\uDFFF]/.test(json.charAt(offset)))
        return expired;
    function fragment(end) {
        const final = end === json.length;
        return page([{ fragment: { index, offset, json: json.slice(offset, end), final } }], final ? index + 1 : index, final ? 0 : end);
    }
    // Completing a fragment also changes the cursor and coverage fields.
    if (json.length - offset <= limit) {
        const tail = fragment(json.length);
        if (pageBytes(tail) <= limit)
            return tail;
    }
    let lo = offset, hi = Math.min(json.length - 1, offset + limit);
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (pageBytes(fragment(mid)) <= limit)
            lo = mid;
        else
            hi = mid - 1;
    }
    if (/[\uD800-\uDBFF]/.test(json.charAt(lo - 1)))
        lo--;
    return lo > offset ? fragment(lo) : overflow;
}
//# sourceMappingURL=read-page.js.map