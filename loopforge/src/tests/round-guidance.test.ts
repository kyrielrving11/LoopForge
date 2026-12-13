/** v4.0.4 — ONE runtime round/context guidance source, and its pointer-only
 *  skill. These tests prevent the skill and the runtime from growing two
 *  different rule sets.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  COMPRESSED_PROMPT_ROUTING,
  CONTEXT_CONTINUITY_RULES,
  CONTEXT_MODE_DESCRIPTION,
  HOST_INVOCATION_CONTRACT,
  ROUND_BOUNDARY_NON_BOUNDARIES,
  ROUND_BOUNDARY_PRINCIPLE,
  ROUND_BOUNDARY_SIZING,
  ROUND_BOUNDARY_INVOCATION_LOST,
  ROUND_BOUNDARY_SUBMISSION,
  ROUND_WORK_LOGIC,
  OPERATOR_ASSISTANCE_GUIDANCE,
  formatContextBoundaryLabel,
  renderInvocationLostCheck,
  renderInvocationSpan,
  renderRoundGuidance,
} from "../round-guidance.js";
import { promptContextPairIssue } from "../context-boundary.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
import { TOOL_SCHEMAS } from "../mcp/tools.js";
import { fieldGuideDescription } from "../submission-guidance.js";

const SKILL_DIR = resolve(process.cwd(), "skills", "forge");

function skillFile(relative: string): string {
  return readFileSync(resolve(SKILL_DIR, relative), "utf-8");
}

describe("v4.0.4 — runtime round guidance", () => {
  it("renders every boundary rule from the shared constants", () => {
    const prompt = renderRoundGuidance("prompt");
    for (const sentence of [
      ROUND_BOUNDARY_PRINCIPLE,
      ROUND_BOUNDARY_SIZING,
      ROUND_BOUNDARY_SUBMISSION,
      ROUND_BOUNDARY_NON_BOUNDARIES,
      OPERATOR_ASSISTANCE_GUIDANCE,
    ]) {
      assert.ok(prompt.includes(sentence), "prompt guidance must use the shared constant");
    }
    assert.match(ROUND_BOUNDARY_SUBMISSION, /should_continue/);
    assert.match(ROUND_BOUNDARY_SUBMISSION, /partial\/failed continue/);
    assert.match(ROUND_BOUNDARY_PRINCIPLE, /reviewable work slice/);
    assert.match(ROUND_BOUNDARY_PRINCIPLE, /coherent result/);
    assert.match(ROUND_BOUNDARY_PRINCIPLE, /checkable/);
    assert.match(ROUND_BOUNDARY_SIZING, /stable/);
    assert.match(ROUND_BOUNDARY_SIZING, /remaining work is separable/);
    assert.match(ROUND_BOUNDARY_SUBMISSION, /gate retries illegal stops/);
    assert.match(ROUND_BOUNDARY_SUBMISSION, /maxRounds stops/);
    assert.match(OPERATOR_ASSISTANCE_GUIDANCE, /loopforge_operator_assist/);
    for (const phrase of [
      "may sketch a simple, adjustable plan",
      "requirements and known dependencies",
      "Do not try to enumerate every stage in advance",
      "revise the plan as new information appears",
      "semantically coherent stage or natural sub-slice",
      "merging tightly coupled work",
      "stable enough to support follow-on work",
      "overall task or some tests remain incomplete",
      "Tests validate changes",
      "The first submission need not wait for every requirement",
    ]) {
      assert.ok(ROUND_WORK_LOGIC.includes(phrase),
        `work logic must state: ${phrase}`);
    }
    assert.ok(prompt.length <= 500,
      `fresh prompt guidance must stay <= 500 chars, got ${prompt.length}`);
    assert.ok(!prompt.includes(CONTEXT_CONTINUITY_RULES),
      "the host-only continuity contract is not repeated in the prompt");
    assert.ok(CONTEXT_CONTINUITY_RULES.includes(HOST_INVOCATION_CONTRACT),
      "the server continuity contract composes the host invocation contract");
    assert.ok(renderRoundGuidance("server").includes(HOST_INVOCATION_CONTRACT),
      "the server density carries the host invocation contract");
    assert.ok(!prompt.includes(HOST_INVOCATION_CONTRACT),
      "the host-only contract is not repeated in the per-round prompt");
    assert.ok(!CONTEXT_CONTINUITY_RULES.includes(
      "carry only the prompt, loopId, session",
    ), "the ambiguous carry-only sentence is gone");
  });

  it("the host contract separates cleared conversation, kept runtime and unmanaged state", () => {
    for (const phrase of [
      "model conversation",
      "previous model transcript",
      "uncommitted reasoning",
      "logical session",
      "MCP connection",
      "tool processes",
      "installed skill files",
      "provider prompt/KV caches",
      "implicit model habits",
      "explicit host configuration",
    ]) {
      assert.ok(HOST_INVOCATION_CONTRACT.includes(phrase),
        `host contract must state: ${phrase}`);
    }
    assert.ok(!/LoopForge clears/i.test(HOST_INVOCATION_CONTRACT),
      "the contract never claims LoopForge clears provider caches");
    assert.match(HOST_INVOCATION_CONTRACT, /not a LoopForge fact/);
  });

  it("the contextMode description names every legal reason", () => {
    for (const reason of [
      "first_round",
      "agent_requested",
      "agent_continuation",
      "recovery_redo",
      "rejection_escalation",
      "invocation_recovery",
      "enforcement_retry",
    ]) {
      assert.ok(CONTEXT_MODE_DESCRIPTION.includes(reason),
        `contextMode description must name: ${reason}`);
    }
    assert.ok(!CONTEXT_MODE_DESCRIPTION.includes(
      "fresh_invocation starts clean context at rejection escalation",
    ));
    assert.match(CONTEXT_MODE_DESCRIPTION, /model conversation/);
    assert.match(CONTEXT_MODE_DESCRIPTION, /host runtime/);
  });

  it("the server instructions carry the boundary rules and the host contract", () => {
    for (const sentence of [
      ROUND_BOUNDARY_PRINCIPLE,
      ROUND_BOUNDARY_SIZING,
      ROUND_BOUNDARY_SUBMISSION,
      ROUND_BOUNDARY_NON_BOUNDARIES,
      ROUND_WORK_LOGIC,
      CONTEXT_CONTINUITY_RULES,
    ]) {
      assert.ok(SERVER_INSTRUCTIONS.includes(sentence),
        "server instructions must use the shared guidance");
    }
    assert.ok(SERVER_INSTRUCTIONS.includes(renderRoundGuidance("server")));
    assert.ok(!SERVER_INSTRUCTIONS.includes("agent-process boundary"));
    assert.ok(!SERVER_INSTRUCTIONS.includes("outer agent rounds"));
  });

  it("maps every legal context tuple to a strategy label and never prints the old enum", () => {
    const labels = [
      formatContextBoundaryLabel("fresh_invocation", "first_round"),
      formatContextBoundaryLabel("fresh_invocation", "agent_requested"),
      formatContextBoundaryLabel("fresh_invocation", "recovery_redo"),
      formatContextBoundaryLabel("fresh_invocation", "rejection_escalation"),
      formatContextBoundaryLabel("fresh_invocation", "rejection_escalation", {
        recoveryBoundary: true,
      }),
      formatContextBoundaryLabel("fresh_invocation", "invocation_recovery", {
        attempt: 1,
      }),
      formatContextBoundaryLabel("fresh_invocation", "invocation_recovery", {
        attempt: 2,
      }),
      formatContextBoundaryLabel("fresh_invocation", "invocation_recovery", {
        recoveryBoundary: true,
        attempt: 2,
      }),
      formatContextBoundaryLabel("same_invocation", "agent_continuation"),
      formatContextBoundaryLabel("same_round_retry", "enforcement_retry"),
    ];
    assert.deepEqual(labels, [
      "clean context — first round (fresh_invocation)",
      "clean context — agent chose fresh (fresh_invocation; agent_requested; Loop Memory and governance carried)",
      "clean context after restore (fresh_invocation; recovery_redo; lessons carried)",
      "clean context repair (fresh_invocation; rejection_escalation; same logical round; rejected posture is attempt-time only)",
      "clean context repair + recovery retry (fresh_invocation; rejection_escalation; recovery lessons carried)",
      // A lost same_invocation prompt (attempt 1) has no retry lessons.
      "clean context — invocation recovery (fresh_invocation; invocation_recovery; same logical round; Loop Memory and governance carried)",
      "clean context repair + invocation recovery (fresh_invocation; invocation_recovery; same logical round; retry lessons carried)",
      "clean context repair + invocation recovery + recovery retry (fresh_invocation; invocation_recovery; same logical round; retry and recovery lessons carried)",
      "in-context continuation (same_invocation; agent_continuation)",
      "in-context repair (same_round_retry; enforcement_retry; continue original invocation if alive; lessons injected)",
    ]);
    for (const label of labels) {
      assert.ok(!label.includes("fresh_round"));
      assert.ok(!label.includes("next round"), `stale next_round label: ${label}`);
    }
  });

  it("routes a lost invocation through ONE sentence in the prompt check and the server rules", () => {
    const check = renderInvocationLostCheck(3);
    assert.ok(check.includes("round-3 prompt"));
    assert.ok(check.includes(ROUND_BOUNDARY_INVOCATION_LOST),
      "the L1/L0 self check uses the shared route");
    assert.ok(!check.includes("\n"), "the per-round check stays one line");
    assert.ok(check.length <= 200, `the per-round check is ${check.length} chars`);
    assert.ok(CONTEXT_CONTINUITY_RULES.includes(ROUND_BOUNDARY_INVOCATION_LOST),
      "the server continuity rules reuse the same route");
    // What LoopForge then does is explained once, at server density.
    assert.match(CONTEXT_CONTINUITY_RULES,
      /invocationLost: true\): LoopForge recompiles the same logical round and attempt/);
    assert.equal(ROUND_BOUNDARY_INVOCATION_LOST,
      "call loopforge_resume(loopId, invocationLost: true)");
  });

  it("routes a compressed transcript to a plain resume, never to invocationLost", () => {
    // Compression is not a boundary LoopForge can observe. The route lives in
    // the two channels that outlive a compressed transcript — the server
    // instructions and the resume tool description — as ONE shared sentence.
    assert.ok(CONTEXT_CONTINUITY_RULES.includes(COMPRESSED_PROMPT_ROUTING),
      "the server continuity rules carry the compressed-prompt route");
    assert.ok(SERVER_INSTRUCTIONS.includes(COMPRESSED_PROMPT_ROUTING),
      "the MCP instructions carry the compressed-prompt route");
    const resume = TOOL_SCHEMAS.find((tool) => tool.name === "loopforge_resume");
    assert.ok(resume, "the resume tool is published");
    assert.ok(resume.description.includes(COMPRESSED_PROMPT_ROUTING),
      "the resume tool description reuses the same sentence");
    assert.match(resume.description, /lost or compressed out of context/);

    assert.match(COMPRESSED_PROMPT_ROUTING, /still the same invocation/);
    assert.match(COMPRESSED_PROMPT_ROUTING, /loopforge_resume\(loopId\) re-delivers it/);
    assert.match(COMPRESSED_PROMPT_ROUTING, /adds no round, attempt or boundary/);
    assert.ok(!COMPRESSED_PROMPT_ROUTING.includes("invocationLost"),
      "a compressed transcript never declares the invocation lost");
    const invocationLost = (resume.inputSchema.properties as Record<
      string, { description?: string }>).invocationLost;
    assert.match(String(invocationLost?.description),
      /compressed transcript is not a lost invocation: omit this flag/);

    // The per-round check names a NEW conversation, so a compressed one is
    // not sent to an invocation recovery by the L1/L0 prompt itself.
    const check = renderInvocationLostCheck(3);
    assert.match(check, /A new conversation without it: call loopforge_resume/);
    assert.doesNotMatch(check, /if it does not/);

    // It is server-density guidance: no prompt level renders it.
    assert.ok(!renderRoundGuidance("prompt").includes(COMPRESSED_PROMPT_ROUTING),
      "the compressed-prompt route is never per-round prompt prose");
  });

  it("renders the invocation span from one function for prompt and state file", () => {
    assert.equal(renderInvocationSpan(4, 4), "started round 4; 1 round(s) so far");
    assert.equal(renderInvocationSpan(5, 3), "started round 3; 3 round(s) so far");
  });
});

describe("v4.1.1 — context pair legality is fail-closed", () => {
  it("the three modes own their density level", () => {
    assert.equal(promptContextPairIssue({
      level: "l2", mode: "fresh_invocation", reason: "agent_requested",
      attempt: 1, round: 3,
    }), null);
    assert.equal(promptContextPairIssue({
      level: "l1", mode: "same_invocation", reason: "agent_continuation",
      attempt: 1, round: 3,
    }), null);
    assert.equal(promptContextPairIssue({
      level: "l0", mode: "same_round_retry", reason: "enforcement_retry",
      attempt: 2, round: 3,
    }), null);
    assert.ok(promptContextPairIssue({
      level: "l2", mode: "same_round_retry", reason: "enforcement_retry",
      attempt: 2, round: 3,
    }));
  });

  it("same_round_retry requires attempt>1 and enforcement_retry", () => {
    assert.ok(promptContextPairIssue({
      level: "l0", mode: "same_round_retry", reason: "enforcement_retry",
      attempt: 1, round: 3,
    }));
    assert.ok(promptContextPairIssue({
      level: "l0", mode: "same_round_retry", reason: "agent_continuation",
      attempt: 2, round: 3,
    }));
  });

  it("same_invocation is attempt 1 of a later round", () => {
    assert.ok(promptContextPairIssue({
      level: "l1", mode: "same_invocation", reason: "agent_continuation",
      attempt: 2, round: 3,
    }));
    assert.ok(promptContextPairIssue({
      level: "l1", mode: "same_invocation", reason: "agent_continuation",
      attempt: 1, round: 1,
    }));
  });

  it("fresh reasons require their matching attempt/round facts", () => {
    assert.ok(promptContextPairIssue({
      level: "l2", mode: "fresh_invocation", reason: "agent_requested",
      attempt: 1, round: 1,
    }));
    assert.ok(promptContextPairIssue({
      level: "l2", mode: "fresh_invocation", reason: "rejection_escalation",
      attempt: 1, round: 3,
    }));
    assert.ok(promptContextPairIssue({
      level: "l2", mode: "fresh_invocation", reason: "invocation_recovery",
      attempt: 1, round: 1,
    }));
    assert.equal(promptContextPairIssue({
      level: "l2", mode: "fresh_invocation", reason: "first_round",
      attempt: 1, round: 1,
    }), null);
  });
});

describe("v4.0.4 — the skill points at the runtime rules", () => {
  it("points at the live rules without restating executable content", () => {
    const skill = skillFile("SKILL.md");
    for (const pointer of [
      "## Round Boundary",
      "MCP server instructions",
      "`guidanceId`",
      "`tools/list`",
      "`initialize`",
    ]) {
      assert.ok(skill.includes(pointer), `the skill must point at ${pointer}`);
    }
    for (const removed of [
      "Before choosing the slice",
      "Make a round larger when",
      "Before each agent-process boundary",
      "outer agent rounds",
      "fresh_round",
      "A rejection returns a new handle",
      "must leave an active contract",
      "up to five reports",
      "5,000 / 50,000 / 100,000",
      "20,000 / 50,000 / 100,000",
      "Working Memory",
      "Round Contract",
      "sub-goal",
    ]) {
      assert.ok(!skill.includes(removed), `skill must not restate: ${removed}`);
    }
    assert.ok(skill.includes("model conversation"),
      "the skill defines clean context as a model conversation");
    assert.ok(skill.replace(/\s+/g, " ").includes("host-runtime restart requirement"),
      "the skill states clean context is not a host restart");
    assert.ok(!skill.includes("carry only the prompt, loopId, session"),
      "the skill must not keep the ambiguous carry-only sentence");
  });

  it("does not copy the runtime context labels into the skill or references", () => {
    const labels = [
      formatContextBoundaryLabel("fresh_invocation", "first_round"),
      formatContextBoundaryLabel("fresh_invocation", "agent_requested"),
      formatContextBoundaryLabel("fresh_invocation", "recovery_redo"),
      formatContextBoundaryLabel("fresh_invocation", "rejection_escalation"),
      formatContextBoundaryLabel("fresh_invocation", "invocation_recovery"),
      formatContextBoundaryLabel("same_invocation", "agent_continuation"),
      formatContextBoundaryLabel("same_round_retry", "enforcement_retry"),
    ];
    for (const file of [
      "SKILL.md",
      "references/recovery-and-views.md",
      "references/evidence-and-acceptance.md",
    ]) {
      const text = skillFile(file);
      for (const label of labels) {
        assert.ok(!text.includes(label), `${file} copies the runtime label: ${label}`);
      }
    }
    assert.ok(skillFile("references/recovery-and-views.md").includes("contextMode"));
    assert.ok(skillFile("references/recovery-and-views.md").includes("contextReason"));
  });

  it("v4.1.4: the skill states criterion bindings as declaration metadata only", () => {
    for (const file of [
      "SKILL.md",
      "references/recovery-and-views.md",
      "references/evidence-and-acceptance.md",
    ]) {
      const text = skillFile(file).replace(/\s+/g, " ");
      assert.doesNotMatch(text, /evaluated (on every round|again)/i,
        `${file} must not say bindings are evaluated per round`);
      assert.doesNotMatch(text, /facts and labels/i,
        `${file} must not say bindings produce labels`);
    }
    assert.ok(skillFile("SKILL.md").replace(/\s+/g, " ")
      .includes("immutable declaration metadata"));
  });

  it("the references do not define a second context/L0 rule set", () => {
    const reference = skillFile("references/recovery-and-views.md");
    assert.ok(reference.includes("contextMode"));
    assert.doesNotMatch(reference, /same-check rejection/);
    assert.match(reference, /`stateHash` instead of the old header/);
    assert.ok(!reference.includes("fresh_round"));
    assert.ok(!reference.includes("L0 is a same-round retry"));
    for (const number of [
      "up to five reports",
      "5,000 / 50,000 / 100,000",
      "one report, two assumptions",
    ]) {
      assert.ok(!reference.includes(number), `reference still copies ${number}`);
    }
    const evidence = skillFile("references/evidence-and-acceptance.md");
    assert.ok(!evidence.includes("`stop_reason`"));
    assert.ok(!evidence.includes("agent_stop_reason"));
    assert.ok(!evidence.includes("at most 3, 300 chars"));
    assert.ok(evidence.includes("`outcome`"));
    assert.ok(evidence.includes("`blocker`"));
  });
});
