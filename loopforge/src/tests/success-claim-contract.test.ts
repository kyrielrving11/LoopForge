/** Structural validation must precede side effects on every path. */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager } from "../mcp/session.js";
import { FileLoopStore } from "../loop-store.js";
import { VaultSessionStateStore } from "../storage.js";
import type { SessionStateStore } from "../storage.js";
import { FileWorkspaceCheckpointStore } from "../workspace-checkpoint.js";
import { MemoryLoopStore, evaluationFor } from "./_helpers.js";
import { resetPolicy } from "../policy.js";
import { getPolicyMetrics, resetPolicyMetrics } from "../policy-metrics.js";
import { EvaluationContractError } from "../errors.js";
import {
  RoundTransactionCoordinator,
  prepareRoundTransaction,
} from "../round-transaction.js";

afterEach(() => resetPolicy());

const CRITERION = "Task goal achieved with verifiable evidence";

describe("B3 evaluation boundary", () => {
  it("returns evaluation_invalid with zero side effects and the same handle", async () => {
    resetPolicy();
    resetPolicyMetrics();
    const store = new MemoryLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({
        task: "Success conflict",
        loopId: "success-conflict",
        criteria: [CRITERION],
      });
      const handle = mgr.getSubmissionHandle(started.sessionId)!;
      const entriesBefore = store.listEntries("success-conflict").length;
      const result = await mgr.advance(
        handle,
        "",
        { decision: "complete", memory_patch: {}, next_context: null },
      );

      assert.equal(result.submissionError?.code, "evaluation_invalid");
      assert.ok(
        (result.submissionError?.details?.diagnostics as Array<{ code: string }>)
          .some((diagnostic) => diagnostic.code === "invalid_value"),
        "the dedicated diagnostic names the contract defect",
      );
      assert.equal(store.listEntries("success-conflict").length, entriesBefore,
        "no Vault entry");
      assert.equal(mgr.get(started.sessionId)?.currentRound, 1,
        "no round advance");
      assert.deepEqual(mgr.getSubmissionHandle(started.sessionId), handle,
        "the same handle can retry");
      assert.equal(getPolicyMetrics("success-conflict").committedRounds ?? 0, 0);

      // The same handle is still usable for a contract-valid submission.
      const accepted = await mgr.advance(handle, "", evaluationFor({
        decision: "complete",
      }));
      assert.equal(accepted.stopReason, "completed");
    } finally {
      mgr.close();
    }
  });

});

describe("v4.1.4 — the refusal saves no session and captures no checkpoint", () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "lf-contract",
    GIT_AUTHOR_EMAIL: "lf-contract@example.invalid",
    GIT_COMMITTER_NAME: "lf-contract",
    GIT_COMMITTER_EMAIL: "lf-contract@example.invalid",
  };
  const git = (dir: string, ...args: string[]): void => {
    execFileSync("git", args, {
      cwd: dir,
      env: GIT_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
  let workspace = "";
  let storeDir = "";
  let originalCwd = "";

  beforeEach(() => {
    resetPolicy();
    originalCwd = process.cwd();
    workspace = mkdtempSync(join(tmpdir(), "lf-success-claim-ws-"));
    storeDir = mkdtempSync(join(tmpdir(), "lf-success-claim-store-"));
    process.chdir(workspace);
    git(workspace, "init", "-q");
    writeFileSync(join(workspace, ".gitignore"), ".loopforge/\n");
    writeFileSync(join(workspace, "baseline.txt"), "baseline\n");
    git(workspace, "add", ".");
    git(workspace, "commit", "-q", "-m", "baseline");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const path of [workspace, storeDir]) {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // Platform temp cleanup is the backstop.
      }
    }
  });

  it("leaves the session document and the checkpoint store untouched", async () => {
    const fileStore = new FileLoopStore(join(storeDir, ".loopforge"));
    const loopId = "success-conflict-files";
    const checkpoints = new FileWorkspaceCheckpointStore(
      fileStore.loopDir(loopId), loopId);
    const inner = new VaultSessionStateStore(fileStore);
    let saves = 0;
    const sessionStore: SessionStateStore = {
      load: (id) => inner.load(id),
      list: () => inner.list(),
      save: (entry, opts) => {
        saves++;
        inner.save(entry, opts);
      },
      acquireLease: (id, ownerId, leaseMs, now) =>
        inner.acquireLease?.(id, ownerId, leaseMs, now),
      renewLease: (id, token, leaseMs, now) =>
        inner.renewLease?.(id, token, leaseMs, now) ?? false,
      releaseLease: (id, token) => inner.releaseLease?.(id, token) ?? false,
    };
    const manifests = (): number => existsSync(checkpoints.checkpointsDir)
      ? readdirSync(checkpoints.checkpointsDir).length
      : 0;
    const mgr = new SessionManager(fileStore, sessionStore, () => checkpoints);
    try {
      const started = await mgr.create({
        task: "Success conflict on disk",
        loopId,
        criteria: [CRITERION],
      });
      const handle = mgr.getSubmissionHandle(started.sessionId)!;
      const checkpointsBefore = manifests();
      assert.ok(checkpointsBefore > 0, "the held round captured its before-image");
      const sessionBefore = JSON.stringify(fileStore.readSession(loopId));
      saves = 0;

      const refused = await mgr.advance(handle, "", { decision: "continue", memory_patch: {} });
      assert.equal(refused.submissionError?.code, "evaluation_invalid");
      assert.equal(saves, 0, "no session save");
      assert.equal(JSON.stringify(fileStore.readSession(loopId)), sessionBefore,
        "the session document is byte-identical");
      assert.equal(manifests(), checkpointsBefore, "no checkpoint");

      // The probes are live: an accepted round saves the session and
      // captures the next round's before-image.
      const accepted = await mgr.advance(handle, "", evaluationFor({
        decision: "continue",
      }));
      assert.equal(accepted.round, 2);
      assert.ok(saves > 0, "an accepted round saves the session");
      assert.ok(manifests() > checkpointsBefore,
        "an accepted round captures the next before-image");
    } finally {
      mgr.close();
    }
  });
});

describe("v4.1.4 — the library commit path refuses it too", () => {
  it("throws EvaluationContractError before any commit", () => {
    resetPolicy();
    const store = new MemoryLoopStore();
    const coordinator = new RoundTransactionCoordinator(store);
    const snapshot = prepareRoundTransaction("library-conflict", 1, []);
    assert.throws(
      () => coordinator.process({
        snapshot: {
          ...snapshot,
          compiled: {
            task: "t",
            goalId: "",
            planConstraints: [],
          },
          operatorAcceptance: {
            task: "t",
            success_criteria: [CRITERION],
            hard_constraints: [],
          },
        },
        selfEval: { decision: "complete", memory_patch: { show_next: [] } } as unknown as import("../protocol.js").SelfEvaluation,
        actualEvidence: [],
        lease: { ownerId: "contract-test", leaseEpoch: 0 },
      }),
      (error: unknown) =>
        error instanceof EvaluationContractError &&
        error.issues.some((issue) => issue.path === "memory_patch.show_next"),
    );
    assert.equal(store.listEntries("library-conflict").length, 0, "nothing was committed");
  });
});
