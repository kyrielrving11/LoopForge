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
        contextRequest: "fresh_invocation",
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
    assert.match(response.prompt, /not committed history/i);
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
    assert.match(response.prompt, /### Rejected attempt/);
    assert.match(response.prompt, /redo this round/);
    assert.match(response.prompt, /did not take effect/);
  });

  it("keeps Machine Evidence embedded when the state file is disabled", () => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: false, directory: ".loopforge/state" },
    });
    const loopId = "me-no-state";
    const response = compile(loopId, 2, [
      committedFeedbackRound(1, {
        loopId,
        evidencePosture: richPosture(1),
        contextRequest: "fresh_invocation",
      }),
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

  it("carries invocation, machine evidence and the memory summary as a reference", () => {
    const state = stateFixture();
    assert.equal(state.schemaVersion, CANONICAL_STATE_SCHEMA_VERSION);
    const md = renderCanonicalStateMarkdown(state);
    assert.match(md, /## Invocation[\s\S]*agent requested/);
    assert.match(md, /## Evidence[\s\S]*R2: status insufficient/);
    assert.match(md, /## Evidence[\s\S]*observed changes 2/);
    assert.match(md, /\*\*Loop Memory \(summary\)\*\*: 0 entries/);
    assert.doesNotMatch(md, /Agent-Reported Blockers/);
    assert.doesNotMatch(md, /Progress Dashboard/);
    assert.doesNotMatch(md, /Retry Requirements/);
    assert.doesNotMatch(md, /Current User Instruction/);
  });

  it("keeps the machine and claim axes visibly separate", () => {
    const md = renderCanonicalStateMarkdown(stateFixture());
    assert.match(md, /machine: verified @R5/);
    assert.match(md, /claim: met @R2/);
    assert.match(md, /claim: remaining @R3/);
  });
});
