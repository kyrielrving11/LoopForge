/** v3.8 — static/observed verification capability. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  capabilityWarnings,
  deriveEvidenceCapability,
  deriveObservedCapability,
  registerEvidenceProvider,
  unregisterEvidenceProvider,
} from "../evidence-provider.js";
import {
  commandConfigHash,
  deriveConfiguredCapability,
  DEFAULT_POLICY,
  getPolicy,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import type { CommandObservation, MachineObservation } from "../protocol.js";
import type { LoopPolicy } from "../policy.js";
import { gitState, MemoryLoopStore } from "./_helpers.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";

function policy(overrides: Partial<LoopPolicy["evidence"]> = {}): LoopPolicy {
  return {
    ...DEFAULT_POLICY,
    evidence: { ...DEFAULT_POLICY.evidence, ...overrides },
  };
}

const command = {
  name: "verify",
  enabled: true,
  executable: "node",
  args: ["-e", "process.exit(0)"],
  phase: "after" as const,
  required: true,
  timeout_ms: 5000,
  max_output_chars: 2000,
  success_exit_codes: [0],
};

function commandObservation(
  status: CommandObservation["status"],
  overrides: Partial<CommandObservation["data"]> = {},
): CommandObservation {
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
      argv: ["node", "-e", "process.exit(0)"],
      cwd: ".",
      configHash: "abc",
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
      ...overrides,
    },
  };
}

describe("v3.8 — ConfiguredCapability", () => {
  it("is a pure function of policy (stable across calls)", () => {
    const p = policy({ providers: ["git"], commands: [command] });
    assert.deepEqual(deriveConfiguredCapability(p), deriveConfiguredCapability(p));
  });

  it("reports observation and contract-verification availability", () => {
    const configured = deriveConfiguredCapability(policy({ providers: ["git"], commands: [command] }));
    assert.equal(configured.observationConfigured, true);
    assert.equal(configured.verificationConfigured, true);
    assert.equal(configured.providers[0].providerId, "git");
    assert.equal(configured.commands[0].commandId, "verify");
    assert.equal(configured.commands[0].configHash, commandConfigHash(command));
  });

  it("reports a loop with no providers or commands", () => {
    const configured = deriveConfiguredCapability(policy({ providers: [], commands: [] }));
    assert.equal(configured.observationConfigured, false);
    assert.equal(configured.verificationConfigured, false);
  });

  it("ignores disabled commands for verification availability", () => {
    const configured = deriveConfiguredCapability(
      policy({ providers: ["git"], commands: [{ ...command, enabled: false }] }),
    );
    assert.equal(configured.verificationConfigured, false);
  });

  it("v4.1.1: hashes a policy entry that omits optional keys like the provider config", () => {
    // The policy file is JSON: an entry may omit `cwd`, `timeout_ms`,
    // `max_output_chars` or `success_exit_codes`. Previously the capability
    // hash read the RAW entry while the provider hashed its normalized
    // config, so the two disagreed — and an omitted `success_exit_codes`
    // threw outright. The hash is now normalization-first.
    const { success_exit_codes: _codes, ...omitted } = command;
    const raw = omitted as unknown as typeof command;
    assert.equal(
      commandConfigHash(raw),
      commandConfigHash(command),
      "an omitted `success_exit_codes` hashes as its normalized default [0]",
    );
    const { timeout_ms: _timeout, max_output_chars: _cap, ...sparse } = command;
    assert.equal(
      commandConfigHash(sparse as unknown as typeof command),
      commandConfigHash({ ...command, timeout_ms: 120_000, max_output_chars: 20_000 }),
      "omitted numeric keys hash as their normalized defaults",
    );
    const configured = deriveConfiguredCapability(
      policy({ providers: ["git"], commands: [raw] }),
    );
    assert.equal(configured.commands[0].configHash, commandConfigHash(command));
  });

  it("v4.1.1: matches an enabled command by its normalized (trimmed) name", () => {
    setPolicyForTest(policy({
      providers: ["git"],
      commands: [{ ...command, name: "  verify  " }],
    }));
    try {
      assert.equal(
        deriveConfiguredCapability(getPolicy()).commands[0].commandId,
        "verify",
        "the published capability carries the normalized command id",
      );
    } finally {
      resetPolicy();
    }
  });

  it("hashes equivalent configs equally and changed configs differently", () => {
    assert.equal(
      commandConfigHash({ ...command, success_exit_codes: [1, 0] }),
      commandConfigHash({ ...command, success_exit_codes: [0, 1] }),
      "exit-code order must not matter",
    );
    assert.notEqual(
      commandConfigHash(command),
      commandConfigHash({ ...command, args: ["-e", "process.exit(1)"] }),
      "args order/content is meaningful",
    );
    assert.notEqual(
      commandConfigHash(command),
      commandConfigHash({ ...command, required: false }),
    );
  });
});

describe("v3.8 — ObservedCapability and warnings", () => {
  it("derives the latest status per provider and command", () => {
    const configured = deriveConfiguredCapability(policy({ providers: ["git"], commands: [command] }));
    const observations: MachineObservation[] = [
      {
        schemaVersion: 3, providerId: "git", kind: "git", phase: "after",
        startedAt: 0, finishedAt: 0, status: "observed", files: [],
        data: {
          dirty: [],
          fingerprints: {},
          coverage: "tracked_and_non_ignored_untracked",
        },
      },
      commandObservation("passed"),
    ];
    const observed = deriveObservedCapability(observations, configured);
    assert.equal(observed.providers[0].status, "observed");
    assert.equal(observed.commands[0].status, "passed");
    assert.equal(observed.commands[0].configHash, "abc");
  });

  it("v4.1.4: an entry with no observation is unknown (null), never unavailable", () => {
    const configuredPolicy = policy({ providers: ["git"], commands: [command] });
    const configured = deriveConfiguredCapability(configuredPolicy);
    const observed = deriveObservedCapability([], configured);
    assert.equal(observed.providers[0].status, null);
    assert.equal(observed.commands[0].status, null);
    // The declared config hash is still reported so a mismatch is visible.
    assert.equal(observed.commands[0].configHash, commandConfigHash(command));
    assert.ok(
      !capabilityWarnings(configured, configuredPolicy, observed).some((warning) =>
        warning.includes("Evidence provider(s) unavailable")),
      "an unobserved provider is never claimed unavailable");
  });

  it("warns when nothing can be observed or verified", () => {
    const bare = policy({ providers: [], commands: [] });
    const configured = deriveConfiguredCapability(bare);
    const warnings = capabilityWarnings(configured, bare);
    assert.equal(warnings.length, 3);
    assert.ok(warnings.some((warning) => warning.includes("No evidence provider")));
    assert.ok(warnings.some((warning) => warning.includes("No enabled verification command")));
    assert.ok(warnings.some((warning) =>
      warning.includes("no workspace delta is observed this loop")),
      "the missing Git provider is stated as a workspace-coverage fact");
    assert.ok(!warnings.some((warning) => /insufficient/i.test(warning)),
      "v4.1.4: no warning names a removed evidence label");
  });

  it("v3.8.2: warns when a configured command's true entrypoint is unobservable", () => {
    // `npm test` resolves its entrypoint set to ["package.json"], so the test
    // files the script actually runs are never in it. The warning states that
    // fact at start, where the config can still be changed. It adds no check
    // and changes no verdict — test-file changes stay warn-only.
    const viaPackageManager = policy({
      providers: ["git"],
      commands: [{ ...command, executable: "npm", args: ["test"] }],
    });
    const warnings = capabilityWarnings(
      deriveConfiguredCapability(viaPackageManager), viaPackageManager);
    assert.equal(warnings.length, 1, "no other capability warning applies here");
    assert.ok(warnings[0].includes("runs through a package manager"));
    assert.ok(warnings[0].includes('"verify"'), "the warning names the command");
    // v4.1.4: the test-file check is gone; the warning states the entrypoint
    // fact, never a warning or check that no longer exists.
    assert.ok(warnings[0].includes("only package.json is its entrypoint"));
    assert.ok(!/recorded as a warning/.test(warnings[0]));

    const pinned = policy({
      providers: ["git"],
      commands: [{ ...command, args: ["--test", "dist/x.test.js"] }],
    });
    assert.deepEqual(
      capabilityWarnings(deriveConfiguredCapability(pinned), pinned), [],
      "an explicit entrypoint command has no such hole");

    const disabled = policy({
      providers: ["git"],
      commands: [{ ...command, executable: "npm", args: ["test"], enabled: false }],
    });
    const disabledWarnings =
      capabilityWarnings(deriveConfiguredCapability(disabled), disabled);
    assert.ok(
      !disabledWarnings.some((warning) => warning.includes("package manager")),
      "a disabled command cannot run — it states no hole");
    assert.deepEqual(disabledWarnings, [
      "No enabled verification command is configured — machine command " +
      "evidence is unavailable this loop.",
    ], "the absent-capability warning is the one that speaks here");
  });

  it("warns when a configured provider produced no observation", () => {
    const configuredPolicy = policy({ providers: ["git"], commands: [command] });
    const configured = deriveConfiguredCapability(configuredPolicy);
    const observed = deriveObservedCapability([
      {
        schemaVersion: 1, providerId: "git", kind: "custom", phase: "after",
        startedAt: 0, finishedAt: 0, status: "unavailable", files: [],
        data: { detail: "git is not a repository" },
      },
    ], configured);
    const warnings = capabilityWarnings(configured, configuredPolicy, observed);
    assert.ok(warnings.some((warning) => warning.includes("Evidence provider(s) unavailable: git")));
  });
});

describe("v3.8 — EvidenceCapability (the prepared round's single fact)", () => {
  it("unions the hashed half with the rendered half", () => {
    const capability = deriveEvidenceCapability(
      policy({ providers: ["git", "ghost"], commands: [command] }),
    );
    assert.equal(capability.schemaVersion, 1);
    assert.deepEqual(
      capability.providers.map((provider) => [provider.providerId, provider.available]),
      [["git", true], ["ghost", false]],
      "`available` is provider-registry state — reported, never hashed",
    );
    assert.deepEqual(capability.providers.map((provider) => provider.status), [null, null],
      "nothing observed yet: unknown, not unavailable");
    assert.equal(capability.commands[0].commandId, "verify");
    assert.equal(capability.commands[0].ready, true);
    assert.equal(capability.verificationConfigured, true);
  });

  it("reports the live provider status from the baseline observations", () => {
    const git: MachineObservation = {
      schemaVersion: 3, providerId: "git", kind: "git", phase: "before",
      startedAt: 0, finishedAt: 0, status: "observed", files: ["src/a.ts"],
      data: {
        dirty: ["src/a.ts"],
        fingerprints: { "src/a.ts": "m:1" },
        coverage: "tracked_and_non_ignored_untracked",
      },
    };
    const withBaseline = deriveEvidenceCapability(policy({ providers: ["git"] }), [git]);
    assert.equal(withBaseline.providers[0].status, "observed");
    assert.equal(deriveEvidenceCapability(policy({ providers: ["git"] })).providers[0].status,
      null,
      "no baseline yet → not observed this round (unknown)");
  });

  it("carries the capability warnings so start/resume/status share one voice", () => {
    const empty = policy({ providers: [], commands: [] });
    const configured = deriveConfiguredCapability(empty);
    const bare = deriveEvidenceCapability(empty);
    assert.equal(bare.warnings.length, 3);
    assert.deepEqual(bare.warnings, capabilityWarnings(
      configured,
      empty,
      deriveObservedCapability([], configured),
    ));
  });

  it("marks an unregistered configured provider unavailable in its own observation", () => {
    registerEvidenceProvider("cap-test", () => ({
      name: "cap-test", kind: "custom",
      capture: () => commandObservation("passed"),
    }));
    try {
      const capability = deriveEvidenceCapability(policy({ providers: ["cap-test", "ghost"] }));
      assert.deepEqual(
        capability.providers.map((provider) => provider.available),
        [true, false],
      );
    } finally {
      unregisterEvidenceProvider("cap-test");
    }
  });
});

describe("v4.1.4 — the start banner reports only an observed unavailability", () => {
  async function startWarnings(status: "observed" | "unavailable"): Promise<string[]> {
    registerEvidenceProvider("banner-probe", () => ({
      name: "banner-probe",
      kind: "custom",
      capture: (context) => ({
        schemaVersion: 1,
        providerId: "banner-probe",
        kind: "custom",
        phase: context?.phase ?? "before",
        startedAt: 0,
        finishedAt: 0,
        status,
        files: [],
        data: {},
      }),
    }));
    setPolicyForTest(policy({ providers: ["banner-probe"], commands: [command] }));
    const mgr = new SessionManager(new MemoryLoopStore());
    try {
      const started = await TOOL_HANDLERS.loopforge_start(mgr, {
        task: "Banner",
        loopId: `banner-${status}`,
      });
      assert.equal(started.error, undefined);
      return (started.warnings as string[] | undefined) ?? [];
    } finally {
      mgr.close();
      unregisterEvidenceProvider("banner-probe");
      resetPolicy();
    }
  }

  it("does not claim a provider unavailable when its start capture observed", async () => {
    const warnings = await startWarnings("observed");
    assert.ok(!warnings.some((warning) =>
      warning.includes("Evidence provider(s) unavailable")),
    JSON.stringify(warnings));
  });

  it("names a provider whose start capture was unavailable", async () => {
    const warnings = await startWarnings("unavailable");
    assert.ok(warnings.some((warning) =>
      warning.includes("Evidence provider(s) unavailable: banner-probe")),
    JSON.stringify(warnings));
  });
});
