/** v4.0.3 — prompt/state projection of evidence posture and bounded memory.
 *
 *  These tests pin the invariants the release exists to deliver:
 *  - Machine Evidence is the persisted posture, never a re-derivation;
 *  - the state file is a complete current-governance recovery surface, with
 *    Agent reports and machine facts explicitly separated;
 *  - historical Agent text is always data, never an instruction.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { deriveCriterionId } from "../token-utils.js";

import { compileLoop } from "../loop-compiler.js";
import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import {
  makeLoopCompileRequest,
  makeLoopCompileResponse,
  makeLoopObjective,
  makeLoopRoundResult,
  type EvidencePosture,
} from "../protocol.js";
import {
  CANONICAL_STATE_SCHEMA_VERSION,
  createCanonicalLoopState,
  renderCanonicalStateMarkdown,
} from "../canonical-state.js";
import {
  committedFeedbackRound,
  fixtureEvidencePosture,
} from "./_helpers.js";

afterEach(() => resetPolicy());

/** A posture with every surface populated. It is a rendering fixture, not a
 *  derivation input. */
function richPosture(round: number): EvidencePosture {
  return fixtureEvidencePosture(round, {
    status: "insufficient",
    verificationConfigured: true,
    workspace: { status: "observed", changedPathCount: 2, headMoved: null },
    files: { reconciliation: "mismatch", reported: 1, observed: 2 },
    providers: [{ providerId: "git", kind: "git", status: "observed" }],
    commands: [
      { commandId: "verify", status: "passed", required: true },
      { commandId: "lint", status: "observed", required: false },
    ],
    acceptance: {
      criteria: [{
        id: "cr-11111111",
        status: "insufficient",
        commands: ["verify"],
        reasons: ["command verify produced no after-phase observation"],
      }],
      verifiedCount: 0,
      insufficientCount: 1,
      contradictedCount: 0,
    },
    findings: [{
      id: "f-11111111",
      check: "evidence_integrity",
      severity: "warn",
    }],
  });
}

function compile(loopId: string, round: number, results: unknown[], overrides = {}) {
  return compileLoop(
    makeLoopCompileRequest({
      loop_id: loopId,
      round,
      task: "Continue",
      ...overrides,
    }),
    { results },
  );
}

describe("v4.0.3 — Machine Evidence in the prompt", () => {
  it("renders no Machine Evidence on the first round", () => {
    const response = compile("me-first", 1, []);
    assert.ok(!response.prompt.includes("### Machine Evidence"));
    assert.ok(response.prompt.includes("0 entries"),
      "an empty Loop Memory still renders");
  });

  it("renders the previous committed posture, not a re-derivation", () => {
    const loopId = "me-previous";
    const response = compile(loopId, 2, [
      committedFeedbackRound(1, {
        loopId,
        evidencePosture: richPosture(1),
      }),
    ]);
    const prompt = response.prompt;
    assert.match(prompt, /Machine Evidence — previous committed round R1/);
    assert.match(prompt, /status: insufficient \(evidence coverage, not task success\)/);
    assert.match(prompt, /machine_backed_success: false/);
    assert.match(prompt, /workspace: observed changes 2; agent-reported files: 1 \(mismatch\)/);
    assert.match(prompt, /acceptance: verified 0, insufficient 1, contradicted 0/);
    assert.match(prompt, /`cr-11111111`: insufficient \(commands: verify\)/);
    assert.match(prompt, /verify=passed \(required\)/);
    assert.match(prompt, /git \(git\)=observed/);
    assert.match(prompt, /evidence_integrity \(warn\)/);
    assert.match(prompt, /not a judgment of the Agent's work/);
  });

  it("renders both committed and rejected-attempt evidence on a fresh retry", () => {
    const loopId = "me-retry";
    const response = compile(loopId, 3, [
      committedFeedbackRound(1, { loopId }),
      committedFeedbackRound(2, { loopId, evidencePosture: richPosture(2) }),
    ], {
      attempt: 2,
      consecutive_rejections: 2,
      rejection_notice: "redo this round",
      retry_evidence_posture: richPosture(3),
    });
    assert.equal(response.prompt_artifact?.contextMode, "fresh_invocation");
    assert.match(response.prompt, /Machine Evidence — previous committed round R2/);
    assert.match(response.prompt, /Machine Evidence — rejected attempt \(not committed\)/);
    assert.match(response.prompt, /not committed history/);
  });

  it("renders no Machine Evidence on an L0 same-round retry", () => {
    const loopId = "me-l0";
    const response = compile(loopId, 2, [
      committedFeedbackRound(1, { loopId, evidencePosture: richPosture(1) }),
    ], {
      attempt: 2,
      invocation_start_round: 2,
      rejection_notice: "redo this round",
      retry_evidence_posture: richPosture(2),
    });
    assert.equal(response.prompt_artifact?.contextMode, "same_round_retry");
    assert.ok(!response.prompt.includes("### Machine Evidence"));
    assert.match(response.prompt, /Retry Requirements/);
    assert.match(response.prompt, /redo this round/);
  });

  it("keeps Machine Evidence embedded when the state file is disabled", () => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: false, directory: ".loopforge/state" },
    });
    const loopId = "me-no-state";
    const response = compile(loopId, 2, [
      committedFeedbackRound(1, { loopId, evidencePosture: richPosture(1) }),
    ]);
    assert.equal(response.state_file_content, undefined);
    assert.ok(!response.prompt.toLowerCase().includes("state file"),
      "no pointer or implied fallback to a file that does not exist");
    assert.match(response.prompt, /Machine Evidence — previous committed round R1/);
  });
});

describe("v4.0.3 — state file recovery surface", () => {
  function stateFixture() {
    const request = makeLoopCompileRequest({
      loop_id: "state-surface",
      round: 3,
      task: "Continue",
      max_rounds: 20,
      rejection_notice: "redo this round",
    });
    const response = makeLoopCompileResponse({
      loop_id: "state-surface",
      round: 3,

      loop_objective: makeLoopObjective({
        objective: "Ship auth",
        success_criteria: ["all tests pass", "no regressions", "lint clean"],
        hard_constraints: ["no runtime deps"],
      }),
      constraints_active: ["all tests pass", "no regressions", "lint clean", "no runtime deps"],
      constraints_retired: ["old rule"],
      constraint_metadata: [],
      criterion_statuses: [
        {
          id: "cr-11111111", text: "all tests pass", verify_with: ["verify"],
          machine: { status: "verified", round: 5 }, agent_claim: null,
        },
        {
          id: "cr-22222222", text: "no regressions", verify_with: [],
          machine: null, agent_claim: { outcome: "met", round: 2 },
        },
        {
          id: "cr-33333333", text: "lint clean", verify_with: [],
          machine: null, agent_claim: { outcome: "remaining", round: 3 },
        },
      ],
      warnings: ["compile warning one"],
    });
    const previous = makeLoopRoundResult({
      round: 2,
      agentSuccessClaim: false,
      output_summary: "partial",
      constraint_violations: ["violated rule x"],
      resolved_open_question_ids: ["oq-000000000000", "oq-000000000001"],
      blocker: "blocked by missing credential",
      execution_report: {
        files_changed: ["src/a.ts"],

        claims: [{ id: deriveCriterionId("lint clean"), outcome: "remaining" }],
      },
    });
    return createCanonicalLoopState(request, response, "state.md", {
      previousRound: {
        result: previous,
        verificationFlags: [],
        committed: true,
        view: { evidencePosture: richPosture(2) },
      },
      context: {
        round: 3,
        attempt: 1,
        mode: "fresh_invocation",
        reason: "agent_requested",
        invocationStartRound: 3,
      },
    });
  }

  it("carries context, retry notice, warnings and the machine evidence", () => {
    const state = stateFixture();
    assert.equal(state.schemaVersion, CANONICAL_STATE_SCHEMA_VERSION);
    const md = renderCanonicalStateMarkdown(state);
    assert.match(md, /\*\*Context\*\*: clean context — agent requested \(fresh_invocation; agent_requested; Loop Memory and governance carried\), attempt 1/);
    assert.match(md, /### Retry Requirements[\s\S]*redo this round/);
    assert.match(md, /### Compile Warnings[\s\S]*compile warning one/);
    assert.match(md, /### Machine Evidence[\s\S]*observed changes 2/);
    assert.match(md, /### Agent-Reported Blockers[\s\S]*violated rule x/);
    assert.match(md, /### Agent-Reported Blockers[\s\S]*blocked by missing credential/);
    assert.match(md, /### Agent-Reported Remaining Criteria/);
    assert.match(md, /### Agent-Reported Resolutions[\s\S]*2 open question\(s\) resolved/);
    assert.match(md, /### Agent-Reported Resolutions[\s\S]*oq-000000000000/);
    assert.match(md, /### Loop Memory[\s\S]*0 entries/);
  });

  it("keeps Agent reports and machine facts visibly separate", () => {
    const md = renderCanonicalStateMarkdown(stateFixture());
    assert.match(md, /\*\*Agent-reported criteria\*\*: 0\/1/);
    assert.match(md, /\*\*Machine-verified bound criteria\*\*: 1\/1 \(3 criteria total\)/,
      "claimed criteria never count as machine-verified");
    assert.match(md, /\*\*Agent-reported files\*\*/);
    assert.match(md, /\*\*Observed changes \(last committed round\)\*\*: 2/);
    assert.match(md, /\*\*Files reconciliation\*\*: mismatch/);
    assert.match(md, /machine: verified @R5/);
    assert.match(md, /claim: met @R2/);
    assert.match(md, /claim: remaining @R3/);
  });
});
