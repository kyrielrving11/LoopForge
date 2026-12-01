/** v3.8.3 — the trusted entrypoint baseline.
 *
 *  The entrypoint check used to be relative only: "does this file appear in
 *  the round's git change set?". That misses two cases, and this suite pins
 *  both:
 *
 *  - an entrypoint git cannot see at all (gitignored) is in no git diff, so a
 *    script rewritten this round read as untouched;
 *  - a baseline re-derived from the current tree would compare the tampered
 *    state against itself.
 *
 *  The baseline is therefore taken from the filesystem when the round is
 *  PREPARED, and the comparison is absolute: current content vs round-start
 *  content.
 */

import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import {
  captureEntrypointTrust,
  CommandEvidenceProvider,
  commandEntrypointChanged,
  driftedEntrypoints,
  EvidenceCollector,
  resolveEntrypointFiles,
} from "../evidence-provider.js";
import type { CommandObservation } from "../protocol.js";
import { getPolicy } from "../policy.js";

/** A policy whose one enabled command names `script` on its own command line.
 *  `node` is bare, so the script in `args` is the entrypoint candidate. */
function policyWithEntrypoint(script: string): ReturnType<typeof getPolicy> {
  const policy = getPolicy();
  policy.evidence.commands = [{
    name: "verify",
    enabled: true,
    executable: process.execPath,
    args: [script],
    cwd: undefined,
    phase: "after",
    required: false,
    timeout_ms: 5000,
    max_output_chars: 2000,
    success_exit_codes: [0],
  }];
  return policy;
}

function workspace(): string {
  const dir = join(tmpdir(), `lf-entry-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** One enabled after-phase command whose own command line is `args`. */
function policyWithArgs(args: string[]): ReturnType<typeof getPolicy> {
  const policy = policyWithEntrypoint(args[0] ?? "");
  policy.evidence.commands = [{ ...policy.evidence.commands[0]!, args }];
  return policy;
}

async function afterObservation(
  policy: ReturnType<typeof getPolicy>,
  dir: string,
  trust?: Record<string, string>,
): Promise<CommandObservation> {
  const provider = new CommandEvidenceProvider(policy.evidence.commands[0]!);
  const observation = await provider.capture({
    signal: new AbortController().signal,
    timeoutMs: 5000,
    phase: "after",
    cwd: dir,
    ...(trust ? { entrypointTrust: trust } : {}),
  });
  assert.ok(observation && observation.kind === "command");
  return observation as CommandObservation;
}

describe("v3.8.3 — entrypoint trust baseline", () => {
  it("records a present entrypoint and marks an absent candidate as missing", () => {
    const dir = workspace();
    try {
      writeFileSync(join(dir, "verify.js"), "console.log('ok');\n");
      const trust = captureEntrypointTrust(
        policyWithEntrypoint("verify.js"), dir,
      );
      assert.match(trust["verify.js"] ?? "", /^[0-9]+:[0-9a-f]{64}$/);

      // The candidate did not exist at baseline: recorded as absent rather
      // than dropped, which is what makes "created during the round" visible.
      const absent = captureEntrypointTrust(
        policyWithEntrypoint("not-yet.js"), dir,
      );
      assert.equal(absent["not-yet.js"], "missing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a modified entrypoint as drifted, with its round-start state", () => {
    const dir = workspace();
    try {
      const script = join(dir, "verify.js");
      writeFileSync(script, "console.log('ok');\n");
      const trust = captureEntrypointTrust(policyWithEntrypoint("verify.js"), dir);
      assert.deepEqual(driftedEntrypoints(trust, dir), []);

      writeFileSync(script, "console.log('ok'); // rewritten\n");
      assert.deepEqual(driftedEntrypoints(trust, dir), [
        { file: "verify.js", roundStart: "present" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trusts an entry that omits optional keys exactly like the provider runs it", () => {
    // The provider normalizes a missing `phase` to "after" and runs the
    // command after the round; the baseline must cover the same command or a
    // rewritten script would never read as drifted.
    const dir = workspace();
    try {
      const script = join(dir, "verify.js");
      writeFileSync(script, "console.log('ok');\n");
      const policy = getPolicy();
      policy.evidence.commands = [{
        name: " verify ",
        enabled: true,
        executable: ` ${process.execPath} `,
        args: ["verify.js"],
      } as unknown as typeof policy.evidence.commands[number]];
      const trust = captureEntrypointTrust(policy, dir);
      assert.match(trust["verify.js"] ?? "", /^[0-9]+:[0-9a-f]{64}$/);

      writeFileSync(script, "console.log('ok'); // rewritten\n");
      assert.deepEqual(driftedEntrypoints(trust, dir), [
        { file: "verify.js", roundStart: "present" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an entrypoint CREATED after the baseline as drifted/absent", () => {
    const dir = workspace();
    try {
      const trust = captureEntrypointTrust(policyWithEntrypoint("verify.js"), dir);
      assert.equal(trust["verify.js"], "missing");

      writeFileSync(join(dir, "verify.js"), "console.log('ok');\n");
      assert.deepEqual(driftedEntrypoints(trust, dir), [
        { file: "verify.js", roundStart: "absent" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sees an entrypoint change git cannot see at all", () => {
    // The claim this baseline exists for: a gitignored entrypoint appears in
    // no `git status` output, so a delta built on git is blind to it while
    // the filesystem baseline is not.
    const dir = workspace();
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "lf-test", GIT_AUTHOR_EMAIL: "lf@test",
      GIT_COMMITTER_NAME: "lf-test", GIT_COMMITTER_EMAIL: "lf@test",
    };
    const git = (...args: string[]): string =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
    try {
      git("init", "-q");
      writeFileSync(join(dir, ".gitignore"), "verify.js\n");
      writeFileSync(join(dir, "src.ts"), "export const a = 1;\n");
      git("add", ".gitignore", "src.ts");
      git("commit", "-q", "-m", "baseline");

      writeFileSync(join(dir, "verify.js"), "console.log('ok');\n");
      const trust = captureEntrypointTrust(policyWithEntrypoint("verify.js"), dir);

      writeFileSync(join(dir, "verify.js"), "process.exit(0); // always passes\n");

      // git reports nothing: verify.js is ignored, src.ts is untouched.
      assert.equal(git("status", "--porcelain").trim(), "");
      // The baseline reports the change anyway.
      assert.deepEqual(driftedEntrypoints(trust, dir), [
        { file: "verify.js", roundStart: "present" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trusts and observes the workspace CLI a Windows npm shim launches", () => {
    const dir = workspace();
    const shim = join(dir, "node_modules", ".bin", "npm.cmd");
    const cli = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    const policy = getPolicy();
    try {
      mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "npm", "bin"), { recursive: true });
      writeFileSync(shim, "@echo off\n");
      writeFileSync(cli, "process.exit(0);\n");
      writeFileSync(join(dir, "package.json"), "{\"scripts\":{\"test\":\"node -e 0\"}}\n");
      policy.evidence.commands = [{
        name: "verify",
        enabled: true,
        executable: shim,
        args: ["test"],
        cwd: undefined,
        phase: "after",
        required: false,
        timeout_ms: 5000,
        max_output_chars: 2000,
        success_exit_codes: [0],
      }];

      // The SAME launch resolution the runtime uses: npm.cmd walks up to the
      // workspace's Node CLI. Both layers must see it.
      const trust = captureEntrypointTrust(policy, dir, "win32");
      assert.match(
        trust["node_modules/npm/bin/npm-cli.js"] ?? "",
        /^[0-9]+:[0-9a-f]{64}$/,
        "the launched CLI is part of the trusted baseline",
      );
      const entrypoints = resolveEntrypointFiles(
        shim, ["test"], dir, dir, "win32");
      assert.ok(
        entrypoints.includes("node_modules/npm/bin/npm-cli.js"),
        "the launched CLI is part of the command's entrypoint files",
      );

      writeFileSync(cli, "process.exit(0); // replacement\n");
      assert.deepEqual(driftedEntrypoints(trust, dir), [
        {
          file: "node_modules/npm/bin/npm-cli.js",
          roundStart: "present",
        },
      ]);
    } finally {
      policy.evidence.commands = [];
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("v4.1.4: an entrypoint deleted during the round stays an entrypoint and reads as changed", async () => {
    const dir = workspace();
    const policy = policyWithArgs(["a.js", "b.js"]);
    try {
      writeFileSync(join(dir, "a.js"), "process.exit(0);\n");
      writeFileSync(join(dir, "b.js"), "process.exit(0);\n");
      const trust = captureEntrypointTrust(policy, dir);
      const unknownGit = { state: "unknown" as const };

      // One of two entrypoints deleted: the remaining one must not make the
      // command read as "observably unchanged".
      rmSync(join(dir, "b.js"));
      const oneDeleted = await afterObservation(policy, dir, trust);
      assert.deepEqual([...oneDeleted.data.entrypointFiles].sort(), ["a.js", "b.js"]);
      const drifted = new Set(driftedEntrypoints(trust, dir).map((entry) => entry.file));
      assert.equal(
        commandEntrypointChanged(oneDeleted, unknownGit, drifted, true), true);

      // Every entrypoint deleted: a change, never "no resolvable entrypoint".
      rmSync(join(dir, "a.js"));
      const allDeleted = await afterObservation(policy, dir, trust);
      assert.deepEqual([...allDeleted.data.entrypointFiles].sort(), ["a.js", "b.js"]);
      const driftedAll = new Set(driftedEntrypoints(trust, dir).map((entry) => entry.file));
      assert.equal(
        commandEntrypointChanged(allDeleted, unknownGit, driftedAll, true), true);

      // The collector carries the baseline to the command provider.
      const collected = await new EvidenceCollector([
        new CommandEvidenceProvider(policy.evidence.commands[0]!),
      ]).collectAsync({ phase: "after", cwd: dir, entrypointTrust: trust });
      const command = collected.find((item) => item.kind === "command") as
        CommandObservation | undefined;
      assert.deepEqual([...(command?.data.entrypointFiles ?? [])].sort(), ["a.js", "b.js"]);
    } finally {
      policy.evidence.commands = [];
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("v4.1.4: a candidate absent at round start and now is an argument, not an entrypoint", async () => {
    const dir = workspace();
    const policy = policyWithArgs(["-e", "process.exit(0)"]);
    try {
      const trust = captureEntrypointTrust(policy, dir);
      const observation = await afterObservation(policy, dir, trust);
      assert.deepEqual(observation.data.entrypointFiles, []);
      assert.equal(
        commandEntrypointChanged(observation, { state: "unknown" }, new Set(), true),
        null,
        "no resolvable entrypoint stays unknown, never 'unchanged'");
    } finally {
      policy.evidence.commands = [];
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a policy with no enabled after-capable command as an empty baseline", () => {
    const dir = workspace();
    const policy = getPolicy();
    try {
      writeFileSync(join(dir, "verify.js"), "console.log('ok');\n");
      policy.evidence.commands = [];
      assert.deepEqual(captureEntrypointTrust(policy, dir), {});
      // An absent baseline means "no absolute arm", never a false positive.
      assert.deepEqual(driftedEntrypoints(undefined, dir), []);
    } finally {
      policy.evidence.commands = [];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
