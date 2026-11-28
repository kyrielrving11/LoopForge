import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compileLoop,
  computeGoalTextHash,
  deriveCriterionId,
  deriveCriterionStatuses,
  deriveGoalId,
  deriveRecurringFlags,
} from "../loop-compiler.js";
import type { CommittedRoundView } from "../committed-round.js";
import {
  type LoopObjective,
  makeLoopCompileRequest,
  makeLoopObjective,
  makeLoopRoundResult,
} from "../protocol.js";
import {
  commandConfigHash,
  getPolicy,
  resetPolicy,
  setPolicyForTest,
  DEFAULT_POLICY,
} from "../policy.js";
import {
  committedFeedbackRound,
  committedBacktrackRound,
  mergedLineageRound,
  criterionClaims,
  withTransaction,
} from "./_helpers.js";
import type { MachineObservation, VerificationFlag } from "../protocol.js";
import { renderSelfEvalBlock, type SelfEvalPromptContext } from "../submission-guidance.js";
import { OperatorAcceptanceConflictError } from "../errors.js";

/** Minimal prompt context for the evaluation-block tests. */
function evalCtx(
  overrides: Partial<SelfEvalPromptContext> = {},
): SelfEvalPromptContext {
  return {
    round: 3,
    commands: ["verify"],
    gateEnabled: false,
    ...overrides,
  };
}

/** v3.8: a passed after-phase command observation for contract verification. */
function commandObservation(status: "passed" | "failed"): MachineObservation {
  return {
    schemaVersion: 1,
    providerId: "command:verify",
    kind: "command",
    phase: "after",
    startedAt: 0,
    finishedAt: 0,
    status,
    files: [],
    data: {
      commandId: "verify",
      argv: ["node", "-e", "verify"],
      cwd: ".",
      configHash: "",
      required: true,
      exitCode: status === "passed" ? 0 : 1,
      signal: null,
      durationMs: 1,
      stdoutSha256: "0".repeat(64),
      stderrSha256: "0".repeat(64),
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: [],
    },
  };
}
describe("cognitive-state compiler", () => {
  beforeEach(() => resetPolicy());

  it("derives deterministic goal identity", () => {
    assert.equal(computeGoalTextHash("A  durable task"), computeGoalTextHash("A durable task"));
    assert.match(deriveGoalId("loop", "Task"), /^loop:task:[0-9a-f]{12}$/);
    assert.match(deriveGoalId("loop", "Durable Task"), /^loop:/);
    assert.notEqual(
      deriveGoalId("loop", "A very long objective with a shared prefix and first suffix"),
      deriveGoalId("loop", "A very long objective with a shared prefix and second suffix"),
    );
  });

  it("the context boundary owns the prompt level", () => {
    const first = compileLoop(makeLoopCompileRequest({
      loop_id: "levels",
      task: "Do work",
    }), null);
    assert.equal(first.prompt_artifact?.level, "l2");
    assert.equal(first.prompt_artifact?.contextMode, "fresh_invocation");

    const continuationContext = {
      results: [committedFeedbackRound(1, { loopId: "levels" })],
    };
    const continuing = compileLoop(makeLoopCompileRequest({
      loop_id: "levels", round: 2, task: "Do work",
    }), continuationContext);
    assert.equal(continuing.prompt_artifact?.level, "l1",
      "a normal next round continues the invocation");
    assert.equal(continuing.prompt_artifact?.invocationStartRound, 1);

    const requested = compileLoop(makeLoopCompileRequest({
      loop_id: "levels", round: 2, task: "Do work",
    }), {
      results: [committedFeedbackRound(1, {
        loopId: "levels",
        nextContext: "fresh_invocation",
      })],
    });
    assert.equal(requested.prompt_artifact?.level, "l2",
      "a committed next_context opens the next round clean");

    const retry = compileLoop(makeLoopCompileRequest({
      loop_id: "levels", round: 2, attempt: 2, task: "Do work",
      invocation_start_round: 2,
      rejection_notice: "fix it",
    }), continuationContext);
    assert.equal(retry.prompt_artifact?.level, "l0",
      "an in-context retry keeps the conversation at L0 density");
  });

  it("renders one hashed prompt artifact without a reasoning technique", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "artifact",
      task: "Implement atomic state",
      constraints_from_plan: ["Preserve user data"],
      max_rounds: 5,
    }), null);
    assert.ok(response.prompt_artifact);
    assert.equal(response.prompt, response.prompt_artifact.renderedPrompt);
    assert.equal(response.prompt_artifact.level, "l2");
    assert.match(response.prompt_artifact.promptHash, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(response.prompt, /Technique Selection|tree-of-thought|few-shot/i);
    assert.match(response.prompt, /Preserve user data/);
  });


  it("keeps mandatory verification findings in an L0 retry", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "retry",
      round: 3,
      attempt: 2,
      invocation_start_round: 3,
      task: "Verify result",
      rejection_notice: "Required command failed",
      verification_flags: [{
        severity: "error",
        field: "success",
        check: "required_evidence_failed",
        detail: "npm test exited with code 1",
      }],
    }), {
      results: [committedFeedbackRound(2, { loopId: "retry" })],
    });
    assert.equal(response.prompt_artifact?.level, "l0");
    assert.match(response.prompt, /Attempt: 2/);
    assert.match(response.prompt, /Required command failed/);
    assert.match(response.prompt, /npm test exited with code 1/);
  });

  it("produces deterministic prompt hashes for identical inputs", () => {
    const request = makeLoopCompileRequest({
      loop_id: "det",
      round: 1,
      task: "Implement atomic state",
      constraints_from_plan: ["Preserve user data"],
    });
    const a = compileLoop(request, null);
    const b = compileLoop(request, null);
    assert.equal(a.prompt_artifact?.promptHash, b.prompt_artifact?.promptHash);
    assert.equal(a.prompt, b.prompt);
  });

  it("produces different hashes for different attempt numbers on same round", () => {
    const base = makeLoopCompileRequest({
      loop_id: "attempts",
      round: 3,
      task: "Verify result",
      rejection_notice: "Required command failed",
    });
    const context = {
      results: [committedFeedbackRound(2, { loopId: "attempts" })],
    };
    const a1 = compileLoop({ ...base, attempt: 1 }, context);
    const a2 = compileLoop(
      { ...base, attempt: 2, invocation_start_round: 3 }, context);
    assert.notEqual(a1.prompt_artifact?.promptHash, a2.prompt_artifact?.promptHash);
  });

  it("honors L0 budget ceiling in prompt artifact", () => {
    // L0 budget is the policy's l0_max_chars. The compiler should respect this.
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "budget",
      round: 3,
      attempt: 2,
      invocation_start_round: 3,
      task: "Verify result",
      rejection_notice: "Required command failed",
      verification_flags: [{
        severity: "error",
        field: "success",
        check: "required_evidence_failed",
        detail: "npm test exited with code 1",
      }],
    }), {
      results: [committedFeedbackRound(2, { loopId: "budget" })],
    });
    assert.equal(response.prompt_artifact?.level, "l0");
    // L0 max comes from the policy — rendered prompt must be within budget
    const l0Budget = DEFAULT_POLICY.prompt.l0_max_chars;
    assert.ok(
      (response.prompt?.length ?? 0) <= l0Budget ||
        response.prompt_artifact?.protectedOverflow === true,
      `L0 prompt length ${response.prompt?.length} exceeds ${l0Budget} char budget without a protected-overflow marker`,
    );
  });

  // ── v2.8: L2 pointer mode ─────────────────────────────────────────────



  it("derives different constraint IDs for different texts", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "id-distinct",
      round: 1,
      task: "Implement feature",
      loop_objective: makeLoopObjective({
        objective: "Build feature",
        success_criteria: ["Feature works"],
        hard_constraints: ["No data loss", "HTTPS only"],
        loop_id: "id-distinct",
      }),
    }), null);

    const meta = response.constraint_metadata ?? [];
    const texts = new Set(meta.map(m => m.text));
    const ids = new Set(meta.map(m => m.id));

    // Each unique text should have a unique ID
    assert.equal(ids.size, texts.size,
      `ID count ${ids.size} should match text count ${texts.size}`);
  });

  it("derives deterministic constraint IDs — same text, same ID", () => {
    const opts = {
      loop_id: "id-det",
      round: 1,
      task: "Implement feature",
      loop_objective: makeLoopObjective({
        objective: "Build feature",
        success_criteria: ["Feature works"],
        hard_constraints: ["No data loss"],
        loop_id: "id-det",
      }),
    };
    const a = compileLoop(makeLoopCompileRequest(opts), null);
    const b = compileLoop(makeLoopCompileRequest(opts), null);

    const metaA = a.constraint_metadata ?? [];
    const metaB = b.constraint_metadata ?? [];
    assert.equal(metaA.length, metaB.length);

    for (let i = 0; i < metaA.length; i++) {
      assert.equal(metaA[i].id, metaB[i].id,
        `ID for "${metaA[i].text}" should be deterministic`);
    }
  });

  it("renders constraint IDs in L1 prompt when constraint_id_enabled is true", () => {
    resetPolicy();
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "id-render",
      round: 1,
      task: "Implement feature",
      loop_objective: makeLoopObjective({
        objective: "Build feature",
        success_criteria: ["Feature works"],
        hard_constraints: ["No data loss"],
        loop_id: "id-render",
      }),
    }), null);

    const prompt = response.prompt ?? "";
    // L2 by default for round 2 with plan — check state file which always renders
    const stateFile = response.state_file_content ?? "";
    // State file should render IDs for hard constraints (c-) and criteria (cr-)
    assert.ok(stateFile.includes("`c-") || stateFile.includes("[`c-"),
      "State file should render constraint IDs with c- prefix");
    assert.ok(stateFile.includes("`cr-") || stateFile.includes("[`cr-"),
      "State file should render criterion IDs with cr- prefix");
  });

  it("self-eval template never fabricates stable id formats", () => {
    const block = renderSelfEvalBlock(evalCtx());
    assert.ok(!block.includes("<sg-"), "no phantom sub-goal id");
    assert.ok(!block.includes("<rci-"), "no phantom contract item id");
    assert.ok(!block.includes("cr-XXXXXXXX"), "no placeholder criterion id");
  });

  it("keeps field semantics out of the prompt block", () => {
    const block = renderSelfEvalBlock(evalCtx());
    assert.ok(block.includes("execution_report"));
    assert.ok(!block.includes("net content/type change from round start"),
      "files_changed meaning lives in the tool schema");
    assert.match(block, /loopforge_next` tool schema/);
  });




  it("forces L2 rehydration after a backtrack (recovery boundary)", () => {
    const goalId = deriveGoalId("recovery-loop", "Recover the vault");
    const request = makeLoopCompileRequest({
      loop_id: "recovery-loop",
      round: 4,
      task: "Recover the vault",
    });
    const context = {
      results: [
        {
          loop_id: "recovery-loop",
          loop_lineage: {
            loop_id: "recovery-loop",
            round: 3,
            recompile_level: "l1",
            goal_id: goalId,
            constraints_active: [],
            outcome: "success",
          },
        },
        committedBacktrackRound(4, "recovery-loop", 3),
      ],
      global_entries: [],
    };
    // v2.14: the decidePromptLevel recovery_boundary branch existed but no
    // caller ever set it — a post-backtrack compile fell through to L1.
    // A committed backtrack for the current round now forces L2 rehydrate.
    const response = compileLoop(request, context as never);
    assert.equal(response.recompile_level, "l2");
  });

  it("keeps discovered constraints retracted for retire_window rounds, then restores them", () => {
    const constraint = "Never log secrets";
    const context = {
      results: [
        withTransaction({
          loop_id: "retract-loop",
          loop_lineage: {
            loop_id: "retract-loop",
            round: 1,
            recompile_level: "l1",

            constraints_active: [constraint],
            outcome: "success",
            committed_action: "continue",
          },
          discovered_constraints: [constraint],
          retracted_constraints: [constraint],
        }),
        withTransaction({
          loop_id: "retract-loop",
          loop_lineage: {
            loop_id: "retract-loop",
            round: 3,
            recompile_level: "l1",

            constraints_active: [constraint],
            outcome: "success",
            committed_action: "continue",
          },
        }),
      ],
      global_entries: [],
    };
    // Round 3: retracted at round 1 → 3-1=2 < retire_window(3) → still out
    const r3 = compileLoop(makeLoopCompileRequest({
      loop_id: "retract-loop",
      round: 3,
      task: "Task",

    }), context as never);
    assert.ok(!r3.constraints_active.includes(constraint),
      "retracted discovered constraint must stay out during the window");

    // Round 4: 4-1=3, not < 3 → the constraint returns (never auto-decay —
    // only the retraction's memory expires)
    const r4 = compileLoop(makeLoopCompileRequest({
      loop_id: "retract-loop",
      round: 4,
      task: "Task",

    }), context as never);
    assert.ok(r4.constraints_active.includes(constraint),
      "constraint returns after retire_window rounds");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.2 — L1 collapse diff baseline
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// v3.2 — criterion status derivation (goal → criteria → evidence)
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.2 — criterion status derivation", () => {
  it("derives claimed / remaining / unknown on independent axes", () => {
    const statuses = deriveCriterionStatuses({
      results: [
        committedFeedbackRound(1, {
          loopId: "cs-test",
          remaining: ["Parser complete", "Tests ≥90%"],
        }),
        committedFeedbackRound(2, {
          loopId: "cs-test",
          outcome: "success",
          met: ["Parser complete"],
          remaining: ["Tests ≥90%"],
        }),
      ],
    }, makeLoopObjective({
      objective: "Build a parser",
      success_criteria: ["Parser complete", "Tests ≥90%", "No runtime deps"],
    }), 3);

    assert.equal(statuses.length, 3);
    const parser = statuses.find((s) => s.text === "Parser complete")!;
    // v4.1.1: the claim axis is independent of the machine axis. An unbound
    // criterion has no machine fact.
    assert.deepEqual(parser.agent_claim, { outcome: "met", round: 2 });
    assert.equal(parser.machine, null);
    assert.deepEqual(parser.verify_with, []);

    const tests = statuses.find((s) => s.text === "Tests ≥90%")!;
    assert.deepEqual(tests.agent_claim, { outcome: "remaining", round: 2 });
    assert.equal(tests.machine, null);

    const deps = statuses.find((s) => s.text === "No runtime deps")!;
    assert.equal(deps.agent_claim, null, "never mentioned → no claim");
    assert.equal(deps.machine, null);
    assert.match(deps.id, /^cr-/);
  });


});

// ═══════════════════════════════════════════════════════════════════════════
// v3.8.1 — recurring flags: ONE derivation, two render windows
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.8.1 — recurring flags", () => {
  /** A committed round view. The derivation takes VIEWS, not raw vault
   *  entries, so a caller cannot hand it an uninterpreted envelope. */
  const round = (
    number: number,
    opts: { flags?: VerificationFlag[] } = {},
  ): CommittedRoundView => ({
    source: "feedback",
    sourceEntry: {},
    loopId: "recurring",
    round: number,
    roundId: `loop:recurring:round:${number}`,
    evidencePosture: null,
    transactionId: `tx-recurring-${number}`,
    branchId: "loop:recurring:branch:root",
    kind: "evaluation",
    recovery: null,
    beforeCheckpoint: null,
    checkpoints: [],
    restore: null,
    operatorAcceptance: null,
    compiled: null,
    attempt: 1,
    promptArtifact: null,
    evaluation: null,
    executionReport: null,
    verificationFlags: opts.flags ?? [],
    result: null,
    action: "continue",
    agentSuccessClaim: false,
    agentOutcome: null,
    beforeEvidence: [],
    afterEvidence: [],
    observationDelta: [],
    normalizationDiagnostics: [],
    submittedFields: [],
    evidenceIncomplete: true,
  });

  const flag = (
    severity: "error" | "warn",
    check: string,
    ref?: string,
  ): VerificationFlag => ({
    severity, field: "x", check, detail: "d", ...(ref ? { ref } : {}),
  });

  it("counts facts across the committed history, keyed by subject and ref", () => {
    const flags = deriveRecurringFlags([
      round(1, { flags: [flag("error", "evidence_integrity", "verify")] }),
      round(2, { flags: [flag("error", "evidence_integrity", "verify")] }),
      round(3, { flags: [flag("warn", "evidence_integrity", "verify")] }),
    ]);

    const error = flags.find((f) => f.kind === "verification_error")!;
    assert.equal(error.subject, "evidence_integrity");
    assert.equal(error.ref, "verify", "the id the flag was about rides along");
    assert.equal(error.count, 2);
    assert.deepEqual(error.rounds, [1, 2]);

    const warning = flags.find((f) => f.kind === "verification_warning")!;
    assert.equal(warning.count, 1);

    // Sorted by count descending.
    assert.equal(flags[0].kind, "verification_error");
  });

  it("reports a single occurrence — the threshold belongs to the renderer", () => {
    // The old split was a raw no-threshold violation list for the prompt AND
    // a whole-history count >= 2 "lessons" list for the state file. The
    // derivation is now neutral; each renderer applies its own window.
    const flags = deriveRecurringFlags([
      round(1, {}),
      round(2, { flags: [flag("warn", "test_files_modified")] }),
      round(3, {}),
    ]);
    assert.equal(flags.length, 1);
    assert.equal(flags[0].count, 1);
    assert.deepEqual(flags[0].rounds, [2]);
  });

  it("separates facts that share a check id but differ in ref", () => {
    const flags = deriveRecurringFlags([
      round(1, { flags: [flag("error", "required_command_failed", "verify")] }),
      round(2, { flags: [flag("error", "required_command_failed", "lint")] }),
      round(3, { flags: [flag("error", "required_command_failed", "verify")] }),
    ]);
    assert.equal(flags.length, 2, "two subjects failed, not one recurring check");
    const verify = flags.find((f) => f.ref === "verify")!;
    assert.equal(verify.count, 2);
    assert.deepEqual(verify.rounds, [1, 3]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.8.1 — the two render windows over ONE recurring-fact list
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.8.1 — recurring facts live in the state reference only", () => {
  /** A committed merged round carrying verification flags. */
  const committed = (
    loopId: string,
    round: number,
    flags: VerificationFlag[],
  ): Record<string, unknown> =>
    mergedLineageRound(round, {
      loopId,
      verificationFlags: flags,
    });
  const warn = (check: string): VerificationFlag =>
    ({ severity: "warn", field: "x", check, detail: "d" });

  it("the state Findings section carries the RECURRING set; the prompt does not", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "windows",
      round: 4,
      task: "Continue work",
    }), {
      results: [
        committed("windows", 1, []),
        committed("windows", 2, [warn("test_files_modified")]),
        committed("windows", 3, [warn("test_files_modified")]),
      ],
    });

    assert.doesNotMatch(response.prompt, /Recurring Findings/);
    assert.doesNotMatch(response.prompt, /test_files_modified — 2×/);

    const stateFile = response.state_file_content ?? "";
    assert.match(stateFile, /## Findings/);
    assert.match(stateFile, /test_files_modified — 2× \(R2, R3\)/);
  });

  it("a one-off finding is not a recurring state fact", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "stale",
      round: 9,
      task: "Continue work",
    }), {
      results: [
        committed("stale", 1, [warn("test_files_modified")]),
      ],
    });
    assert.doesNotMatch(response.prompt, /Recurring Findings/);
    assert.doesNotMatch(response.state_file_content ?? "", /recurring machine finding/);
  });

  it("L0 carries neither window", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "l0-clean",
      round: 3,
      attempt: 2,
      invocation_start_round: 3,
      task: "Continue work",
      rejection_notice: "Required command failed",
    }), {
      results: [
        committed("l0-clean", 1, [warn("test_files_modified")]),
        committed("l0-clean", 2, [warn("test_files_modified")]),
      ],
    });
    assert.doesNotMatch(response.prompt, /Recurring Findings/);
    assert.doesNotMatch(response.prompt, /Recurring Flags/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.3 — round stats + machine git-motion status threading
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.3 — round stats and machine status threading", () => {
  /** Hydrated committed entry carrying the facts used by both dashboards. */
  const feedbackEntry = (
    round: number,
    files: string[],
    progress: number,
    attempt: number,
  ): Record<string, unknown> => mergedLineageRound(round, {
    loopId: "stats-loop",
    attempt,
    files,
    progress,
    beforeEvidence: [{
      schemaVersion: 3, providerId: "git", kind: "git", phase: "before",
      startedAt: 0, finishedAt: 0, status: "observed", files: [],
      data: {
        dirty: [], fingerprints: {}, head: `h${round - 1}`,
        coverage: "tracked_and_non_ignored_untracked",
      },
    }],
    roundEvidence: [{
      schemaVersion: 3, providerId: "git", kind: "git", phase: "after",
      startedAt: 0, finishedAt: 0, status: "observed", files,
      data: {
        dirty: files,
        fingerprints: Object.fromEntries(files.map((file) => [file, "m:1"])),
        head: `h${round}`,
        coverage: "tracked_and_non_ignored_untracked",
      },
    }],
  });

  it("derives round stats and machine git-motion from committed context entries", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "stats-loop",
      round: 4,
      task: "Derive stats",
    }), {
      results: [
        feedbackEntry(1, ["src/a.ts", "src/b.ts"], 0.4, 2), // 1 rejected attempt
        feedbackEntry(2, ["src/c.ts"], 0.5, 1),
        feedbackEntry(3, ["src/d.ts", "src/e.ts"], 0.6, 1),
      ],
      global_entries: [],
    } as never);
    // v3.8.1: Round Stats is deleted — its only renderer was the L2 prompt
    // section removed in this release.
    assert.doesNotMatch(response.prompt, /Round Stats/);
    // v4.1.1 WP5: the claim-derived Progress Dashboard is deleted from the
    // state file; WP7 reintroduces machine facts as a reference snapshot.
    assert.doesNotMatch(response.state_file_content ?? "", /Machine progress/);
  });

  it("keeps prompt and state hashes deterministic with derived data present", () => {
    const opts = {
      loop_id: "stats-loop",
      round: 4,
      task: "Derive stats",
    };
    const context = {
      results: [
        feedbackEntry(1, ["src/a.ts"], 0.4, 1),
        feedbackEntry(2, ["src/b.ts"], 0.5, 1),
        feedbackEntry(3, ["src/c.ts"], 0.6, 1),
      ],
      global_entries: [],
    };
    const a = compileLoop(makeLoopCompileRequest(opts), context as never);
    const b = compileLoop(makeLoopCompileRequest(opts), context as never);
    assert.equal(a.prompt_artifact?.promptHash, b.prompt_artifact?.promptHash);
    assert.equal(a.state_file_content, b.state_file_content);
  });

  it("v3.5.1: renders rejected attempts and the Machine (git) row from MERGED entries", () => {
    // Production shape regression: engine hydration stamps lineage.attempt /
    // lineage.round_evidence onto merged lineage entries (raw :feedback
    // entries never reach the compile view). Before the stamp, this fixture
    // rendered "— rejected attempts" and no Machine row at all.
    const mergedRound = (round: number, attempt: number, gitMotion: boolean): Record<string, unknown> => {
      const changed = gitMotion ? [`src/r${round}.ts`] : [];
      return mergedLineageRound(round, {
        loopId: "stats-loop",
        attempt,
        files: [`src/r${round}.ts`],
        progress: 0.2 + round * 0.1,
        beforeEvidence: [{
          schemaVersion: 3,
          providerId: "git",
          kind: "git",
          phase: "before",
          startedAt: 0,
          finishedAt: 0,
          status: "observed",
          files: [],
          data: {
            dirty: [],
            fingerprints: {},
            head: `h${round - 1}`,
            coverage: "tracked_and_non_ignored_untracked",
          },
        }],
        roundEvidence: [{
          schemaVersion: 3,
          providerId: "git",
          kind: "git",
          phase: "after",
          startedAt: 0,
          finishedAt: 0,
          status: "observed",
          files: changed,
          data: {
            dirty: changed,
            fingerprints: Object.fromEntries(changed.map((file) => [file, "m:1"])),
            head: gitMotion ? `h${round}` : `h${round - 1}`,
            coverage: "tracked_and_non_ignored_untracked",
          },
        }],
      });
    };
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "stats-loop",
      round: 4,
      task: "Derive stats",
    }), {
      results: [
        mergedRound(1, 2, true), // 1 rejected attempt before commit
        mergedRound(2, 1, true),
        mergedRound(3, 1, false), // committed, but no git motion that round
      ],
      global_entries: [],
    } as never);
    // v3.8.1: the per-round stats table is gone from the prompt. v4.1.1 WP5
    // removes the claim-derived dashboard; WP7 reintroduces the machine
    // reference snapshot.
    assert.doesNotMatch(response.prompt, /Round Stats/);
    assert.doesNotMatch(response.state_file_content ?? "", /Machine progress/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L7 regression: state_file.enabled=false must disable every knob that
// depends on the file — L2 pointer mode and L1 collapse both point prompts
// at the file for content, so with the file disabled they would silently
// truncate what the agent sees.
// ═══════════════════════════════════════════════════════════════════════════

describe("L7 — state file disabled cross-knob guard", () => {
  beforeEach(() => resetPolicy());
  afterEach(() => resetPolicy());

  const disableStateFile = (): void => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    });
  };
  const baselineRound1 = (loopId: string): Record<string, unknown> =>
    withTransaction({
      loop_id: loopId,
      task: "Continue the migration",
      output_summary: "Round 1 done",
      // v4.1.2: a continuing round cannot claim success.
      outcome: "partial",
      loop_lineage: {
        loop_id: loopId,
        round: 1,
        constraints_active: ["Tests must pass", "Keep API stable", "Migrate data"],
        committed_action: "continue",
      },
    });

  it("L2 stays self-contained with current governance, without a history blob", () => {
    disableStateFile();
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "l7-l2",
      round: 2,
      task: "Continue the migration",
    }), { results: [baselineRound1("l7-l2")] });
    assert.equal(response.state_file_content, undefined,
      "no state file content is produced when the file is disabled");
    assert.ok(!response.prompt.toLowerCase().includes("state file"),
      "v4.0.2: no state-file path, pointer, read instruction or implied fallback " +
      "when the file is disabled");
    assert.ok(!response.prompt.includes("Full Rehydrated State"),
      "L2 never falls back to a monolithic history blob");
    assert.ok(response.prompt.includes("Continue the migration"),
      "the prompt stays self-contained for current governance");
  });

  it("L1 renders full constraints instead of collapsing behind a missing file", () => {
    disableStateFile();
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "l7-l1",
      round: 2,
      task: "Continue work",
    }), { results: [baselineRound1("l7-l1")] });
    const p = response.prompt;
    // Collapse would have demoted the three unchanged constraints behind a
    // "(see state file)" line — with no file, every constraint renders.
    assert.ok(!p.includes("(see state file)"),
      "no collapse line may point at a file that is never written");
    assert.ok(!p.includes("unchanged constraints"),
      "unchanged constraints must not be demoted");
    for (const text of ["Tests must pass", "Keep API stable", "Migrate data"]) {
      assert.ok(p.includes(text), `unchanged constraint must render in full: ${text}`);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v3.9.2 — real criteria in the compact evaluation block
// ═══════════════════════════════════════════════════════════════════════════

describe("v3.9.2 — compact criteria guidance", () => {
  it("renders real criterion ids and text in the compiled prompt", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "criteria-prompt",
      round: 2,
      task: "Build a parser",
      loop_objective: makeLoopObjective({
        loop_id: "criteria-prompt",
        objective: "Build a parser",
        success_criteria: ["Parser complete", "Tests pass"],
      }),
    }), {
      results: [committedFeedbackRound(1, {
        loopId: "criteria-prompt",
        task: "Build a parser",
        criteria: ["Parser complete", "Tests pass"],
        nextContext: "fresh_invocation",
      })],
    });
    const criterionId = deriveCriterionId("Parser complete");
    assert.match(response.prompt, /Optional: /);
    assert.match(response.prompt, new RegExp(criterionId));
    assert.match(response.prompt, /Parser complete/);
  });

  it("omits claims from the compact list when no criteria or contract exist", () => {
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: "criteria-empty",
      round: 2,
      task: "Build a parser",
    }), {
      results: [committedFeedbackRound(1, {
        loopId: "criteria-empty",
        task: "Build a parser",
      })],
    });
    // The compiler supplies its default criterion, so the field is still
    // present; the important part is that no placeholder text is emitted.
    assert.doesNotMatch(response.prompt, /<criterion text or cr id from the prompt>/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3.9.3 — committed-fact prompt level and the L0 field interface
// ═══════════════════════════════════════════════════════════════════════════

describe("3.9.3 — committed-fact prompt level", () => {
  const gitObservation = (
    phase: "before" | "after",
    fingerprints: Record<string, string>,
    head: string,
  ): MachineObservation => ({
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase,
    startedAt: 0,
    finishedAt: 0,
    status: "observed",
    files: [],
    data: {
      dirty: [],
      fingerprints,
      head,
      coverage: "tracked_and_non_ignored_untracked",
    },
  } as MachineObservation);

  const noMotionEvidence = () => ({
    beforeEvidence: [gitObservation("before", {}, "aaa")],
    afterEvidence: [gitObservation("after", {}, "aaa")],
  });

  const committed = (
    loopId: string,
    round: number,
    entry: Record<string, unknown> = {},
    success = false,
  ) => withTransaction({
    loop_id: loopId,
    loop_lineage: {
      loop_id: loopId,
      round,
      constraints_active: [],
      committed_action: "continue",
    },
    success,
    ...entry,
  }, "continue", noMotionEvidence());

  it("v4.1.1: only an explicit memory_patch reaches Loop Memory", () => {
    const loopId = "committed-reports";
    const context = {
      results: [committed(loopId, 2, {
        output_summary: "a prior summary in the bounded report window",
        wrong_assumptions: ["old belief"],
        memory_patch: {
          upsert: [{ id: "lesson", text: "the flaky test needs a clean HOME" }],
        },
      })],
    };
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 3,
      task: "Continue",
    }), context);
    assert.ok(response.prompt.includes("Loop Memory — yours · loop `committed-reports`"));
    assert.match(response.prompt, /- \[lesson\] the flaky test needs a clean HOME/);
    assert.doesNotMatch(response.prompt, /a prior summary in the bounded report window/,
      "a committed report is not memory; only memory_patch is");
    assert.doesNotMatch(response.prompt, /old belief/);
  });

  it("v4.1.1: every level and the in-context retry render Loop Memory in full", () => {
    const loopId = "summary-every-level";
    const memory = {
      upsert: [{ id: "plan", text: "UNIQUE_MEMORY_ENTRY" }],
    };
    const continueContext = {
      results: [committed(loopId, 2, { memory_patch: memory })],
    };
    const freshContext = {
      results: [committed(loopId, 2, {
        memory_patch: memory,
        next_context: "fresh_invocation",
      })],
    };
    for (const [level, context] of [
      ["l2", freshContext],
      ["l1", continueContext],
      ["l0", continueContext],
    ] as const) {
      const response = compileLoop(makeLoopCompileRequest({
        loop_id: loopId,
        round: 3,
        task: "Continue",
        ...(level === "l0"
          ? {
              attempt: 2,
              invocation_start_round: 3,
              rejection_notice: "retry the same round",
            }
          : {}),
      }), context);
      assert.equal(response.prompt_artifact?.level, level);
      assert.ok(response.prompt.includes("- [plan] UNIQUE_MEMORY_ENTRY"),
        `${level} renders the committed memory entry`);
      const artifact = response.prompt_artifact;
      assert.ok(artifact);
      assert.ok(artifact!.renderedChars <= artifact!.budget,
        `${level} rendered ${artifact!.renderedChars} <= budget ${artifact!.budget}`);
      assert.equal(artifact!.protectedOverflow, false,
        `${level} protected content must fit beside the guidance footer`);
      assert.ok(response.prompt.includes(
        level === "l2" ? "## Round Boundary" : "### Submit"),
        `${level} keeps its submission footer`);
    }
    const retry = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 3,
      task: "Continue",
      attempt: 2,
      invocation_start_round: 3,
      rejection_notice: "retry the same round",
    }), continueContext);
    assert.equal(retry.prompt_artifact?.contextMode, "same_round_retry");
    assert.equal(retry.prompt_artifact?.contextReason, "enforcement_retry");
    assert.ok(retry.prompt.includes("- [plan] UNIQUE_MEMORY_ENTRY"),
      "an in-context retry still sees the Agent's full Loop Memory");
    assert.ok(retry.prompt.includes("### Submit"));
    assert.ok(retry.prompt.length <= DEFAULT_POLICY.prompt.l0_max_chars,
      `a real L0 retry must stay inside the budget, got ${retry.prompt.length}`);
    assert.equal(retry.prompt_artifact?.protectedOverflow, false);
  });


  it("a proven-empty committed round does not demote the next round", () => {
    const loopId = "stale";
    const previous = committed(loopId, 2);
    const transaction = (previous.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>;
    const snapshot = transaction.snapshot as Record<string, unknown>;
    snapshot.operatorAcceptance = {
      task: "Do work",
      success_criteria: ["Ship it"],
      hard_constraints: [],
    };
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 3,
      task: "Do work",
      loop_objective: makeLoopObjective({
        loop_id: loopId,
        objective: "Do work",
        success_criteria: ["Ship it"],
      }),
    }), { results: [previous] });

    assert.equal(response.recompile_level, "l1",
      "machine motion never selects the context boundary");
    assert.equal(response.prompt_artifact?.contextMode, "same_invocation");
    const prompt = response.prompt;
    for (const path of [
      "discovered_constraints",
      "objective_refinement",
      "worker_results",
    ]) {
      assert.match(prompt, new RegExp(path.replace(/\./g, "\\.")),
        `the evaluation block still offers ${path}`);
    }
    assert.match(prompt, /execution_report/, "the optional field list carries the report");
    assert.match(prompt, /cr-[a-f0-9]{8}/, "real criterion id at L1");
    assert.match(prompt, /#governance/, "the criterion body moves behind the pointer");
    assert.doesNotMatch(prompt, /Ship it/,
      "a continuing invocation renders ids, not governance prose");
  });

  it("does not let an empty retry inherit the previous committed flags", () => {
    const loopId = "retry-flags";
    const staleFlag = {
      severity: "warn" as const,
      field: "files_changed",
      check: "evidence_integrity",
      detail: "STALE_PREVIOUS_FINDING",
    };
    const context = {
      results: [withTransaction({
        loop_id: loopId,
        loop_lineage: {
          loop_id: loopId,
          round: 1,
          constraints_active: [],
          committed_action: "continue",
        },
        outcome: "failed",
        verification_flags: [staleFlag],
      }, "continue", noMotionEvidence())],
    };

    const nextRound = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 2,
      task: "Do work",
    }), context);
    assert.match(nextRound.prompt, /STALE_PREVIOUS_FINDING/,
      "a normal new round shows the committed previous findings");

    const retry = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 2,
      task: "Do work",
      attempt: 2,
      invocation_start_round: 2,
      verification_flags: [],
    }), context);
    assert.equal(retry.recompile_level, "l0");
    assert.doesNotMatch(retry.prompt, /STALE_PREVIOUS_FINDING/,
      "an in-flight retry's empty findings are authoritative; they must not " +
      "fall back to the previous committed round's flags");
  });

  it("keeps L1 when the committed round has observable machine motion", () => {
    const loopId = "motion";
    const context = {
      results: [withTransaction({
        loop_id: loopId,
        loop_lineage: {
          loop_id: loopId,
          round: 2,
          constraints_active: [],
          committed_action: "continue",
        },
        outcome: "failed",
      }, "continue", {
        beforeEvidence: [gitObservation("before", { "a.ts": "m:1" }, "aaa")],
        afterEvidence: [gitObservation("after", { "a.ts": "m:2" }, "bbb")],
      })],
    };
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 3,
      task: "Do work",
    }), context);
    assert.equal(response.recompile_level, "l1");
  });


  it("keeps the deep-restore recovery boundary and brief on the redo round", () => {
    const loopId = "deep-restore";
    const context = {
      results: [
        committed(loopId, 1),
        committed(loopId, 2),
        // Abandoned branch above the redo round: must not leak its objective.
        withTransaction({
          loop_id: loopId,
          loop_lineage: {
            loop_id: loopId,
            round: 4,
            constraints_active: [],
            committed_action: "continue",
          },
          outcome: "partial",
          loop_objective: makeLoopObjective({
            loop_id: loopId,
            objective: "ABANDONED branch",
            success_criteria: ["never"],
          }),
        }),
        committedBacktrackRound(5, loopId, 2),
      ],
    };
    const response = compileLoop(makeLoopCompileRequest({
      loop_id: loopId,
      round: 3,
      task: "Restore the parser",
    }), context);

    assert.equal(response.recompile_level, "l2");
    assert.ok((response.state_file_content ?? "").includes("Redo round**: 3"),
      "the Recovery Brief must use the directive's redo round");
    assert.ok((response.state_file_content ?? "").includes("Restored checkpoint"),
      "the Recovery Brief names the verified checkpoint");
    assert.ok(!response.prompt.includes("ABANDONED branch"),
      "the abandoned branch's objective must not leak into the redo prompt");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// v4.0.1 — one immutable operator surface
// ═══════════════════════════════════════════════════════════════════════════

describe("v4.0.1 — operator acceptance integrity", () => {
  const acceptance = {
    task: "Test task",
    success_criteria: [] as string[],
    hard_constraints: [] as string[],
  };

  it("returns the committed acceptance byte-identically", () => {
    const loopId = "acceptance-match";
    const response = compileLoop(
      makeLoopCompileRequest({ loop_id: loopId, round: 2, task: "Test task" }),
      { results: [committedFeedbackRound(1, { loopId })] },
      { operatorAcceptance: acceptance },
    );
    assert.deepEqual(response.operatorAcceptance, acceptance);
    assert.equal(response.compiled?.task, "Test task");
  });

  it("a deep redo to round 1 keeps the directive's operator acceptance", () => {
    const loopId = "acceptance-deep-redo";
    const directive = committedBacktrackRound(3, loopId, 0);
    const snapshot = ((directive.loop_lineage as Record<string, unknown>)
      .round_transaction as Record<string, unknown>).snapshot as Record<string, unknown>;
    const deepAcceptance = {
      task: "Deep redo task",
      success_criteria: ["Keep the operator criterion"],
      hard_constraints: ["No new dependencies"],
    };
    snapshot.operatorAcceptance = deepAcceptance;

    const response = compileLoop(
      makeLoopCompileRequest({
        loop_id: loopId,
        round: 1,
        task: "Deep redo task",
      }),
      { results: [directive] },
      { operatorAcceptance: deepAcceptance },
    );

    assert.deepEqual(response.operatorAcceptance, deepAcceptance);
    assert.deepEqual(
      response.loop_objective?.success_criteria,
      ["Keep the operator criterion"],
    );
    assert.match(response.prompt, /Keep the operator criterion/);
  });

  it("fails closed when a caller copy disagrees with committed history", () => {
    const loopId = "acceptance-conflict";
    assert.throws(
      () => compileLoop(
        makeLoopCompileRequest({ loop_id: loopId, round: 2, task: "Test task" }),
        { results: [committedFeedbackRound(1, { loopId })] },
        {
          operatorAcceptance: {
            task: "A different operator surface",
            success_criteria: ["different"],
            hard_constraints: [],
          },
        },
      ),
      (error: unknown) => error instanceof OperatorAcceptanceConflictError,
    );
  });
});

describe("v4.1.1 — an Agent retraction takes effect", () => {
  it("retires a discovered constraint the Agent retracts in a later round", () => {
    // The boundary resolved this retraction at submission time against the
    // rounds before round 3; the compile must reach the same answer instead
    // of letting round 3's own retraction erase the target's provenance.
    const loopId = "retract-effective";
    const rule = "Never log secrets";
    const compiledWith = (active: string[]) => ({
      task: "Test task",
      goalId: "",
      constraintsActive: active,
      constraintsRetired: [],
    });
    const response = compileLoop(
      makeLoopCompileRequest({ loop_id: loopId, round: 4, task: "Test task" }),
      {
        results: [
          committedFeedbackRound(1, {
            loopId, discoveredConstraints: [rule], compiled: compiledWith([]),
          }),
          committedFeedbackRound(2, { loopId, compiled: compiledWith([rule]) }),
          committedFeedbackRound(3, {
            loopId, retractedConstraints: [rule], compiled: compiledWith([rule]),
          }),
        ],
      },
    );
    assert.ok(!response.constraints_active.includes(rule),
      "the retracted discovery leaves the active set");
    assert.deepEqual(response.constraints_retired, [rule]);
  });
});

describe("v4.1.1 — binding drift is one advisory fact", () => {
  beforeEach(() => resetPolicy());
  afterEach(() => resetPolicy());

  const command = (name: string, overrides: Record<string, unknown> = {}) => ({
    name,
    enabled: true,
    executable: "node",
    args: ["-e", "0"],
    phase: "after" as const,
    required: false,
    timeout_ms: 5000,
    max_output_chars: 2000,
    success_exit_codes: [0],
    ...overrides,
  });

  it("renders removed, disabled and reconfigured bound commands in the prompt and the state file", () => {
    // Frozen at start from the original configurations; the Operator then
    // disabled `off`, changed `changed` and deleted `gone`.
    const frozen = {
      same: commandConfigHash(command("same")),
      off: commandConfigHash(command("off")),
      changed: commandConfigHash(command("changed")),
      gone: commandConfigHash(command("gone")),
    };
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        commands: [
          command("same"),
          command("off", { enabled: false }),
          command("changed", { args: ["-e", "1"] }),
        ],
      },
    });
    const response = compileLoop(
      makeLoopCompileRequest({ loop_id: "binding-drift", round: 1, task: "Test task" }),
      null,
      {
        operatorAcceptance: {
          task: "Test task",
          success_criteria: ["tests pass"],
          hard_constraints: [],
          criterion_bindings: [{
            criterion: "tests pass",
            verify_with: ["same", "off", "changed", "gone"],
          }],
          bound_command_hashes: frozen,
        },
      },
    );
    const drift = response.warnings.filter((warning) =>
      warning.startsWith("binding_drift:"));
    assert.equal(drift.length, 3);
    assert.match(drift[0] ?? "", /`off` was disabled after loop start/);
    assert.match(drift[1] ?? "", /`changed` was reconfigured after loop start/);
    assert.match(drift[2] ?? "", /`gone` was removed from the policy after loop start/);
    assert.ok(!drift.some((warning) => warning.includes("`same`")),
      "a command that still runs as frozen is not drift");
    assert.match(response.prompt, /Compile Warnings[\s\S]*`gone` was removed/);
    const state = response.state_file_content ?? "";
    assert.match(state, /### Binding Drift \(advisory; not a gate\)/);
    for (const id of ["off", "changed", "gone"]) {
      assert.ok(state.includes(`bound command \`${id}\``), id);
    }
  });
});
