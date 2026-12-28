/** Project the selected branch once. The wire limit applies to the entire
 * response, including rollback records, governance and legacy diagnostics. */
import { createHash } from "node:crypto";
import { ReplayBackend } from "./replay.js";
import { buildExplain } from "./explain.js";
import { readPage } from "./read-page.js";
import { rootBranchId } from "./round-transaction.js";
export function historyPage(store, history, loopId, request, maxBytes) {
    const { view, pageSize, cursor } = request;
    if ((pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1)) ||
        (cursor !== undefined && typeof cursor !== "string"))
        return { error: "invalid_argument", errorMessage: "Invalid history page size or cursor." };
    const rows = [];
    const meta = {};
    const gaps = [];
    if (history.legacyRounds.length)
        gaps.push({ reason: "legacy_history" });
    if (!history.governance.valid)
        gaps.push({ reason: "governance_unavailable" });
    if (view === "history") {
        const { options, sessionId } = request;
        const { timeline, rollbacks, query, window } = new ReplayBackend(store).page(loopId, options, history);
        if (!sessionId && !history.views.length && !history.legacyRounds.length)
            return { error: "state_unavailable", errorMessage: 'no committed rounds found for loop "' + loopId + '"' };
        if (sessionId)
            meta.sessionId = sessionId;
        if (query)
            meta.query = query;
        if (query?.gitCoverage?.unknown)
            gaps.push({ reason: "unknown_git_coverage" });
        meta.select = "timeline";
        meta.window = window;
        meta.detail = !options.compact;
        const records = timeline.map(row => ({ kind: row.legacy ? "legacy" : "evaluation", ...row }));
        for (const row of rollbacks) {
            const { round, transactionId, redoRound, branchId } = row;
            records.push({ kind: "rollback", ...(options.compact ? { round, transactionId, redoRound, branchId } : row) });
        }
        records.sort((a, b) => Number(a.round) - Number(b.round));
        for (const row of records)
            rows.push(row);
    }
    else {
        const { rounds, rollbacks, query, ...summary } = buildExplain(loopId, history, request.round, request.filter);
        if (query)
            meta.query = query;
        if (query?.gitCoverage?.unknown)
            gaps.push({ reason: "unknown_git_coverage" });
        for (const row of rounds)
            rows.push({ kind: "evaluation", ...row });
        for (const row of rollbacks)
            rows.push({ kind: "rollback", ...row });
        rows.push({ kind: "loop", ...summary });
    }
    // Bind the cursor to both the complete visible head and the selected
    // facts. An assistance answer may change Explain without a new round.
    const branchId = history.branch.branchId || rootBranchId(loopId);
    const hash = createHash("sha256").update(JSON.stringify([loopId, branchId, history.views.length,
        history.views.at(-1)?.transactionId, history.governanceEvents.at(-1)?.eventId]));
    for (const row of rows)
        hash.update("\n").update(JSON.stringify(row));
    const common = { view, loopId, branchId, version: 3, scope: "visible_branch", event: "read",
        purpose: "read", snapshotRef: hash.digest("hex"), ...meta };
    return readPage(common, request, rows, gaps, maxBytes);
}
//# sourceMappingURL=history-page.js.map