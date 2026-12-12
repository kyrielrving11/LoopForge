/** v4.1.4 — the ONE result-facts presentation: Agent report, LoopForge
 *  decision, Machine evidence. The three kinds never collapse into one
 *  verdict, and `completed` is a declaration mapping, not a machine verdict.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderResultFacts, type ResultFacts } from "../result-facts.js";
import { fixtureEvidencePosture } from "./_helpers.js";

function facts(overrides: Partial<ResultFacts> = {}): ResultFacts {
  return {
    agent: {
      outcome: "success",
      shouldContinue: false,
      blocker: null,
    },
    loopforge: {
      action: "stop",
      loopStopReason: "completed",
      enforcementReason: null,
    },
    machine: {
      posture: fixtureEvidencePosture(1, {
        commands: [{
          commandId: "verify",
          status: "failed",
          required: true,
          exitCode: 1,
          entrypointChanged: null,
        }],
      }),
      committed: true,
    },
    ...overrides,
  };
}

function text(value: ResultFacts): string {
  return renderResultFacts(value, "terminal").join("\n");
}

describe("v4.1.4 — result facts stay separate", () => {
  it("renders the three blocks in the fixed order", () => {
    const rendered = renderResultFacts(facts(), "explain").join("\n");
    const agent = rendered.indexOf("Agent report");
    const decision = rendered.indexOf("LoopForge decision");
    const machine = rendered.indexOf("Machine evidence");
    assert.ok(agent >= 0 && decision > agent && machine > decision);
    assert.ok(rendered.includes("  outcome: success"));
    assert.ok(rendered.includes("  action: stop"));
    assert.ok(rendered.includes("  loop_stop_reason: completed"));
  });

  it("completed describes the declaration mapping, not a machine fact", () => {
    const rendered = text(facts());
    assert.ok(rendered.includes(
      "Agent stopped with outcome=success; no required command contradicted it.",
    ));
    assert.ok(!/machine_backed_success/.test(rendered));
    assert.ok(!/success_claim/.test(rendered));
  });

  it("states each stop trigger as a declaration mapping", () => {
    const reasons = {
      completed: /outcome=success; no required command contradicted it/,
      blocked: /Agent declared a blocked stop/,
      cancelled: /cancelled manually/,
      max_rounds: /maximum number of rounds/,
    } as const;
    for (const [reason, expected] of Object.entries(reasons)) {
      const rendered = text(facts({
        loopforge: {
          action: "stop",
          loopStopReason: reason as keyof typeof reasons,
          enforcementReason: null,
        },
      }));
      assert.match(rendered, expected, reason);
    }
  });

  it("renders the declared outcome without a derived/declared split", () => {
    const rendered = text(facts({
      agent: {
        outcome: "blocked",
        shouldContinue: false,
        blocker: null,
      },
      loopforge: { action: "stop", loopStopReason: "blocked", enforcementReason: null },
    }));
    assert.ok(rendered.includes("outcome: blocked"));
    assert.ok(rendered.includes("blocker: none"));
    assert.ok(!rendered.includes("derived; declared"));
    assert.ok(!rendered.includes("agent_stop_reason"));
  });

  it("renders the Agent's blocker text on a blocked stop", () => {
    const rendered = text(facts({
      agent: {
        outcome: "blocked",
        shouldContinue: false,
        blocker: "needs the operator to choose the target database",
      },
      loopforge: { action: "stop", loopStopReason: "blocked", enforcementReason: null },
    }));
    assert.ok(rendered.includes("outcome: blocked"));
    assert.ok(rendered.includes(
      "blocker: needs the operator to choose the target database",
    ));
  });

  it("collapses blocker newlines into one fact line", () => {
    const rendered = text(facts({
      agent: {
        outcome: "blocked",
        shouldContinue: false,
        blocker: "first line\nsecond line",
      },
    }));
    assert.ok(rendered.includes("blocker: first line second line"));
  });

  it("a rollback directive has no Agent report", () => {
    const rendered = text(facts({
      agent: null,
      loopforge: { action: "recovery", loopStopReason: null, enforcementReason: null },
    }));
    assert.ok(rendered.includes("none (rollback directive)"));
  });

  it("a present but uncommitted posture is labelled transient", () => {
    const rendered = text(facts({
      machine: {
        posture: fixtureEvidencePosture(1),
        committed: false,
      },
    }));
    assert.ok(rendered.includes("Machine evidence (transient; not committed)"));
    assert.ok(rendered.includes("- workspace: not applicable"));
  });

  it("a missing posture is 'not available'", () => {
    const rendered = text(facts({
      machine: { posture: null, committed: false },
    }));
    assert.ok(rendered.includes("Machine evidence (transient; not committed)"));
    assert.ok(rendered.includes("not available in this projection"));
  });

  it("never emits a derived conflict/verdict/success boolean", () => {
    const rendered = text(facts());
    assert.ok(!/\bconflict\b/i.test(rendered));
    assert.ok(!/\bverdict\b/i.test(rendered));
    assert.ok(!/^  success:/m.test(rendered));
  });

  it("explain density uses the full shared posture renderer", () => {
    const rendered = renderResultFacts(facts(), "explain").join("\n");
    assert.ok(rendered.includes("- commands: verify=failed (exit 1, required"));
    assert.ok(rendered.includes("- workspace: not applicable"));
  });
});
