import { describe, it } from "node:test";
import { deltasFrom, evaluationFor } from "./_helpers.js";
import assert from "node:assert/strict";
import {
  CommandEvidenceProvider,
  EvidenceCollector,
  resolveEntrypointFiles,
} from "../evidence-provider.js";
import { deriveEvidencePosture } from "../evidence-posture.js";
import type { CommandEvidencePolicy } from "../policy.js";
import { resetPolicy } from "../policy.js";
import { evaluateRoundGate } from "../round-gate.js";

function config(overrides: Partial<CommandEvidencePolicy> = {}): CommandEvidencePolicy {
  return {
    name: "node-check",
    enabled: true,
    executable: process.execPath,
    args: ["-e", "process.stdout.write('ok')"],
    cwd: ".",
    phase: "after",
    required: true,
    timeout_ms: 2000,
    max_output_chars: 20_000,
    success_exit_codes: [0],
    ...overrides,
  };
}

async function capture(
  provider: CommandEvidenceProvider,
  phase: "before" | "after" = "after",
) {
  const controller = new AbortController();
  return provider.capture({
    signal: controller.signal,
    timeoutMs: 5000,
    loopId: "command-test",
    phase,
  });
}

describe("CommandEvidenceProvider", () => {
  it("runs an explicit executable without a shell", async () => {
    const argument = "value; echo must-not-run";
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "process.stdout.write(process.argv[1])", argument],
    })));
    assert.equal(snapshot?.status, "passed");
    assert.equal(snapshot?.data.stdoutExcerpt, argument);
    assert.equal(snapshot?.data.exitCode, 0);
  });

  it("captures a failing exit code as structured evidence", async () => {
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "process.stderr.write('bad'); process.exit(7)"],
    })));
    assert.equal(snapshot?.status, "failed");
    assert.equal(snapshot?.data.exitCode, 7);
    assert.equal(snapshot?.data.stderrExcerpt, "bad");
  });

  it("terminates a command at its own deadline", async () => {
    const started = Date.now();
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "setTimeout(() => {}, 10000)"],
      timeout_ms: 40,
    })));
    assert.equal(snapshot?.status, "timeout");
    assert.ok(Date.now() - started < 1000);
  });

  it("caps combined retained output and reports truncation", async () => {
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "process.stdout.write('x'.repeat(100))"],
      max_output_chars: 10,
    })));
    assert.equal(snapshot?.data.stdoutExcerpt, "xxxxxxxxxx");
    assert.equal(snapshot?.data.truncated, true);
  });

  it("L8: honors a configured cap larger than the old 20k clamp", async () => {
    // The old code silently clamped max_output_chars at 20_000 — a policy
    // configured with 50_000 retained only 20k of a 30k stream.
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "process.stdout.write('x'.repeat(30_000))"],
      max_output_chars: 50_000,
    })));
    assert.equal(snapshot?.data.truncated, false,
      "30k of output under a 50k cap must not be truncated");
    assert.equal((snapshot?.data.stdoutExcerpt as string).length, 30_000,
      "the configured cap must be honored above 20k");
  });

  it("records missing executables and unsafe cwd without throwing", async () => {
    // v3.8: a missing executable is `unavailable` (the machine could not
    // observe anything); an unsafe cwd is `error` (the configuration is
    // wrong). Both are recorded, never thrown.
    const missing = await capture(new CommandEvidenceProvider(config({
      executable: `loopforge-missing-${Date.now()}`,
    })));
    assert.equal(missing?.status, "unavailable");
    assert.equal(missing?.data.failureDetail, "ENOENT");

    const invalid = await capture(new CommandEvidenceProvider(config({ cwd: ".." })));
    assert.equal(invalid?.status, "error");
    assert.match(String(invalid?.data.failureDetail), /workspace/);
  });

  it("does not run after-only commands in the before phase", async () => {
    const snapshot = await capture(new CommandEvidenceProvider(config()), "before");
    assert.equal(snapshot, null);
  });

  it("v3.3: resolves workspace entrypoint files from the args", async () => {
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "process.exit(0)", "src/evidence-provider.ts"],
    })));
    assert.equal(snapshot?.status, "passed");
    assert.ok(
      (snapshot?.data.entrypointFiles as string[]).includes("src/evidence-provider.ts"),
      "args resolving to workspace files must be listed as entrypoints",
    );
  });

  it("uses the evidence workspace override for command cwd and entrypoints", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "loopforge-command-cwd-"));
    const nested = join(root, "package");
    mkdirSync(nested);
    writeFileSync(join(nested, "package.json"), "{}");
    try {
      const snapshot = await new CommandEvidenceProvider(config({
        cwd: "package",
        args: ["-e", "process.stdout.write(process.cwd())", "package.json"],
      })).capture({
        signal: new AbortController().signal,
        timeoutMs: 5000,
        phase: "after",
        cwd: root,
      });
      assert.equal(snapshot?.status, "passed");
      assert.equal(snapshot?.data.stdoutExcerpt, nested);
      assert.deepEqual(snapshot?.data.entrypointFiles, ["package/package.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("v3.8.1: a direct executable resolves no entrypoint it does not name", async () => {
    // v3.3 added `package.json` to EVERY command's entrypoint set, so a round
    // that touched it was reported as "the verification entrypoint changed"
    // even when the command (here `node -e …`) has nothing to do with it.
    const snapshot = await capture(new CommandEvidenceProvider(config({
      args: ["-e", "process.exit(0)"],
    })));
    assert.equal(snapshot?.status, "passed");
    const entrypoints = (snapshot?.data.entrypointFiles ?? []) as string[];
    assert.deepEqual(entrypoints, [],
      "nothing on this command line is a workspace file, so nothing is an entrypoint",
    );
  });

  it("v3.8.1: a package-manager invocation DOES resolve package.json", () => {
    // `npm test` runs whatever `scripts.test` names, so package.json is the
    // harness definition there and an edit to it must stay observable.
    // Asserted through the pure derivation: a bare `npm` is not spawnable
    // without a shell (the runtime runs commands with `shell: false`), and
    // faking a manager per platform would test the fixture, not the rule.
    assert.deepEqual(
      resolveEntrypointFiles("npm", ["test"], "."),
      ["package.json"],
      "a package manager is defined by package.json",
    );
    assert.deepEqual(
      resolveEntrypointFiles("npm.cmd", ["run", "verify"], "."),
      ["package.json"],
      "the Windows shim is the same invocation",
    );
    assert.deepEqual(
      resolveEntrypointFiles(process.execPath, ["-e", "process.exit(0)"], "."),
      [],
      "a direct executable depends on nothing in the workspace",
    );
  });
});

describe("v4.1.4 — a capture the collector ends still names its command", () => {
  it("attributes a thrown capture to its command, so the posture and the gate see it", async () => {
    const provider = new CommandEvidenceProvider(config({ name: "broken" }));
    // A policy argv the platform refuses to spawn makes capture() throw; the
    // collector, not the provider, records the failure.
    provider.capture = () => Promise.reject(new Error("spawn EINVAL"));
    const [observation] = await new EvidenceCollector([provider])
      .collectAsync({ phase: "after", timeoutMs: 5000 });
    assert.ok(observation && observation.kind === "command");
    assert.equal(observation.status, "error");
    assert.equal(observation.data.commandId, "broken");
    assert.equal(observation.data.required, true);
    assert.equal(observation.data.exitCode, null);
    assert.match(String(observation.data.failureDetail), /spawn EINVAL/);

    const posture = deriveEvidencePosture({
      round: 1,
      kind: "evaluation",
      afterEvidence: [observation],
      evidenceDeltas: deltasFrom([observation]),
      interRoundDrift: { status: "not_applicable", reason: "first_round" },
    });
    assert.deepEqual(
      posture.commands.map((command) =>
        [command.commandId, command.status, command.required, command.exitCode]),
      [["broken", "error", true, null]],
      "the failure is listed, never filtered out",
    );

    const gate = evaluateRoundGate({
      selfEval: evaluationFor({ outcome: "success", shouldContinue: false }),
      afterEvidence: [observation],
      gateEntries: [],
      rejectionStreak: { checkId: null, consecutive: 0 },
    });
    assert.equal(gate.decision.action, "reject",
      "a required command that never ran did not pass");
  });

  it("names an after-only command in the before phase too", async () => {
    const [observation] = await new EvidenceCollector([
      new CommandEvidenceProvider(config()),
    ]).collectAsync({ phase: "before", timeoutMs: 5000 });
    assert.ok(observation && observation.kind === "command");
    assert.equal(observation.phase, "before");
    assert.equal(observation.status, "unavailable");
    assert.equal(observation.data.commandId, "node-check");
  });
});

describe("required command verification", () => {
  it("rejects a success claim when a required command failed", () => {
    const evaluation = evaluationFor({ outcome: "success", shouldContinue: false });
    const result = evaluateRoundGate({
      selfEval: evaluation,
      afterEvidence: [{
        schemaVersion: 1,
        providerId: "command:test",
        kind: "command",
        phase: "after",
        startedAt: 0,
        finishedAt: 0,
        status: "failed",
        files: [],
        data: {
          commandId: "tests",
          argv: ["npm", "test"],
          cwd: ".",
          configHash: "0".repeat(64),
          required: true,
          exitCode: 1,
          signal: null,
          durationMs: 1,
          stdoutSha256: "0".repeat(64),
          stderrSha256: "0".repeat(64),
          stdoutExcerpt: "",
          stderrExcerpt: "",
          truncated: false,
          entrypointFiles: [],
        },
      }],
      gateEntries: [],
      rejectionStreak: { checkId: null, consecutive: 0 },
    });
    assert.equal(result.decision.action, "reject");
    assert.equal(
      result.findings.some((flag) => flag.check === "required_command_failed"),
      true,
    );
  });

  it("does not reject optional command failures", () => {
    resetPolicy();
    try {
      const evaluation = evaluationFor({
        outcome: "success",
        shouldContinue: false,
      });
      const result = evaluateRoundGate({
        selfEval: evaluation,
        afterEvidence: [{
          schemaVersion: 1,
          providerId: "command:optional",
          kind: "command",
          phase: "after",
          startedAt: 0,
          finishedAt: 0,
          status: "failed",
          files: [],
          data: {
            commandId: "lint",
            argv: ["npm", "run", "lint"],
            cwd: ".",
            configHash: "0".repeat(64),
            required: false,
            exitCode: 1,
            signal: null,
            durationMs: 1,
            stdoutSha256: "0".repeat(64),
            stderrSha256: "0".repeat(64),
            stdoutExcerpt: "",
            stderrExcerpt: "",
            truncated: false,
            entrypointFiles: [],
          },
        }],
        gateEntries: [],
        rejectionStreak: { checkId: null, consecutive: 0 },
      });
      assert.equal(result.decision.action, "accept");
    } finally {
      resetPolicy();
    }
  });
});
