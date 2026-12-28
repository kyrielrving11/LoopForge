import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildExplain } from "../explain.js";
import { CommandEvidenceProvider } from "../evidence-provider.js";
import { EVIDENCE_POSTURE_CAPS } from "../evidence-posture.js";
import { pageBytes } from "../read-page.js";
import { ReplayBackend } from "../replay.js";
import { findCheckpointRef } from "../recovery.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { committedBacktrackRound, committedFeedbackRound, CountingLoopStore,
  fixtureEvidencePosture, historyOf, testCommandProvider } from "./_helpers.js";

const loopId = "exact";
const patch = { upsert: [{ id: "release", text: "target branch" }] };
const timeout = (name: string) =>
  new CommandEvidenceProvider({ ...testCommandProvider(), name, required: true })
    .failedObservation("after", Date.now(), "timeout", "deadline");

describe("exact committed history queries", () => {
  it("paginates complete compact positions and rejects stale or repurposed cursors", async () => {
    const store = new CountingLoopStore();
    const mgr = new SessionManager(store);
    try {
      for (let round = 1; round <= 55; round++)
        store.appendEntry(committedFeedbackRound(round, { loopId, outputSummary: "ON_DEMAND_" + round }));
      const args = { loopId, pageSize: 3, start: 1, end: 55 };
      const replay = (query: object) => TOOL_HANDLERS.loopforge_status(mgr, { view: "history", select: "timeline", ...args, ...query });
      for (const extra of [{ round: 3 }, { refs: ["one"] }, { detail: null }, { section: "all" }])
        assert.equal((await replay(extra)).error, "invalid_argument");
      const first = await replay({});
      assert.equal(first.view, "history");
      assert.equal(first.select, "timeline");
      assert.equal(first.coverage, "partial");
      assert.doesNotMatch(JSON.stringify(first), /ON_DEMAND/);
      const seen: number[] = [];
      let page = first;
      for (;;) {
        assert.equal(page.snapshotRef, first.snapshotRef);
        const items = page.items as { round: number }[];
        assert.ok(items.length > 0 && items.length <= 3);
        seen.push(...items.map(r => r.round));
        if (!page.nextCursor) break;
        page = await replay({ cursor: page.nextCursor });
      }
      assert.equal(page.coverage, "complete");
      assert.deepEqual(seen, Array.from({ length: 55 }, (_, i) => i + 1));
      const cursor = first.nextCursor;
      assert.equal((await replay({ cursor, detail: true })).error, "cursor_expired");
      store.appendEntry(committedFeedbackRound(56, { loopId }));
      assert.equal((await replay({ cursor })).error, "cursor_expired");
    } finally { mgr.close(); }
  });

  it("reassembles retained reports in replay detail and explain under a real wire limit", async () => {
    const store = new CountingLoopStore();
    const limit = 3200;
    const mgr = new SessionManager(store, undefined, undefined, limit);
    const report = "a\\b".repeat(1800) + "\u{1f680}" + "\r\nEND";
    try {
      store.appendEntry(committedFeedbackRound(1, { loopId, outputSummary: report }));
      for (const args of [{ loopId, view: "history", select: "timeline", detail: true }, { loopId, view: "explain" }]) {
        let cursor: unknown, json = "";
        const rows: Record<string, unknown>[] = [];
        do {
          const page = await TOOL_HANDLERS.loopforge_status(mgr, { ...args, ...(cursor ? { cursor } : {}) });
          assert.equal(page.error, undefined);
          assert.ok(pageBytes(page) <= limit);
          for (const item of page.items as { fragment?: { json: string; offset: number; final: boolean } }[]) {
            if (!item.fragment) { rows.push(item); continue; }
            assert.equal(item.fragment.offset, json.length);
            json += item.fragment.json;
            if (item.fragment.final) { rows.push(JSON.parse(json)); json = ""; }
          }
          cursor = page.nextCursor;
        } while (cursor);
        assert.equal(json, "");
        const row = rows.find(r => r.kind === "evaluation")!;
        assert.equal((row.report as { output_summary: string }).output_summary, report);
      }
    } finally { mgr.close(); }
  });
  it("filters before paging, uses one history read and never records a matching result", async () => {
    const store = new CountingLoopStore();
    const mgr = new SessionManager(store);
    try {
      for (let round = 1; round <= 20; round++) {
        store.appendEntry(committedFeedbackRound(round, { loopId,
          ...(round === 1 ? { dreams: [patch] } : {}),
          ...(round === 2 ? { memoryPatch: { remove: ["release"] } } : {}),
        }));
      }
      const before = structuredClone(store.entries);
      store.resetListEntries();
      const filter = { memoryId: "release" };
      const replay = await TOOL_HANDLERS.loopforge_status(mgr, { view: "history", select: "timeline", loopId, filter });
      assert.deepEqual((replay.items as {round: number}[]).map(row => row.round), [1, 2]);
      assert.equal(store.countListEntries(loopId), 1);
      const explain = await TOOL_HANDLERS.loopforge_status(mgr, { loopId, filter, view: "explain", round: 2 });
      assert.deepEqual((explain.items as {kind: string; round: number}[]).filter(r => r.kind === "evaluation").map(r => r.round), [2]);
      assert.equal(store.countListEntries(loopId), 2);
      const miss = await TOOL_HANDLERS.loopforge_status(mgr, { view: "history", select: "timeline", loopId, filter: { memoryId: "Release" } });
      assert.deepEqual(miss.items, []);
      assert.equal(miss.error, undefined);
      assert.deepEqual(store.entries, before);
      assert.equal(store.sessions.size, 0);
    } finally { mgr.close(); }
  });

  it("matches an exact command observation", () => {
    const history = historyOf([committedFeedbackRound(1, {
      loopId, roundEvidence: [timeout("test")], evidencePosture: fixtureEvidencePosture(1, {
        commands: [{ commandId: "test", status: "timeout", exitCode: null, required: true, entrypointChanged: null }],
      }),
    }), committedFeedbackRound(2, { loopId })]);
    const filter = { commandId: "test" };
    const result = buildExplain(loopId, history, undefined, filter);
    assert.equal(result.rounds.length, 1);
    assert.equal(result.rounds[0].evidencePosture?.commands[0]?.status, "timeout");
    const replay = new ReplayBackend(new CountingLoopStore());
    assert.equal(replay.page(loopId, { filter }, history).timeline.length, 1);
    assert.equal(replay.page(loopId, { filter, start: 2 }, history).timeline.length, 0);
    assert.equal(buildExplain(loopId, history, 1, { ...filter, commandId: "tes" }).rounds.length, 0);
  });

  it("matches a timeout beyond the posture display cap without rebuilding the posture", () => {
    const ids = Array.from({ length: EVIDENCE_POSTURE_CAPS.commands }, (_, i) => `check-${i}`);
    const evidencePosture = fixtureEvidencePosture(1, {
      commands: ids.map(commandId => ({
        commandId, status: "timeout", exitCode: null, required: true, entrypointChanged: null,
      })),
      omitted: { providers: 0, commands: 1 },
    });
    const history = historyOf([committedFeedbackRound(1, {
      loopId, evidencePosture, roundEvidence: [...ids, "verify"].map(timeout),
    })]);
    const filter = { commandId: "verify" };
    const page = new ReplayBackend(new CountingLoopStore()).page(loopId, { filter }, history);
    assert.deepEqual(page.timeline.map(row => row.round), [1]);
    const result = buildExplain(loopId, history, undefined, filter);
    assert.deepEqual(result.rounds[0].evidencePosture, evidencePosture);
    assert.equal(result.rounds[0].observations.after.at(-1)?.status, "timeout");
  });

  it("keeps rollbacks separate, includes directive memory and excludes abandoned evaluations", () => {
    const history = historyOf([
      committedFeedbackRound(1, { loopId }),
      committedFeedbackRound(2, { loopId, memoryPatch: { upsert: [{ id: "gone", text: "old" }] } }),
      committedBacktrackRound(3, loopId, 1, { memoryPatch: patch }),
    ]);
    const directive = history.directives[0]!;
    const filter = { transactionId: directive.transactionId, memoryId: "release",
      checkpointId: directive.recovery!.target.checkpoint_id };
    const page = new ReplayBackend(new CountingLoopStore()).page(loopId, { filter }, history);
    assert.deepEqual(page.timeline, []);
    assert.equal(page.rollbacks.length, 1);
    assert.equal(buildExplain(loopId, history, undefined, filter).rollbacks.length, 1);
    assert.deepEqual(buildExplain(loopId, history, undefined, { memoryId: "gone" }).rounds, []);
  });

  it("reports unreadable envelopes separately even when an exact query returns no matches", () => {
    const old = committedFeedbackRound(4, { loopId, memoryPatch: patch });
    const transaction = (old.loop_lineage as Record<string, unknown>).round_transaction as Record<string, unknown>;
    (transaction.snapshot as Record<string, unknown>).schemaVersion = 4;
    const history = historyOf([old]);
    const filter = { memoryId: "release" };
    const page = new ReplayBackend(new CountingLoopStore()).page(loopId, { filter }, history);
    assert.deepEqual(page.legacyRounds, [{ round: 4, schemaVersion: 4, envelope: "transaction" }]);
    assert.equal(page.window.totalRounds, 0);
    assert.deepEqual(page.timeline, []);
    assert.equal(buildExplain(loopId, history, undefined, filter).legacyRounds, 1);
  });

  it("finds a committed backup by ID without exposing it as the rollback target or a round", async () => {
    const store = new CountingLoopStore();
    const mgr = new SessionManager(store);
    try {
      const directive = committedBacktrackRound(3, loopId, 1);
      const { backup, target } = historyOf([directive]).directives[0]!.recovery!;
      for (const entry of [committedFeedbackRound(1, { loopId }),
        committedFeedbackRound(2, { loopId }), directive]) store.appendEntry(entry);
      const before = structuredClone(store.entries);
      const filter = { checkpointId: backup.checkpointId };
      const page = await TOOL_HANDLERS.loopforge_status(mgr, { view: "history", select: "timeline", loopId, filter, detail: true });
      const explain = await TOOL_HANDLERS.loopforge_status(mgr, { loopId, view: "explain", filter });
      assert.deepEqual(page.query, { filter, matchedEvaluations: 0, matchedDirectives: 1 });
      assert.deepEqual(explain.query, page.query);
      const [row] = page.items as Record<string, unknown>[];
      assert.equal(row.kind, "rollback");
      assert.deepEqual((explain.items as { kind: string }[]).map(r => r.kind), ["rollback", "loop"]);
      assert.equal(row.backupCheckpointId, backup.checkpointId);
      assert.equal(row.targetCheckpointId, target.checkpoint_id);
      assert.deepEqual((explain.items as Record<string, unknown>[])[0].backup, backup);
      const recovery = findCheckpointRef({ entries: store.entries, checkpointId: backup.checkpointId });
      assert.equal(recovery.ok, false);
      assert.equal(recovery.reason, "target_not_visible");
      const miss = await TOOL_HANDLERS.loopforge_status(mgr, { view: "history", select: "timeline",
        loopId, filter: { ...filter, transactionId: "another-transaction" },
      });
      assert.deepEqual(miss.items, []);
      assert.deepEqual(store.entries, before);
      assert.equal(store.sessions.size, 0);
    } finally { mgr.close(); }
  });

  it("rejects unknown, empty and mistyped filters before reading history", async () => {
    const store = new CountingLoopStore();
    const mgr = new SessionManager(store);
    try {
      for (const filter of [{}, { commandId: " " }, { incorrect: "test" }, { filePath: 1 }, null]) {
        assert.equal((await TOOL_HANDLERS.loopforge_status(mgr, { view: "history", select: "timeline", loopId, filter })).error, "invalid_argument");
        assert.equal((await TOOL_HANDLERS.loopforge_status(mgr, {
          loopId, filter, view: "explain",
        })).error, "invalid_argument");
      }
      assert.equal(store.countListEntries(loopId), 0);
    } finally { mgr.close(); }
  });
});
