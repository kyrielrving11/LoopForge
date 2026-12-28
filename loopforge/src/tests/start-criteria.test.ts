/** v3.9.4 — initial success criteria are real `cr-*` anchors. */

import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import {
  StartCriteriaError,
  normalizeStartCriteria,
} from "../mcp/round-lifecycle.js";
import {
  MemoryLoopStore,
  DEFAULT_SUCCESS_CRITERION,
  evaluationFor,
  installFailingRequiredCommand,
} from "./_helpers.js";
import { toolNext } from "./_helpers.js";
import { resetPolicy, getPolicy } from "../policy.js";
import { deriveCriterionId } from "../token-utils.js";
import { compileLoop } from "../loop-compiler.js";
import {
  makeLoopCompileRequest,
  makeLoopObjective,
} from "../protocol.js";

const AUTH = "The login flow rejects bad credentials";
const API = "The API returns a typed error for every failure";
const AUTH_ID = deriveCriterionId(AUTH);
const API_ID = deriveCriterionId(API);

describe("v3.9.4 — start criteria normalization", () => {
  beforeEach(() => resetPolicy());

  it("drops empty and duplicate normalized text with warnings", () => {
    const result = normalizeStartCriteria([
      "  " + AUTH + " ",
      "",
      "  ",
      "the login flow   rejects bad credentials",
    ]);
    assert.deepEqual(result.criteria, [AUTH]);
    assert.equal(result.warnings.length, 2);
    assert.ok(result.warnings.some((warning) => warning.includes("start_criteria_empty")));
    assert.ok(result.warnings.some((warning) => warning.includes("start_criteria_duplicate")));
  });

  it("rejects non-array and non-string entries structurally", () => {
    assert.throws(() => normalizeStartCriteria("nope"), StartCriteriaError);
    assert.throws(() => normalizeStartCriteria(["ok", 42]), StartCriteriaError);
  });

  it("rejects excess distinct criteria before creating acceptance", () => {
    getPolicy().evolution.max_start_criteria = 1;
    assert.throws(() => normalizeStartCriteria([AUTH, API]), /max_start_criteria/);
  });

  it("omitting the field keeps the existing default criterion", async () => {
    const mgr = new SessionManager(new MemoryLoopStore());
    try {
      const started = await TOOL_HANDLERS.loopforge_start(mgr, { task: "Audit the API" });
      const prompt = String(started.prompt ?? "");
      assert.match(prompt, /select=task/);
      assert.ok(!prompt.includes(DEFAULT_SUCCESS_CRITERION));
      const held = mgr.get(String(started.sessionId))!.roundSnapshot!;
      assert.deepEqual(held.operatorAcceptance!.success_criteria, [DEFAULT_SUCCESS_CRITERION]);
      assert.ok(held.promptArtifact!.coverage.onDemand.includes(deriveCriterionId(DEFAULT_SUCCESS_CRITERION)));
    } finally {
      mgr.close();
    }
  });
});

describe("v3.9.4 — initial criteria become the objective's anchors", () => {
  beforeEach(() => resetPolicy());

  it("preserves every supplied criterion and its stable id behind one task route", async () => {
    const mgr = new SessionManager(new MemoryLoopStore());
    try {
      const started = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Build the auth module",
        criteria: [AUTH, API],
      });
      const prompt = String(started.prompt ?? "");
      assert.match(prompt, /select=task/);
      for (const text of [AUTH_ID, API_ID, AUTH, API]) assert.ok(!prompt.includes(text));
      const session = mgr.get(String(started.sessionId));
      const acceptance = session?.roundSnapshot?.operatorAcceptance;
      assert.deepEqual(session!.roundSnapshot!.promptArtifact!.coverage.onDemand, [AUTH_ID, API_ID].sort());
      const declared = mgr.getSourceView(session!.loopId, "current", { select: "task" });
      for (const text of [AUTH, API]) assert.ok(JSON.stringify(declared).includes(text));
      assert.deepEqual(acceptance?.success_criteria, [AUTH, API]);
    } finally {
      mgr.close();
    }
  });

  it("keeps the initial criteria through a round-1 retry", async () => {
    const mgr = new SessionManager(new MemoryLoopStore());
    try {
      const started = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Build the auth module",
        criteria: [AUTH],
      });
      const sessionId = String(started.sessionId);
      const roundId = String(started.roundId);
      // v4.1.4: a success declaration contradicted by a failed required
      // command is the rejection fixture.
      installFailingRequiredCommand();
      const rejected = await toolNext(mgr, {
        sessionId,
        roundId,
        evaluation: evaluationFor({
          decision: "complete",
          outputSummary: "Claimed success while the required command failed.",
        }),
      });
      assert.equal(rejected.enforcementAction, "reject");
      const retryPrompt = String(rejected.prompt ?? "");
      assert.ok(!retryPrompt.includes(AUTH_ID));
      assert.match(retryPrompt, /select=task/);
      assert.ok(mgr.get(sessionId)!.roundSnapshot!.promptArtifact!.coverage.onDemand.includes(AUTH_ID));
    } finally {
      mgr.close();
    }
  });

  it("keeps operator criteria immutable", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "operator-criterion",
      round: 1,
      task: "Build auth",
      loop_objective: makeLoopObjective({
        objective: "Build auth",
        success_criteria: ["Old criterion"],
        hard_constraints: [],
        loop_id: "operator-criterion",
      }),
      constraints_from_plan: ["Old criterion"],
    }), null);
    assert.deepEqual(response.loop_objective?.success_criteria, ["Old criterion"]);
    assert.ok(response.constraints_active.includes("Old criterion"));
    assert.ok(response.criterion_statuses?.some((criterion) => criterion.text === "Old criterion"));
  });

  it("maps a bad criteria argument to invalid_argument at the tool boundary", async () => {
    const mgr = new SessionManager(new MemoryLoopStore());
    try {
      const notArray = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Build the auth module",
        criteria: "not-an-array",
      });
      assert.equal(notArray.error, "invalid_argument");

      const notString = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Build the auth module",
        criteria: ["ok", 42],
      });
      assert.equal(notString.error, "invalid_argument");
    } finally {
      mgr.close();
    }
  });
});

it("excess acceptance and malformed start fields leave the loop id unused", async () => {
  resetPolicy();
  const store = new MemoryLoopStore();
  const mgr = new SessionManager(store);
  const loopId = "criteria-boundary";
  const criteria = Array.from({length:13}, (_, i) => "criterion " + i);
  try {
    for (const invalid of [{criteria}, {task:42}, {constraints:"x"}, {loopId:42}, {criterionBindings:{}}]) {
      const result = await TOOL_HANDLERS.loopforge_start(mgr, {loopId, task:AUTH, ...invalid});
      assert.equal(result.error, "invalid_argument");
      assert.deepEqual(store.listEntries(loopId), []);
    }
    assert.ok((await mgr.create({loopId,task:AUTH,criteria:criteria.slice(0,12)})).prompt);
  } finally { mgr.close(); resetPolicy(); }
});
