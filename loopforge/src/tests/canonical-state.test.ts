/** Tests for canonical-state — state creation and Markdown rendering. */
import { criterionClaims } from "./_helpers.js";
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

  it("propagates sub-goals", () => {
    const state = createCanonicalLoopState(request(), response({
      sub_goals: [
        { id: "sg-1", description: "Task A", status: "pending", declared_at_round: 1, status_changed_at_round: 1, priority: 0 },
      ],
    }), "test.md");
    assert.equal(state.subGoals.length, 1);
    assert.equal(state.subGoals[0].description, "Task A");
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
    assert.equal("estimate" in state.reportedProgress, false);
  });


  it("renders objective and current task", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("Loop Objective"));
    assert.ok(md.includes("Current Task"));
    assert.ok(md.includes(state.objective));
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
    assert.ok(md.includes("Success Criteria"));
    assert.ok(md.includes("c1"));
    assert.ok(md.includes("c2"));
  });

  it("renders objective progress evidence without a subjective percentage", () => {
    const previous = makeLoopRoundResult({
      round: 1,
      agentSuccessClaim: true,
      output_summary: "done",
      constraint_violations: [],
      execution_report: {
        files_changed: ["a.ts"],

        claims: criterionClaims(["c1"], ["c2"]),
      },
    });
    const state = createCanonicalLoopState(request(), response(), "test.md", {
      previousRound: { result: previous, verificationFlags: [], committed: true },
    });
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("Progress Dashboard"));
    assert.ok(md.includes("**Agent-reported criteria**: 1/2"));
    assert.ok(!md.includes("Estimated Completion"));
    assert.ok(md.includes("**Agent-reported files**"));
    assert.ok(!md.includes("Tests (Agent report)"),
      "v4.0.6: no Agent-reported test counts");
    assert.ok(!md.includes("tests_reported"));
    assert.equal("tests" in state.reportedProgress, false);
  });

  it("v4.1.1: renders the authority header and the Loop Memory summary only", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md", {
      loopMemory: loopMemoryView([
        { id: "plan", text: "previous summary" },
      ]),
    });
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("**Authority**: committed typed rounds are the factual source"));
    assert.ok(md.includes("**Evidence**: machine evidence = providers"));
    assert.ok(md.includes("**Loop memory**: summary only"));
    assert.ok(md.includes("### Loop Memory"));
    assert.match(md, /1 entries · 16 chars · hash [a-f0-9]{12}/);
    assert.ok(!md.includes("previous summary"),
      "the memory body has its one home in the prompt, never the state file");
    assert.ok(!md.includes("### Corrections"));
    assert.ok(!md.includes("Changes Since Last Round"));
    assert.ok(md.indexOf("## Recent") < md.indexOf("### Loop Memory"),
      "Loop Memory belongs to the Recent tier");
  });

  it("v4.0.2: discovered constraints stay visible through Active Constraints provenance", () => {
    const state = createCanonicalLoopState(request(), response({
      constraints_active: ["no external deps", "all tests pass", "discovered rule"],
      constraint_metadata: [{
        id: "c-22222222",
        text: "discovered rule",
        last_violated_at_round: 0,
        source: "discovered" as const,
        source_round: 1,
      }],
    }), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("### Active Constraints"));
    assert.ok(md.includes("discovered rule"));
    assert.ok(md.includes("Agent-declared R1; report, not machine-verified"));
    assert.ok(!md.includes("### Discoveries"));
    assert.ok(md.includes("### Loop Memory"));
  });

  it("renders sub-goal dashboard", () => {
    const state = createCanonicalLoopState(request(), response({
      sub_goals: [
        { id: "sg-1", description: "Task A", status: "done", declared_at_round: 1, status_changed_at_round: 3, completed_at_round: 3, priority: 0 },
        { id: "sg-2", description: "Task B", status: "pending", declared_at_round: 2, status_changed_at_round: 2, priority: 1 },
      ],
    }), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("Sub-Goal Dashboard"));
    // v2.8/v3.7.1: active sub-goal IDs render as rows; done/canceled only
    // survive in the counts line.
    assert.ok(md.includes("`sg-2`"), "should render active sub-goal ID in state file");
    assert.ok(!md.includes("`sg-1`"), "done sub-goal rows no longer render in the state file");
    assert.ok(md.includes("1 done"), "done count survives in the dashboard totals line");
  });

  it("renders verification flags", () => {
    const state = createCanonicalLoopState(request({
      verification_flags: [
        { severity: "warn", field: "x", check: "test", detail: "detail text" },
      ],
    }), response(), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(md.includes("Verification"));
    assert.ok(md.includes("detail text"));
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

  it("renders the three tiers in order with derived metadata", () => {
    const state = richState();
    const md = renderCanonicalStateMarkdown(state, { attempt: 2 });
    const idxCurrent = md.indexOf("## Current");
    const idxRecent = md.indexOf("## Recent");
    const idxHistorical = md.indexOf("## Historical Summary");
    assert.ok(idxCurrent >= 0 && idxRecent > idxCurrent && idxHistorical > idxRecent,
      "tiers must render in order: Current → Recent → Historical Summary");
    assert.ok(md.includes("**Schema**: 11"), "state schema marker");
    assert.ok(md.includes("**Derived**: true"), "derived marker in the header");
    assert.ok(md.includes("**Source**: round 2 (attempt 2)"), "attempt marker");
    assert.ok(md.includes("**Authority**: committed typed rounds"));
    assert.ok(md.includes("**Evidence**: machine evidence = providers"));
    assert.match(md, /\*\*State hash\*\*: [a-f0-9]{12}/);
    // Sections are demoted to H3 under their tier.
    const current = md.slice(idxCurrent, idxRecent);
    assert.ok(current.includes("### Loop Objective"), "Current holds the objective");
    assert.ok(current.includes("### Success Criteria"), "Current holds active criteria");
    const recent = md.slice(idxRecent, idxHistorical);
    assert.ok(recent.includes("### Verification"), "Recent holds verification findings");
    const historical = md.slice(idxHistorical);
    assert.ok(historical.includes("### Retired Constraints"), "Historical holds retired constraints");
  });

  it("marks the retry attempt — attempt 2 differs from attempt 1", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    const a1 = renderCanonicalStateMarkdown(state, { attempt: 1 });
    const a2 = renderCanonicalStateMarkdown(state, { attempt: 2 });
    assert.notEqual(a1, a2, "attempt must be visible in the derived view");
    assert.ok(a1.includes("(attempt 1)"));
    assert.ok(a2.includes("(attempt 2)"));
  });

  it("injects the Recovery Brief into Recent only when provided", () => {
    const state = richState();
    const plain = renderCanonicalStateMarkdown(state);
    assert.ok(!plain.includes("Recovery Brief"), "no brief outside a recovery window");
    const withBrief = renderCanonicalStateMarkdown(state, {
      attempt: 1,
      recoveryBrief: ["- rolled back to round 3", "- do not repeat approach A"],
    });
    const idxRecent = withBrief.indexOf("## Recent");
    const idxHistorical = withBrief.indexOf("## Historical Summary");
    assert.ok(idxRecent >= 0 && idxHistorical > idxRecent);
    const recent = withBrief.slice(idxRecent, idxHistorical);
    assert.ok(recent.includes("### Recovery Brief"), "brief renders inside Recent");
    assert.ok(recent.includes("do not repeat approach A"));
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
  /** Response carrying milestones, per-criterion statuses and sub-goals so
   *  the Roadmap has real forward-looking content to render. */
  const fullResponse = (): LoopCompileResponse => response({
    round: 7,
    criterion_statuses: [
      { id: "cr-11111111", text: "all tests pass", verify_with: ["run-tests"], machine: { status: "verified" as const, round: 3 }, agent_claim: null },
      { id: "cr-22222222", text: "no regressions", verify_with: [], machine: null, agent_claim: { outcome: "remaining" as const, round: 2 } },
      { id: "cr-33333333", text: "clean lint", verify_with: [], machine: null, agent_claim: null },
    ],
    sub_goals: [{
      id: "sg-1",
      description: "write auth tests",
      status: "in_progress" as const,
      declared_at_round: 2,
      status_changed_at_round: 4,
      priority: 0,
    }],
  });

  it("omits Roadmap when milestones and criteria are empty", () => {
    const state = createCanonicalLoopState(request(), response(), "test.md");
    const md = renderCanonicalStateMarkdown(state);
    assert.ok(!md.includes("## Roadmap"));
  });

  it("propagates derived machineStatus conditionally and deterministically", () => {
    const req = request();
    const res = response();
    const plain1 = createCanonicalLoopState(req, res, "test.md");
    const plain2 = createCanonicalLoopState(req, res, "test.md");
    assert.equal("machineStatus" in plain1, false, "no derived data → key absent (hash stability)");
    assert.equal(hashCanonicalState(plain1), hashCanonicalState(plain2));

    const derived = () => createCanonicalLoopState(req, res, "test.md", {
      machineStatus: {
        windowRounds: 3,
        machineProgress: "changed",
        changedRounds: 2,
        providers: ["git"],
      },
    });
    const state = derived();
    assert.equal(state.machineStatus?.machineProgress, "changed");
    assert.notEqual(hashCanonicalState(plain1), hashCanonicalState(state));
    assert.equal(hashCanonicalState(state), hashCanonicalState(derived()),
      "same derived input → same hash");
  });
});
