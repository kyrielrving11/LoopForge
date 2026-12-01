/** Tests for canonical-state — state creation and Markdown rendering. */
import { criterionClaims, fixtureEvidencePosture } from "./_helpers.js";
import { installTestCommandProvider } from "./_helpers.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createCanonicalLoopState,
  renderCanonicalStateMarkdown,
  hashCanonicalState,
  stableStringify,
  CANONICAL_STATE_SCHEMA_VERSION,
} from "../canonical-state.js";
import { getPolicy, resetPolicy, setPolicyForTest } from "../policy.js";
import { loopMemoryView } from "../loop-memory.js";
import {
  makeLoopCompileRequest,
  makeLoopCompileResponse,
  makeLoopObjective,
  makeLoopRoundResult,
  type LoopCompileRequest,
  type LoopCompileResponse,
} from "../protocol.js";

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

function request(overrides: Partial<LoopCompileRequest> = {}): LoopCompileRequest {
  return makeLoopCompileRequest({
    loop_id: "test-loop",
    round: 2,
    task: "Fix bugs in auth module",
    max_rounds: 20,
    ...overrides,
  });
}

function response(overrides: Partial<LoopCompileResponse> = {}): LoopCompileResponse {
  return makeLoopCompileResponse({
    loop_id: "test-loop",
    round: 2,

    loop_objective: makeLoopObjective({
      objective: "Fix bugs in auth module",
      success_criteria: ["all tests pass", "no regressions"],
      hard_constraints: ["no external deps"],
      loop_id: "test-loop",
    }),
    constraints_active: ["no external deps", "all tests pass"],
    ...overrides,
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// stableStringify
// ═══════════════════════════════════════════════════════════════════════════

describe("stableStringify", () => {
  it("produces deterministic output for object keys", () => {
    const a = stableStringify({ b: 1, a: 2 });
    const b = stableStringify({ a: 2, b: 1 });
    assert.equal(a, b);
  });

  it("handles arrays", () => {
    const result = stableStringify([3, 1, 2]);
    assert.equal(result, "[3,1,2]");
  });

  it("handles nested objects", () => {
    const result = stableStringify({ z: { b: 2, a: 1 }, y: 3 });
    assert.ok(result.includes('"a":1'));
    assert.ok(result.includes('"b":2'));
  });

  it("handles null", () => {
    assert.equal(stableStringify(null), "null");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// hashCanonicalState
// ═══════════════════════════════════════════════════════════════════════════

describe("hashCanonicalState", () => {
  it("produces same hash for equivalent state", () => {
    const req = request();
    const res = response();
    const state1 = createCanonicalLoopState(req, res, "test.md");
    const state2 = createCanonicalLoopState(req, res, "test.md");
    assert.equal(hashCanonicalState(state1), hashCanonicalState(state2));
  });

  it("produces different hash for different state", () => {
    const req = request();
    const state1 = createCanonicalLoopState(req, response(), "a.md");
    const state2 = createCanonicalLoopState(req, response({ round: 3 }), "b.md");
    assert.notEqual(hashCanonicalState(state1), hashCanonicalState(state2));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// createCanonicalLoopState
// ═══════════════════════════════════════════════════════════════════════════

describe("createCanonicalLoopState", () => {
  it("sets schema version", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    assert.equal(state.schemaVersion, CANONICAL_STATE_SCHEMA_VERSION);
  });

  it("propagates loopId and round", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    assert.equal(state.loopId, "test-loop");
    assert.equal(state.round, 2);
  });

  it("propagates objective from response", () => {
    const state = createCanonicalLoopState(request(), response({
      loop_objective: makeLoopObjective({
        objective: "Complete all subtasks",
        success_criteria: ["c1", "c2"],
        hard_constraints: ["h1"],
        loop_id: "test-loop",
      }),
    }), "test.md");
    assert.equal(state.objective, "Complete all subtasks");
    assert.deepEqual(state.successCriteria, ["c1", "c2"]);
    assert.deepEqual(state.hardConstraints, ["h1"]);
  });

  it("falls back to task when objective is missing", () => {
    const state = createCanonicalLoopState(request(), response({
      loop_objective: null,
    }), "test.md");
    assert.equal(state.objective, "Fix bugs in auth module");
  });

  it("propagates constraints from response", () => {
    const state = createCanonicalLoopState(request(), response({
      constraints_active: ["c1", "c2"],
      constraints_retired: ["old"],
    }), "test.md");
    assert.deepEqual(state.activeConstraints, ["c1", "c2"]);
    assert.deepEqual(state.retiredConstraints, ["old"]);
  });

  it("uses maxRounds from request when provided", () => {
    const state = createCanonicalLoopState(request({ max_rounds: 50 }), response(), "test.md");
    assert.equal(state.maxRounds, 50);
  });

  it("defaults maxRounds to the policy default (200)", () => {
    const state = createCanonicalLoopState(request({ max_rounds: undefined }), response(), "test.md");
    assert.equal(state.maxRounds, 200);
  });

  it("propagates verification flags", () => {
    const state = createCanonicalLoopState(request({
      verification_flags: [
        { severity: "warn", field: "test", check: "c1", detail: "detail" },
      ],
    }), response(), "test.md");
    assert.equal(state.verificationFlags.length, 1);
  });

  it("handles empty state without errors", () => {
    const state = createCanonicalLoopState(request(), response({
      loop_objective: null,
    }), "test.md");
    assert.ok(state.objective);
  });


  it("states the invocation span exactly as the prompt header does", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    // A recovered invocation starts at its own round: one round so far, not
    // the round number.
    const md = renderCanonicalStateMarkdown({
      ...state,
      round: 4,
      context: {
        round: 4,
        attempt: 1,
        mode: "fresh_invocation",
        reason: "invocation_recovery",
        invocationStartRound: 4,
      },
    });
    assert.ok(md.includes("- started round 4; 1 round(s) so far"));
    assert.ok(!md.includes("4 round(s) so far"));
    assert.ok(!md.includes("retry lessons carried"),
      "an attempt-1 invocation recovery has no retry lessons");
  });

  it("renders the working objective under Governance and no round instruction", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("## Governance"));
    assert.ok(md.includes("### Working Objective"));
    assert.ok(md.includes(state.objective));
    assert.ok(!md.includes("Current Task"));
    assert.ok(!md.includes("Current User Instruction"));
  });

  it("renders success criteria", () => {
    const state = createCanonicalLoopState(request(), response({
      loop_objective: makeLoopObjective({
        objective: "test",
        success_criteria: ["c1", "c2"],
        hard_constraints: [],
        loop_id: "test-loop",
      }),
    }), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("## Criteria"));
    assert.ok(md.includes("c1"));
    assert.ok(md.includes("c2"));
  });

  it("renders objective progress evidence without a subjective percentage", () => {
    const previous = makeLoopRoundResult({
      round: 1,
      output_summary: "done",
      claims: criterionClaims(["c1"], ["c2"]),
    });
    const state = createCanonicalLoopState(request(), response(), "test.md", {
      previousRound: { result: previous, verificationFlags: [], committed: true },
    });
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(!md.includes("Progress Dashboard"),
      "v4.1.1: the claim-derived dashboard is deleted");
    assert.ok(!md.includes("Agent-reported criteria"));
    assert.ok(!md.includes("Tests (Agent report)"),
      "v4.0.6: no Agent-reported test counts");
    assert.ok(!md.includes("tests_reported"));
  });

  it("v4.1.1: renders a one-line derived-reference preamble and the memory summary only", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md", {
      loopMemory: loopMemoryView([
        { id: "plan", text: "previous summary", round: 1 },
      ]),
    });
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("> Derived reference, not authority and not memory."));
    assert.match(md, /\*\*Loop Memory \(summary\)\*\*: 1 entries · 16 chars · hash [a-f0-9]{12}/);
    assert.ok(!md.includes("previous summary"),
      "the memory body has its one home in the prompt, never the state file");
    assert.ok(!md.includes("## Current"));
    assert.ok(!md.includes("## Recent"));
  });

  it("v4.0.2: discovered constraints stay visible through Active Constraints provenance", () => {
    const state = createCanonicalLoopState(request(), response({
      constraints_active: ["no external deps", "all tests pass", "discovered rule"],
      constraint_metadata: [{
        id: "c-22222222",
        text: "discovered rule",
        source: "discovered" as const,
        source_round: 1,
      }],
    }), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("### Active Constraints"));
    assert.ok(md.includes("discovered rule"));
    assert.ok(md.includes("Agent-declared R1; report, not machine-verified"));
    assert.ok(!md.includes("### Discoveries"));
  });


  it("always ends with a newline", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.endsWith("\n"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.7.1 — state-file tiering (Current / Recent / Historical Summary)
// ═══════════════════════════════════════════════════════════════════════════

describe("state-file tiering (v3.7.1)", () => {
  // A state with content in every tier: verification flags → Recent,
  // milestones → Historical, objective/constraints → Current.
  function richState() {
    return createCanonicalLoopState(request({
      verification_flags: [
        { severity: "warn", field: "x", check: "c1", detail: "flag detail" },
      ],
    }), response({
      constraints_retired: ["old rule"],
    }), "test.md");
  }

  it("renders each evidence row once, with its own round prefix", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md", {
      evidenceHistory: [fixtureEvidencePosture(2)],
    });
    const md = renderCanonicalStateMarkdown(state);
    const evidence = md.slice(md.indexOf("## Evidence"), md.indexOf("## Recovery"));
    assert.ok(evidence.includes("- commands: none"),
      "the evidence row states its observations");
    assert.ok(evidence.includes("- R2\n"), "the row is labeled with its round");
    assert.ok(!evidence.includes("R2: R2:"), "the round prefix is not duplicated");
  });

  it("lists committed governance rejections as the finding history, never the in-flight retry", () => {
    const state = createCanonicalLoopState(request({
      verification_flags: [{
        severity: "error",
        field: "outcome",
        check: "required_command_failed",
        detail: "IN_FLIGHT_DETAIL",
      }],
    }), response(), "test.md", {
      rejectionHistory: [{
        round: 2,
        attempt: 1,
        checkId: "required_command_failed",
        reason: "Agent claims success but required command \"unit\" failed (exit 1)",
        findingIds: ["f-1234abcd"],
      }],
    });
    const md = renderCanonicalStateMarkdown(state);
    const findings = md.slice(md.indexOf("## Findings"));
    assert.ok(findings.includes(
      "- R2.1 rejected `required_command_failed`: Agent claims success but " +
      "required command \"unit\" failed (exit 1) [`f-1234abcd`]"),
    findings);
    assert.ok(!findings.includes("IN_FLIGHT_DETAIL"),
      "the held retry's findings live in the retry prompt only");
  });

  it("states no findings without a committed rejection and caps a long history", () => {
    const none = renderCanonicalStateMarkdown(createCanonicalLoopState(request({
      verification_flags: [{
        severity: "error", field: "outcome", check: "required_command_failed",
        detail: "IN_FLIGHT_DETAIL",
      }],
    }), response(), "test.md"));
    assert.ok(none.slice(none.indexOf("## Findings")).startsWith("## Findings\n\n- none"));

    const many = Array.from({ length: 12 }, (_, index) => ({
      round: index + 1,
      attempt: 1,
      checkId: "required_command_failed",
      reason: `reason <${index + 1}>`,
      findingIds: [],
    }));
    const md = renderCanonicalStateMarkdown(createCanonicalLoopState(
      request(), response(), "test.md", { rejectionHistory: many }));
    const findings = md.slice(md.indexOf("## Findings"));
    assert.ok(findings.includes("(+2 earlier rejection(s);"));
    assert.ok(!findings.includes("reason <1>") && !findings.includes("reason <2>"));
    assert.ok(findings.includes("reason <3>") && findings.includes("reason <12>"));
  });

  it("labels every listed posture by round and states the last workspace change once", () => {
    const changed = { status: "observed" as const, changedPathCount: 1, headMoved: false };
    const state = createCanonicalLoopState(request(), response(), "test.md", {
      evidenceHistory: [
        fixtureEvidencePosture(1, { workspace: changed }),
        fixtureEvidencePosture(2, { workspace: changed }),
        fixtureEvidencePosture(3),
      ],
      lastWorkspaceChangeRound: 2,
    });
    const md = renderCanonicalStateMarkdown(state);
    const evidence = md.slice(md.indexOf("## Evidence"), md.indexOf("## Recovery"));
    for (const round of [1, 2, 3]) {
      assert.ok(evidence.includes(`- R${round}\n`), `R${round} is labeled`);
    }
    assert.equal(
      evidence.split("last observed workspace change").length - 1, 1,
      "the branch-level fact renders exactly once");
    assert.ok(evidence.includes("- last observed workspace change: R2"));
  });

  it("renders the fixed reference sections in order", () => {
    const md = renderCanonicalStateMarkdown(richState());
    const order = [
      "## Governance", "## Criteria", "## Evidence", "## Recovery",
      "## Invocation", "## Capability", "## Findings",
    ];
    let last = -1;
    for (const heading of order) {
      const index = md.indexOf(heading);
      assert.ok(index > last, `${heading} must render after the previous section`);
      last = index;
    }
  });

  it("injects the Recovery Brief under Recovery only when provided", () => {
    const state = richState();
    const plain = renderCanonicalStateMarkdown(state);
    assert.ok(!plain.includes("rolled back to round 3"));
    const withBrief = renderCanonicalStateMarkdown(state, {
      recoveryBrief: ["- rolled back to round 3", "- do not repeat approach A"],
    });
    const recovery = withBrief.slice(
      withBrief.indexOf("## Recovery"),
      withBrief.indexOf("## Invocation"),
    );
    assert.ok(recovery.includes("rolled back to round 3"));
    assert.ok(recovery.includes("do not repeat approach A"));
  });

  it("produces byte-identical content for identical state and attempt", () => {
    const state = richState();
    const first = renderCanonicalStateMarkdown(state, { attempt: 1 });
    const second = renderCanonicalStateMarkdown(state, { attempt: 1 });
    assert.equal(first, second);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.3 — Roadmap view + derived state propagation
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.3 — Roadmap and derived state", () => {
  it("omits Roadmap when milestones and criteria are empty", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(!md.includes("## Roadmap"));
  });

  it("propagates the last workspace-change round deterministically", () => {
    const req = request();
    const res = response();
    const plain1 = createCanonicalLoopState(req, res, "test.md");
    const plain2 = createCanonicalLoopState(req, res, "test.md");
    assert.equal(plain1.lastWorkspaceChangeRound, null);
    assert.equal(hashCanonicalState(plain1), hashCanonicalState(plain2));

    const derived = () => createCanonicalLoopState(req, res, "test.md", {
      lastWorkspaceChangeRound: 7,
    });
    const state = derived();
    assert.equal(state.lastWorkspaceChangeRound, 7);
    assert.notEqual(hashCanonicalState(plain1), hashCanonicalState(state));
    assert.equal(hashCanonicalState(state), hashCanonicalState(derived()),
      "same derived input → same hash");
  });
});
