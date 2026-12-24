/** v4.0.6 — one round conclusion (`outcome`), one stop semantic, and the
 *  removal of `tests_reported` from every surface. */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../mcp/session.js";
import { MemoryLoopStore } from "./_helpers.js";
import { resetPolicy } from "../policy.js";
import { TOOL_SCHEMAS } from "../mcp/tools.js";
import { allFieldGuidePaths } from "../submission-guidance.js";
import type { SubmissionReceipt } from "../protocol.js";

describe("decision and blocker validation", () => {
  let store: MemoryLoopStore;
  let mgr: SessionManager;

  beforeEach(() => {
    resetPolicy();
    store = new MemoryLoopStore();
    mgr = new SessionManager(store);
  });
  afterEach(() => mgr.close());

  async function start(loopId: string) {
    return mgr.create({ task: `Task ${loopId}`, loopId });
  }

  it("a blocked stop commits the round and stops as blocked", async () => {
    const started = await start("outcome-blocked-stop");
    const result = await mgr.advance(started.submissionHandle!, "", {
      decision: "blocked",
      output_summary: "cannot proceed",
      memory_patch: {},
      blocker: "needs a human decision on the target database",
    });
    assert.equal(result.stopReason, "blocked");
    assert.equal(result.agentDecision, "blocked");
  });
});

describe("v4.0.6 — tests_reported is gone from every surface", () => {
  it("is absent from the MCP evaluation schema and the field guide", () => {
    const next = TOOL_SCHEMAS.find((tool) => tool.name === "loopforge_next")!;
    assert.ok(!allFieldGuidePaths().includes("execution_report.tests_reported"));
    const serialized = JSON.stringify(next.inputSchema);
    assert.ok(!serialized.includes("tests_reported"));
  });

  it("a submitted unknown report field is diagnosed and never retained or rendered", async () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Legacy test counts",
        loopId: "tests-reported-retired",
      });
      const result = await mgr.advance(started.submissionHandle!, "", {
        decision: "continue",
        output_summary: "ran the suite",
        next_context: "same_invocation",
        memory_patch: {},
        tests_reported: { passed: 9, failed: 1, skipped: 0 },
      });
      assert.equal(result.submissionError, undefined, "a retired optional field never rejects");
      const receipt = result.submission_receipt as SubmissionReceipt;
      const retired = receipt.diagnostics.find((diagnostic) =>
        diagnostic.path === "tests_reported" &&
        diagnostic.handling === "dropped");
      assert.ok(retired);
      assert.match(retired!.detail, /not a declared evaluation field/,
        "unknown fields are dropped with the generic diagnostic");
      assert.ok(!receipt.reports.some((report) =>
        report.path === "tests_reported" && report.handling === "saved"));
      const feedback = store.listEntries("tests-reported-retired").find((entry) =>
        entry.task_type === "feedback");
      assert.ok(feedback);
      const snapshot = ((feedback!.loop_lineage as Record<string, unknown>)
        .round_transaction as Record<string, unknown>).snapshot as Record<string, unknown>;
      const evaluation = snapshot.evaluation as Record<string, unknown>;
      assert.ok(!("tests_reported" in evaluation),
        "the committed evaluation never carries the removed field");
    } finally {
      mgr.close();
    }
  });
});
