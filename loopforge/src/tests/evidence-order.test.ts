import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { deriveInterRoundDrift, EvidenceCollector } from "../evidence-provider.js";
import type { EvidenceProvider } from "../evidence-provider.js";
import type { MachineObservation } from "../protocol.js";
import { GIT_OBSERVATION_SCHEMA_VERSION } from "../protocol.js";

function observation(
  providerId: string,
  kind: "git" | "command" | "custom",
  phase: "before" | "after",
  data: Record<string, unknown> = {},
): MachineObservation {
  return {
    schemaVersion: kind === "git" ? GIT_OBSERVATION_SCHEMA_VERSION : 1,
    providerId,
    kind,
    phase,
    startedAt: Date.now(),
    finishedAt: Date.now(),
    status: "observed",
    files: [],
    data,
  } as MachineObservation;
}

function provider(
  name: string,
  kind: "git" | "command" | "custom",
  run: (phase: "before" | "after") => Promise<MachineObservation> | MachineObservation,
): EvidenceProvider {
  return {
    name,
    kind,
    capture: (context) => run(context?.phase ?? "after"),
  } as EvidenceProvider;
}

describe("evidence phase ordering", () => {
  it("captures Git before commands in before, and after commands in after", async () => {
    const log: string[] = [];
    const git = provider("git-fake", "git", (phase) => {
      log.push(`git:${phase}`);
      return observation("git-fake", "git", phase);
    });
    const command = provider("command-fake", "command", async (phase) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`command:${phase}`);
      return observation("command-fake", "command", phase);
    });
    const custom = provider("custom-fake", "custom", (phase) => {
      log.push(`custom:${phase}`);
      return observation("custom-fake", "custom", phase);
    });
    const collector = new EvidenceCollector([git, command, custom]);

    const before = await collector.collectAsync({ phase: "before" });
    assert.deepEqual(before.map((item) => item.providerId),
      ["git-fake", "command-fake", "custom-fake"],
      "output follows declaration order");
    assert.equal(log[0], "git:before", "Git boundary is first in before");
    assert.ok(log.indexOf("command:before") > 0);

    log.length = 0;
    const after = await collector.collectAsync({ phase: "after" });
    assert.deepEqual(after.map((item) => item.providerId),
      ["git-fake", "command-fake", "custom-fake"],
      "output follows declaration order");
    assert.equal(log[log.length - 1], "git:after", "Git boundary is last in after");
    assert.ok(log.indexOf("command:after") < log.indexOf("git:after"));
    assert.ok(log.indexOf("custom:after") < log.indexOf("git:after"));
  });

  it("the after Git boundary sees files written by a command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-order-"));
    const file = join(dir, "tracked.txt");
    writeFileSync(file, "before");
    try {
      const git = provider("git-fake", "git", (phase) => observation(
        "git-fake", "git", phase,
        { content: readFileSync(file, "utf8") },
      ));
      const command = provider("command-fake", "command", async (phase) => {
        if (phase === "after") writeFileSync(file, "after");
        return observation("command-fake", "command", phase);
      });
      const collector = new EvidenceCollector([git, command]);
      const before = await collector.collectAsync({ phase: "before" });
      assert.equal((before[0]!.data as { content: string }).content, "before");
      const after = await collector.collectAsync({ phase: "after" });
      assert.equal((after[0]!.data as { content: string }).content, "after",
        "the after boundary is captured after the command finished");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derives the three-state inter-round drift fact", () => {
    const git = (phase: "before" | "after", fingerprints: Record<string, string>) =>
      observation("git", "git", phase, { fingerprints });
    const observed = deriveInterRoundDrift({
      previousRound: 1,
      previousAfter: [git("after", { "a.ts": "1", "b.ts": "2" })],
      currentBefore: [git("before", { "a.ts": "1", "b.ts": "3" })],
      restore: false,
      gitConfigured: true,
    });
    assert.deepEqual(observed, {
      status: "observed",
      previousRound: 1,
      changedFiles: ["b.ts"],
      changedFileCount: 1,
    });
    assert.deepEqual(deriveInterRoundDrift({
      previousRound: null,
      previousAfter: [],
      currentBefore: [],
      restore: false,
      gitConfigured: true,
    }), { status: "not_applicable", reason: "first_round" });
    assert.deepEqual(deriveInterRoundDrift({
      previousRound: 1,
      previousAfter: [],
      currentBefore: [],
      restore: true,
      gitConfigured: true,
    }), { status: "not_applicable", reason: "recovery_baseline" });
    assert.deepEqual(deriveInterRoundDrift({
      previousRound: 1,
      previousAfter: [],
      currentBefore: [],
      restore: false,
      gitConfigured: false,
    }), { status: "not_applicable", reason: "git_not_observed" });
    assert.deepEqual(deriveInterRoundDrift({
      previousRound: 1,
      previousAfter: [],
      currentBefore: [git("before", {})],
      restore: false,
      gitConfigured: true,
    }), { status: "unknown", reason: "previous_after_missing" });
    assert.deepEqual(deriveInterRoundDrift({
      previousRound: 1,
      previousAfter: [git("after", {})],
      currentBefore: [],
      restore: false,
      gitConfigured: true,
    }), { status: "unknown", reason: "current_before_missing" });
  });

  it("timeout and error observations survive the phase scheduler", async () => {
    const git = provider("git-fake", "git", (phase) =>
      observation("git-fake", "git", phase));
    const failing = provider("failing", "command", () => {
      throw new Error("boom");
    });
    const collector = new EvidenceCollector([git, failing]);
    const after = await collector.collectAsync({ phase: "after" });
    assert.equal(after.length, 2);
    assert.equal(after[0]!.providerId, "git-fake");
    assert.equal(after[1]!.status, "error");
  });

  it("skips after Git when a timed-out provider can still mutate the workspace", async () => {
    const log: string[] = [];
    const late = provider("late-command", "command", async (phase) => {
      await new Promise((resolve) => setTimeout(resolve, 35));
      log.push(`late:${phase}`);
      return observation("late-command", "command", phase);
    });
    const git = provider("git-fake", "git", (phase) => {
      log.push(`git:${phase}`);
      return observation("git-fake", "git", phase);
    });
    const after = await new EvidenceCollector([git, late]).collectAsync({
      phase: "after",
      timeoutMs: 5,
    });
    assert.equal(after[0]!.status, "aborted");
    assert.equal(after[1]!.status, "timeout");
    assert.deepEqual(log, [], "Git does not sample while timed-out work may continue");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(log, ["late:after"]);
  });

});
