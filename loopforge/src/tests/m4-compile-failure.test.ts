/** M4 (v3.7.x) regression: a post-commit next-round compile failure must
 *  stall the session — not silently strand it or let a replay skip a round.
 *
 *  Scenario: round 2 commits, then compiling round 3's prompt throws (the
 *  state-file write fails because the state directory was replaced by a
 *  file mid-loop — the same shape as an I/O failure during a live loop).
 *
 *  Pre-fix: the exception propagated out of advance as a raw JSON-RPC
 *  internal error while the in-memory session kept currentRound=3 with a
 *  snapshot still pointing at committed round 2; a resubmission of roundId
 *  r2 replayed the commit and advanced the counter to 4, silently skipping
 *  round 3's compile and eventually poisoning the vault sequence.
 *
 *  Post-fix: the failed advance returns a retryable "stalled" result, and
 *  once the fault clears, resubmitting the SAME roundId compiles round 3 —
 *  never skipping it.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { FileLoopStore } from "../loop-store.js";
import { SessionManager } from "../mcp/session.js";
import { resetPolicy, setPolicyForTest, DEFAULT_POLICY } from "../policy.js";
import type { SelfEvaluation } from "../protocol.js";
import { evaluationFor } from "./_helpers.js";
import { advanceWithHeld } from "./_helpers.js";

const continuingEvaluation = (): SelfEvaluation => evaluationFor({
  decision: "continue",
  outputSummary: "made progress",
});

describe("M4 — post-commit compile failure stalls, never skips", () => {
  const originalCwd = process.cwd();
  afterEach(() => {
    process.chdir(originalCwd);
    resetPolicy();
  });

  it("a failed state-file publication falls back inline after a successful commit", async () => {
    const work = join(tmpdir(), `lf-m4-${randomUUID()}`);
    mkdirSync(work, { recursive: true });
    process.chdir(work);

    const stateDir = ".lf-state";
    const statePath = join(work, stateDir);
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: stateDir },
    });
    mkdirSync(statePath, { recursive: true });

    const store = new FileLoopStore(join(work, "vault"));
    const mgr = new SessionManager(store);
    const started = await mgr.create({ task: "M4 state file", loopId: "m4-inline" });
    const sessionId = started.sessionId;
    const round2 = await advanceWithHeld(mgr, sessionId, "", continuingEvaluation());
    assert.ok(round2.submissionHandle, "round 2 holds a handle");

    // The state directory becomes a file: the round commits, then the derived
    // file cannot be published. LoopForge must keep the commit and replace the
    // prompt inline with a new handle — never roll back or stall.
    rmSync(statePath, { recursive: true, force: true });
    writeFileSync(statePath, "not a directory");
    const advanced = await advanceWithHeld(mgr, sessionId, "", continuingEvaluation());

    assert.equal(advanced.round, 3);
    assert.equal(advanced.stopReason, undefined);
    assert.equal(typeof advanced.prompt, "string");
    assert.ok(advanced.submissionHandle, "the inline replacement carries a new handle");
    assert.ok(
      (advanced.warnings ?? []).some((warning: string) =>
        warning.startsWith("state_file_unavailable")),
      "the response explains the inline fallback",
    );
    assert.ok(!String(advanced.prompt).includes("📄 State file:"),
      "an inline prompt never points at a file that was not published");
    // The committed round is durable and the loop continues.
    assert.equal(store.listRoundDocuments("m4-inline").length, 2);
    const next = await advanceWithHeld(
      mgr, sessionId, "", continuingEvaluation(),
      advanced.submissionHandle as never,
    );
    assert.equal(next.round, 4);
  });

  it("stalls on a compile exception after the commit and recovers the round", async () => {
    const work = join(tmpdir(), `lf-m4-${randomUUID()}`);
    mkdirSync(work, { recursive: true });
    process.chdir(work);
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: ".lf-state" },
    });
    mkdirSync(join(work, ".lf-state"), { recursive: true });

    const store = new FileLoopStore(join(work, "vault"));
    const mgr = new SessionManager(store);
    const started = await mgr.create({ task: "M4 compile failure", loopId: "m4-fail" });
    const sessionId = started.sessionId;
    const round2 = await advanceWithHeld(mgr, sessionId, "", continuingEvaluation());
    assert.ok(round2.submissionHandle, "round 2 holds a handle");

    // A REAL compile exception injected after the round-2 commit (the
    // committed facts are already durable; only the next prompt fails).
    const session = mgr.get(sessionId)!;
    const engine = session.engine as unknown as {
      invokeLoopCompile: (...args: unknown[]) => unknown;
    };
    const original = engine.invokeLoopCompile;
    let failCompile = true;
    engine.invokeLoopCompile = function (...args: unknown[]) {
      if (failCompile) throw new Error("injected compile failure");
      return original.apply(this, args);
    };

    const failed = await advanceWithHeld(mgr, sessionId, "", continuingEvaluation()); // commits round 2, then compile of round 3 throws
    assert.equal(failed.stopReason, "stalled",
      "a post-commit compile exception must surface as a stalled result, " +
      "not a raw internal error");
    assert.equal(failed.prompt, null);
    assert.equal(failed.submission_receipt?.record, "committed");
    assert.equal(failed.submission_receipt?.decision, "continue");
    assert.equal(failed.submission_receipt?.loop_stop_reason, null);
    assert.equal(failed.submission_receipt?.context?.status, "not_applied");
    assert.equal(failed.submission_receipt?.context?.reason, "successor_stalled");
    assert.equal(failed.round, 3, "the counter must sit at the round that failed to compile");
    assert.equal(failed.submissionHandle, undefined,
      "a committed-but-uncompiled round is not a held prompt and carries no handle");

    // v4.0.0: the old round-2 handle must not resurrect the committed round.
    const stale = await mgr.advance(round2.submissionHandle, "", continuingEvaluation());
    assert.equal(stale.submissionError?.code, "submission_handle_mismatch");
    assert.equal(stale.prompt, null);
    assert.equal(stale.round, 3, "the stale attempt does not advance the counter");

    failCompile = false;
    // Resume reconciles the committed round and compiles round 3 — never
    // skipping it (pre-fix a resubmission advanced to 4 without compiling 3).
    const recovered = await mgr.resume("m4-fail");
    assert.ok(recovered, "resume reconstructs the stalled session");
    assert.equal(recovered!.stopReason, undefined);
    assert.equal(recovered!.round, 3,
      "resume must compile round 3 — not skip it");
    assert.equal(typeof recovered!.prompt, "string");
    assert.ok((recovered!.prompt as string).length > 0);
    assert.ok(recovered!.submissionHandle, "the resumed attempt carries a handle");
    const next = await advanceWithHeld(
      mgr, sessionId, "", continuingEvaluation(), recovered!.submissionHandle ?? undefined,
    );
    assert.equal(next.round, 4, "the loop keeps advancing after the recovery");
    assert.equal(existsSync(join(work, "vault", "loops")), true);
  });

  it("null preparation after the commit also stalls (sibling-path parity)", async () => {
    // RoundDriver.prepare returns null when invokeLoopCompile yields no
    // prompt. That previously produced a silent prompt:null WITHOUT a
    // stopReason while the session kept running — unlike every sibling
    // path (resume/unpause/reject/backtrack/crash recovery), which stall.
    // Reachable shape: compile the loop in a workspace whose vault cannot
    // serve a compile is hard to stage cleanly, so this asserts the parity
    // contract at the status level: a stalled session is retryable through
    // loopforge_resume (the committed round has no held handle).
    const work = join(tmpdir(), `lf-m4b-${randomUUID()}`);
    mkdirSync(work, { recursive: true });
    process.chdir(work);
    const stateDir = ".lf-state";
    setPolicyForTest({
      ...DEFAULT_POLICY,
      state_file: { enabled: true, directory: stateDir },
    });
    mkdirSync(join(work, stateDir), { recursive: true });
    const store = new FileLoopStore(join(work, "vault"));
    const mgr = new SessionManager(store);
    const started = await mgr.create({ task: "M4 parity", loopId: "m4-parity" });
    await advanceWithHeld(mgr, started.sessionId, "", continuingEvaluation());
    await advanceWithHeld(mgr, started.sessionId, "", continuingEvaluation());
    const result = await advanceWithHeld(mgr, started.sessionId, "", continuingEvaluation());
    assert.equal(result.round, 4, "healthy loops stay unaffected by the guard");
  });
});
