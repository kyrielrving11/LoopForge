/** v4.1.7 WP3 — Dream response delivery.
 *
 *  `delivery` is a response-shape choice: both modes run the same validation,
 *  compile, save, handle rotation and state-file publication. `effect` is
 *  delivered only when LoopForge can prove (by structural fields and hashes,
 *  never memory semantics) that the recompile changed nothing outside Loop
 *  Memory. Otherwise the response is the full prompt plus a named fallback.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_POLICY,
  getPolicy,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { CountingLoopStore, MemoryLoopStore } from "./_helpers.js";

let workspace = "";
let originalCwd = "";

beforeEach(() => {
  resetPolicy();
  setPolicyForTest({
    ...DEFAULT_POLICY,
    evidence: {
      ...DEFAULT_POLICY.evidence,
      providers: [],
      commands: [],
    },
  });
  originalCwd = process.cwd();
  workspace = mkdtempSync(join(tmpdir(), "loopforge-dream-delivery-"));
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(originalCwd);
  resetPolicy();
  rmSync(workspace, { recursive: true, force: true });
});

async function start(
  loopId: string,
  store = new MemoryLoopStore(),
  task = "Dream delivery",
): Promise<{ mgr: SessionManager; store: MemoryLoopStore; sessionId: string }> {
  const mgr = new SessionManager(store);
  const started = await mgr.create({ task, loopId });
  return { mgr, store, sessionId: started.sessionId };
}

async function dream(
  mgr: SessionManager,
  sessionId: string,
  memoryPatch: unknown,
  delivery: "full" | "effect",
): Promise<Record<string, unknown>> {
  return TOOL_HANDLERS.loopforge_dream(mgr, {
    submissionHandle: mgr.getSubmissionHandle(sessionId),
    memory_patch: memoryPatch,
    delivery,
  });
}

function snapshotFacts(session: { roundSnapshot?: { promptArtifact?: { promptHash: string; stateHash: string } | null; transactionId: string; round: number; attempt: number; dreams: unknown[] } | null }): Record<string, unknown> {
  const snapshot = session.roundSnapshot!;
  return {
    transactionId: snapshot.transactionId,
    round: snapshot.round,
    attempt: snapshot.attempt,
    dreams: snapshot.dreams,
    promptHash: snapshot.promptArtifact?.promptHash,
    stateHash: snapshot.promptArtifact?.stateHash,
  };
}

describe("v4.1.7 — dream delivery modes", () => {
  it("defaults MCP to a receipt for an ordinary marked note", async () => {
    const { mgr, sessionId } = await start("dream-short");
    try {
      const saved = await TOOL_HANDLERS.loopforge_dream(mgr, {
        submissionHandle: mgr.getSubmissionHandle(sessionId),
        memory_patch: { upsert: [{ id: "x", text: "private doubt" }], revisit: [{ memoryId: "x", op: "mark" }] },
      });
      assert.equal((saved.dream as { delivery: string }).delivery, "effect");
      assert.doesNotMatch(JSON.stringify(saved), /private doubt/);
      assert.equal(saved.prompt, undefined);
      assert.match(JSON.stringify(saved.dream), /"revisit":"marked"/);
    } finally { mgr.close(); }
  });

  it("full and effect produce the same held transaction; effect carries no memory body", async () => {
    const fullRun = await start("dream-parity");
    const effectRun = await start("dream-parity");
    const patch = {
      upsert: [{ id: "plan", text: "UNIQUE_DREAM_BODY_MARKER" }],
    };
    try {
      const full = await dream(fullRun.mgr, fullRun.sessionId, patch, "full");
      const effect = await dream(effectRun.mgr, effectRun.sessionId, patch, "effect");
      assert.equal((full.dream as { delivery?: string }).delivery, "full");
      assert.equal((effect.dream as { delivery?: string }).delivery, "effect");
      assert.equal(typeof full.prompt, "string");
      assert.equal("prompt" in effect, false, "effect never returns the prompt");
      assert.doesNotMatch(JSON.stringify(effect), /UNIQUE_DREAM_BODY_MARKER/,
        "effect never returns memory bodies");
      assert.match(String(effect.stateHash), /^[0-9a-f]{64}$/);
      assert.equal(effect.guidanceId, full.guidanceId);
      assert.equal(effect.attempt, 1);
      assert.ok(!("stateHash" in (effect.dream as object)) && !("attempt" in (effect.dream as object)));
      assert.ok(effect.submissionHandle);

      assert.deepEqual(
        snapshotFacts(fullRun.mgr.get(fullRun.sessionId)!),
        snapshotFacts(effectRun.mgr.get(effectRun.sessionId)!),
        "the same patch is the same held transaction in both modes",
      );
      assert.deepEqual(
        (full.submissionHandle as { transactionId: string }).transactionId,
        (effect.submissionHandle as { transactionId: string }).transactionId,
      );
    } finally {
      fullRun.mgr.close();
      effectRun.mgr.close();
    }
  });

  it("effect reads history exactly once (the reproduction shares it)", async () => {
    const store = new CountingLoopStore();
    const run = await start("dream-effect-budget", store);
    try {
      // Fetching the handle itself reads history; the dream must then own
      // exactly one read. Capture it before the budget window opens.
      const handle = run.mgr.getSubmissionHandle(run.sessionId);
      store.resetListEntries();
      const result = await TOOL_HANDLERS.loopforge_dream(run.mgr, {
        submissionHandle: handle,
        memory_patch: { upsert: [{ id: "plan", text: "budget" }] },
        delivery: "effect",
      });
      assert.equal((result.dream as { delivery?: string }).delivery, "effect");
      assert.equal(store.countListEntries("dream-effect-budget"), 1);
    } finally {
      run.mgr.close();
    }
  });

  it("falls back to full when the held prompt is no longer reproducible", async () => {
    const run = await start("dream-policy-change");
    try {
      // A compile-input change between the held prompt and the dream.
      getPolicy().state_file.directory = ".moved-state";
      const result = await dream(run.mgr, run.sessionId, {
        upsert: [{ id: "plan", text: "policy changed" }],
      }, "effect");
      const dreamBlock = result.dream as {
        delivery?: string; delivery_fallback?: string;
      };
      assert.equal(dreamBlock.delivery, "full");
      assert.equal(dreamBlock.delivery_fallback, "held_prompt_changed");
      assert.equal(typeof result.prompt, "string", "full returns the prompt");
    } finally {
      run.mgr.close();
    }
  });

  it("falls back to full when the state file had to be inlined", async () => {
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] },
      state_file: { enabled: true, directory: ".state" },
    });
    const run = await start("dream-inline");
    try {
      const stateDir = join(workspace, ".state");
      rmSync(stateDir, { recursive: true, force: true });
      writeFileSync(stateDir, "not a directory", "utf8");
      const result = await dream(run.mgr, run.sessionId, {
        upsert: [{ id: "plan", text: "inline fallback" }],
      }, "effect");
      const dreamBlock = result.dream as {
        delivery?: string; delivery_fallback?: string;
      };
      assert.equal(dreamBlock.delivery, "full");
      assert.equal(dreamBlock.delivery_fallback, "state_file_unavailable");
      assert.equal(typeof result.prompt, "string");
      assert.ok(!String(result.prompt).includes("📄 State file:"),
        "the delivered prompt is the inline fallback");
    } finally {
      run.mgr.close();
    }
  });

  it("allows effect after the current answer was delivered inline and remains unchanged", async () => {
    const run = await start("dream-assistance");
    try {
      const handle = run.mgr.getSubmissionHandle(run.sessionId);
      const requested = await TOOL_HANDLERS.loopforge_operator_assist(run.mgr, {
        operation: "request",
        submissionHandle: handle,
        question: "Which branch?",
        blocker: "Two branches are open.",
        context: "release/1 and release/2 are both open.",
        attempted: ["Inspected the branches"],
      });
      assert.equal(requested.error, undefined);
      const requestId = String(requested.requestId);
      const answered = await TOOL_HANDLERS.loopforge_operator_assist(run.mgr, {
        operation: "respond",
        submissionHandle: handle,
        requestId,
        response: "Use release/2.",
      });
      assert.equal(answered.error, undefined);
      const result = await dream(run.mgr, run.sessionId, {
        upsert: [{ id: "plan", text: "after the answer" }],
      }, "effect");
      const dreamBlock = result.dream as {
        delivery?: string; delivery_fallback?: string;
      };
      assert.match(String(answered.prompt), /Use release\/2/);
      assert.equal(dreamBlock.delivery, "effect");
      assert.equal(dreamBlock.delivery_fallback, undefined);
      assert.ok(!result.prompt);
    } finally {
      run.mgr.close();
    }
  });

  it("falls back to full when the memory growth changes the optional-section outcome", async () => {
    // Budget pressure makes the recompiled action surface differ: the held
    // prompt's protected content fits its L1 budget, and one dream entry
    // pushes it over. `protectedOverflow` is a structural artifact fact, so
    // `effect` must degrade to `full`. (Compile warnings cannot be produced
    // through the MCP path — the compiler's warning sources are library-only;
    // the truncated-section guard itself is covered by the assembler unit
    // test.)
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] },
      prompt: { ...DEFAULT_POLICY.prompt, l1_max_chars: 2_000 },
    });
    const run = await start("dream-budget");
    try {
      const advanced = await run.mgr.advance(
        run.mgr.getSubmissionHandle(run.sessionId),
        {
          decision: "continue",
          output_summary: "same invocation",
          next_context: "same_invocation",
          memory_patch: { upsert: [], remove: [] },
        },
      );
      assert.equal(advanced.round, 2);
      const held = run.mgr.get(run.sessionId)!.roundSnapshot!;
      assert.equal(held.promptArtifact?.level, "l1");
      assert.equal(held.promptArtifact?.protectedOverflow, false,
        "the held prompt fits its budget");

      const result = await dream(run.mgr, run.sessionId, {
        upsert: [
          { id: "big-a", text: "m".repeat(950) },
          { id: "big-b", text: "n".repeat(950) },
        ], display: [{ id: "big-a", expanded: true }, { id: "big-b", expanded: true }],
      }, "effect");
      const dreamBlock = result.dream as {
        delivery?: string; delivery_fallback?: string;
      };
      assert.equal(dreamBlock.delivery, "full");
      assert.equal(dreamBlock.delivery_fallback, "action_surface_changed");
    } finally {
      run.mgr.close();
    }
  });

  it("an effect dream survives a restart: resume returns the full prompt with the dream", async () => {
    const loopId = "dream-restart";
    const store = new MemoryLoopStore();
    const run = await start(loopId, store);
    const result = await dream(run.mgr, run.sessionId, {
      upsert: [{ id: "plan", text: "RESTART_DREAM_MARKER" }], display: [{ id: "plan", expanded: true }],
    }, "effect");
    assert.equal((result.dream as { delivery?: string }).delivery, "effect");
    run.mgr.close();

    const restarted = new SessionManager(store);
    try {
      const resumed = await restarted.resume(loopId);
      assert.equal(typeof resumed?.prompt, "string");
      assert.match(String(resumed?.prompt), /RESTART_DREAM_MARKER/);
      assert.deepEqual(resumed?.submissionHandle, result.submissionHandle,
        "the held transaction is the same after a restart");
    } finally {
      restarted.close();
    }
  });

  it("effect replies stay smaller and omit bodies even with shelved bulk writes", async () => {
    const patch = (index: number) => ({
      upsert: [0, 1, 2].map((slot) => ({
        id: `e${index}-${slot}`,
        text: `entry-${index}-${slot}-` + "z".repeat(950),
      })),
    });
    const fullRun = await start("dream-bytes-full");
    const effectRun = await start("dream-bytes-effect");
    try {
      let fullBytes = 0;
      let effectBytes = 0;
      for (let index = 0; index < 4; index++) {
        const full = await dream(fullRun.mgr, fullRun.sessionId, patch(index), "full");
        assert.equal((full.dream as { delivery?: string }).delivery, "full");
        fullBytes += Buffer.byteLength(JSON.stringify(full));
        const effect = await dream(effectRun.mgr, effectRun.sessionId, patch(index), "effect");
        assert.equal((effect.dream as { delivery?: string }).delivery, "effect",
          `dream ${index + 1} stays reduced`);
        assert.doesNotMatch(JSON.stringify(effect), /zzzzzzzzzz/);
        effectBytes += Buffer.byteLength(JSON.stringify(effect));
      }
      assert.ok(effectBytes < fullBytes,
        `effect ${effectBytes} bytes vs full ${fullBytes} bytes`);
    } finally {
      fullRun.mgr.close();
      effectRun.mgr.close();
    }
  });
});
