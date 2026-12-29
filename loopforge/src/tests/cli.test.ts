import { newSources } from "../round-sources.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { FileLoopStore } from "../loop-store.js";
import { HISTORY_FIELDS } from "../history-query.js";
import { PROMPT_ARTIFACT_SCHEMA_VERSION } from "../protocol.js";
import { POLICY_SCHEMA_VERSION } from "../policy.js";
import { ROUND_TRANSACTION_SCHEMA_VERSION } from "../round-transaction.js";
import {
  committedFeedbackRound, failingRequiredCommand, fixtureEvidencePosture,
  testCommandProvider, writeCommandEvidencePolicy,
} from "./_helpers.js";

const cli = resolve("dist/cli.js");

// Single version source: package.json. The CLI must agree with it.
const pkgVersion = JSON.parse(readFileSync(resolve("package.json"), "utf8")).version as string;
const lockVersion = JSON.parse(readFileSync(resolve("package-lock.json"), "utf8")) as {
  version?: string;
  packages?: Record<string, { version?: string }>;
};

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "loopforge-cli-"));
}

function run(args: string[], cwd = process.cwd()) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

describe("loopforge CLI", () => {
  it("exposes one versioned command surface", () => {
    const help = run(["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, new RegExp(`LoopForge ${pkgVersion.replace(/\./g, "\\.")}`));
    assert.match(help.stdout, /loopforge mcp/);
    assert.match(help.stdout, /loopforge inspect/);
    assert.match(help.stdout, /loopforge explain/);
    assert.equal(run(["--version"]).stdout.trim(), pkgVersion);
  });

  it("keeps package.json and package-lock.json versions in sync", () => {
    assert.equal(lockVersion.version, pkgVersion);
    assert.equal(lockVersion.packages?.[""]?.version, pkgVersion);
  });

  it("runs the CLI through linked installations", () => {
    const root = temporaryDirectory();
    const link = join(root, "linked dist");
    try {
      symlinkSync(resolve("dist"), link, "junction");
      const result = spawnSync(process.execPath, [join(link, "cli.js"), "--version"], {
        encoding: "utf8", windowsHide: true,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), pkgVersion);
    } finally {
      if (existsSync(link)) unlinkSync(link);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("advertises only the supported explain filters in help and the package manual", () => {
    const flags = Object.keys(HISTORY_FIELDS).map(key => "--" + key.replace(/[A-Z]/g, c => "-" + c.toLowerCase()));
    const expected = new Set(["--json", "--round", ...flags]);
    for (const text of [run(["--help"]).stdout, readFileSync("README.md", "utf8")]) {
      const usage = text.match(/loopforge explain LOOP_ID[^\n]*\n[^\n]*/)?.[0] ?? "";
      assert.deepEqual(new Set(usage.match(/--[a-z-]+/g)), expected, usage);
    }
  });

  it("returns machine-readable doctor results", () => {
    const result = run(["doctor", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout) as { ok: boolean; checks: unknown[] };
    assert.equal(report.ok, true);
    assert.ok(report.checks.length >= 2);
  });

  it("executes only the explicitly requested command twice and exposes output and workspace drift", () => {
    const root = temporaryDirectory();
    try {
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true }).status, 0);
      const marker = join(root, "runs");
      const command = {
        ...testCommandProvider(), max_output_chars: 1,
        args: ["-e", [
          'const fs = require("node:fs")',
          'fs.appendFileSync("runs",process.env.LOOPFORGE_VERIFICATION_KEY + "\\n")',
          'console.log("fixed prefix",fs.statSync("runs").size)',
        ].join(";")],
      };
      writeCommandEvidencePolicy(root, { commands: [command, { ...command, name: "disabled", enabled: false }] });
      assert.equal(run(["doctor", "--json"], root).status, 0);
      for (const name of ["disabled", "other"]) {
        assert.equal(run(["doctor", "--repeat-command", name, "--json"], root).status, 1);
      }
      for (const extra of [["other"], ["--repeat-command", "other"], ["--typo"]]) {
        assert.equal(run(["doctor", "--repeat-command", "verify", ...extra], root).status, 1);
      }
      assert.equal(existsSync(marker), false);
      const probe = run(["doctor", "--repeat-command", "verify", "--json"], root);
      assert.equal(probe.status, 1, probe.stderr);
      const executions = readFileSync(marker, "utf8").trim().split("\n");
      assert.equal(executions.length, 2);
      assert.match(executions[0], /^[0-9a-f]{64}$/);
      assert.equal(executions[0], executions[1]);
      const result = JSON.parse(probe.stdout).checks.at(-1).observations;
      assert.equal(result.sameExit, true);
      assert.equal(result.sameOutput, false);
      assert.deepEqual(result.workspaceChanged, [true, true]);
      writeCommandEvidencePolicy(root);
      const stable = run(["doctor", "--repeat-command", "verify", "--json"], root);
      assert.equal(stable.status, 0, stable.stdout);
      assert.deepEqual(JSON.parse(stable.stdout).checks.at(-1).observations.workspaceChanged, [false, false]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps identical failures, unknown Git coverage and interrupted probes distinct", () => {
    const root = temporaryDirectory();
    try {
      const check = (command: ReturnType<typeof testCommandProvider>) => {
        writeCommandEvidencePolicy(root, { commands: [command] });
        const probe = run(["doctor", "--repeat-command", command.name, "--json"], root);
        assert.equal(probe.status, 1, probe.stderr);
        return JSON.parse(probe.stdout).checks.at(-1).observations;
      };
      const unknown = check(testCommandProvider());
      assert.equal(unknown.sameExit, true);
      assert.deepEqual(unknown.workspaceChanged, [null, null]);
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true }).status, 0);
      const failed = check(failingRequiredCommand());
      assert.equal(failed.sameExit, true);
      assert.equal(failed.sameOutput, true);
      assert.deepEqual(failed.runs.map((run: { exitCode: number }) => run.exitCode), [1, 1]);
      const interrupted = check({ ...testCommandProvider(), timeout_ms: 200,
        args: ["-e", "setTimeout(() => {}, 5000)"] });
      assert.equal(interrupted.runs.length, 1);
      assert.equal(interrupted.runs[0].status, "timeout");
      assert.equal(interrupted.sameExit, null);
      assert.equal(interrupted.sameOutput, null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("holds the runtime workspace lock across both runs and releases it without writing history", () => {
    const root = temporaryDirectory();
    try {
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true }).status, 0);
      const command = { ...testCommandProvider(), args: ["-e", [
        'const fs = require("node:fs")',
        'const owner = JSON.parse(fs.readFileSync(".loopforge/workspace.lock/owner.json","utf8"))',
        'if (owner.pid !== process.ppid || !owner.token) process.exit(1)',
        'console.log(owner.token)',
      ].join(";")] };
      writeCommandEvidencePolicy(root, { commands: [command] });
      const probe = run(["doctor", "--repeat-command", command.name, "--json"], root);
      assert.equal(probe.status, 0, probe.stdout + probe.stderr);
      const observations = JSON.parse(probe.stdout).checks.at(-1).observations;
      assert.equal(observations.runs.length, 2);
      assert.equal(observations.sameOutput, true);
      assert.deepEqual(observations.workspaceChanged, [false, false]);
      assert.equal(existsSync(join(root, ".loopforge", "workspace.lock")), false);
      assert.equal(existsSync(join(root, ".loopforge", "loops")), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("applies combined explain filters in either argument order and rejects misspellings", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(join(root, ".loopforge"));
      store.appendEntry(committedFeedbackRound(1, { loopId: "filtered",
        memoryPatch: { upsert: [{ id: "api", text: "Use v2" }] } }));
      const result = run(["explain", "--memory-id", "api", "filtered", "--round", "1",
        "--transaction-id", "tx-filtered-1-1", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).rounds.length, 1);
      assert.equal(run(["explain", "filtered", "--memory-ids", "api"], root).status, 1);
      assert.equal(run(["explain", "filtered", "--memory-id"], root).status, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("inspects typed round state and hides prompts unless requested", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(join(root, ".loopforge"));
      store.appendEntry(committedFeedbackRound(1, { loopId: "inspect-me" }));
      const result = run(["inspect", "inspect-me", "--round", "1", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      const document = JSON.parse(result.stdout) as {
        round: number;
        promptArtifact?: { renderedPrompt?: string };
      };
      assert.equal(document.round, 1);
      assert.equal(document.promptArtifact?.renderedPrompt, undefined,
        "prompt text stays hidden unless --prompt is requested");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("inspect accepts options BEFORE the LOOP_ID (v3.3.1)", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(join(root, ".loopforge"));
      store.appendEntry(committedFeedbackRound(1, { loopId: "inspect-me" }));
      // Regression: `inspect --round 1 inspect-me` took the option VALUE "1"
      // as the LOOP_ID (first non-dash argument) and reported
      // "round not found: 1#1" — the real loop was never read.
      const result = run(["inspect", "--round", "1", "inspect-me", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      const document = JSON.parse(result.stdout) as { round: number };
      assert.equal(document.round, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("inspect distinguishes a numeric loop ID from an identical round and refuses ambiguous reads", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(join(root, ".loopforge"));
      store.appendEntry(committedFeedbackRound(1, { loopId: "1" }));
      const result = run(["inspect", "--round", "1", "1", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).round, 1);
      for (const args of [["--roun", "2"], ["--round", "1", "--round", "2"], ["wrong-loop"]]) {
        assert.equal(run(["inspect", "1", ...args], root).status, 1);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("inspect hides prompt TEXT even when the round carries a prompt artifact", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(join(root, ".loopforge"));
      // A committed round whose transaction carries a full prompt artifact —
      // the shape that previously leaked renderedPrompt through the
      // whitelisted promptArtifact key (the old \bprompt\b filter never
      // matched underscore/camelCase keys at all).
      store.appendEntry({
        task_id: "loop:inspect-me:r1:feedback",
        task_type: "feedback",
        loop_id: "inspect-me",
        loop_lineage: {
          round: 1,
          round_transaction: {
            schema_version: ROUND_TRANSACTION_SCHEMA_VERSION,
            round_id: "loop:inspect-me:round:1",
            snapshot: {
              schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
              sources: newSources("inspect-me", "loop:inspect-me:branch:root", 1),
              kind: "evaluation",
              branchId: "loop:inspect-me:branch:root",
              transactionId: "tx-inspect-me-1-1",
              roundId: "loop:inspect-me:round:1",
              loopId: "inspect-me",
              round: 1,
              attempt: 1,
              phase: "committed",
              beforeEvidence: [],
              dreams: [],
              operatorAssistanceRequestIds: [],
              operatorAcceptance: {
                task: "Inspect task",
                success_criteria: [],
                hard_constraints: [],
              },
              compiled: {
                task: "Inspect task",
                goalId: "inspect-me:inspect-task",
                planConstraints: [],
              },
              evaluation: { decision: "continue", memory_patch: {}, next_context: "same_invocation" },
              submittedFields: [
                "decision", "output_summary",
              ],
              promptArtifact: {
                schemaVersion: PROMPT_ARTIFACT_SCHEMA_VERSION,
                roundId: "loop:inspect-me:round:1",
                round: 1,
                attempt: 1,
                invocationStartRound: 1,
                level: "l2",
                contextMode: "fresh_invocation",
                contextReason: "first_round",
                renderedPrompt: "TOP-SECRET-PROMPT-TEXT",
                promptHash: "abc123",
                stateHash: "def456",
                sections: ["objective"],
                droppedSections: [],
                protectedOverflow: false,
                budget: 18000,
                renderedChars: 21,
                coverage: { active: [], rendered: [], onDemand: [], omitted: [], complete: true },
              },
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            result: {
              action: "continue",
              agentDecision: "continue",
              evidencePosture: fixtureEvidencePosture(1),
            },
          },
        },
      });
      const result = run(["inspect", "inspect-me", "--round", "1", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stdout.includes("TOP-SECRET-PROMPT-TEXT"),
        "prompt text must not leak without --prompt");
      const document = JSON.parse(result.stdout) as {
        promptArtifact?: { level?: string; promptHash?: string; renderedPrompt?: string };
      };
      assert.equal(document.promptArtifact?.level, "l2", "artifact metadata is preserved");
      assert.equal(document.promptArtifact?.promptHash, "abc123", "hash metadata is preserved");
      assert.equal(document.promptArtifact?.renderedPrompt, undefined,
        "rendered text is stripped from the artifact");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("explains a loop from committed facts without creating history", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(join(root, ".loopforge"));
      store.appendEntry({
        task_id: "loop:explain-me:r1:feedback",
        task_type: "feedback",
        loop_id: "explain-me",
        loop_lineage: {
          round: 1,
          round_transaction: {
            schema_version: ROUND_TRANSACTION_SCHEMA_VERSION,
            round_id: "loop:explain-me:round:1",
            snapshot: {
              schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
              sources: newSources("explain-me", "loop:explain-me:branch:root", 1),
              kind: "evaluation",
              branchId: "loop:explain-me:branch:root",
              transactionId: "tx-explain-me-1-1",
              roundId: "loop:explain-me:round:1",
              loopId: "explain-me",
              round: 1,
              attempt: 1,
              phase: "committed",
              beforeEvidence: [],
              afterEvidence: [],
              dreams: [],
              operatorAssistanceRequestIds: [],
              operatorAcceptance: {
                task: "Explain task",
                success_criteria: [],
                hard_constraints: [],
              },
              compiled: {
                task: "Explain task",
                goalId: "explain-me:explain-task",
                planConstraints: [],
              },
              evaluation: {
                decision: "continue",
                output_summary: "Scaffolded the module.",
                next_context: "same_invocation",
                memory_patch: { upsert: [], remove: [] },
              },
              submittedFields: [
                "decision", "output_summary",
              ],
              createdAt: 0,
              updatedAt: 0,
            },
            result: {
              action: "continue",
              agentDecision: "continue",
              evidencePosture: fixtureEvidencePosture(1),
            },
          },
        },
      });
      const before = store.listEntries("explain-me").length;
      const result = run(["explain", "explain-me", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      const explained = JSON.parse(result.stdout) as { loopId: string; rounds: unknown[] };
      assert.equal(explained.loopId, "explain-me");
      assert.equal(explained.rounds.length, 1);
      // Read-only: explaining never appends a round.
      assert.equal(store.listEntries("explain-me").length, before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports static-only doctor checks including provider registration", () => {
    const root = temporaryDirectory();
    try {
      const result = run(["doctor", "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout) as {
        checks: Array<{ name: string; ok: boolean }>;
      };
      assert.ok(report.checks.some((check) => check.name === "provider:git"),
        "registered providers are reported");
      assert.ok(report.checks.every((check) => check.name !== "command:missing"),
        "no verification command is executed or invented by doctor");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("v3.8.3: doctor states the evidence posture the runtime will use", () => {
    const root = temporaryDirectory();
    try {
      // No policy file: the defaults have no commands, so the report has to
      // say what that means. Same wording the round prompts use, from the one
      // capability derivation.
      const report = JSON.parse(run(["doctor", "--json"], root).stdout) as {
        checks: Array<{ name: string; ok: boolean; required: boolean; detail: string }>;
      };
      const evidence = report.checks.find((check) => check.name === "evidence");
      assert.ok(evidence, "the evidence posture is reported");
      assert.equal(evidence!.ok, false);
      assert.equal(evidence!.required, false, "a verification-less loop is legitimate");
      assert.match(evidence!.detail, /machine command evidence is unavailable/);

      // With an after-capable command configured it flips to ready.
      writeFileSync(join(root, "loop_policy.json"), JSON.stringify({
        version: POLICY_SCHEMA_VERSION,
        evidence: {
          commands: [{
            name: "verify", enabled: true, executable: "node", args: ["-e", "0"],
            phase: "after", required: false, timeout_ms: 5000,
            max_output_chars: 2000, success_exit_codes: [0],
          }],
        },
      }));
      const withCommand = JSON.parse(run(["doctor", "--json"], root).stdout) as {
        checks: Array<{ name: string; ok: boolean; detail: string }>;
      };
      const ready = withCommand.checks.find((check) => check.name === "evidence");
      assert.equal(ready!.ok, true);
      assert.match(ready!.detail, /can provide machine evidence/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("v3.8.3: doctor's failures carry the next step, not only the defect", () => {
    const root = temporaryDirectory();
    try {
      writeFileSync(join(root, "loop_policy.json"), "{ not json\n");
      const report = JSON.parse(run(["doctor", "--json"], root).stdout) as {
        checks: Array<{ name: string; ok: boolean; detail: string }>;
      };
      const policyCheck = report.checks.find((check) => check.name === "policy");
      assert.equal(policyCheck!.ok, false);
      assert.match(policyCheck!.detail, /fix it or delete it/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("v3.8.1: doctor REPORTS a policy defect instead of dying on it", () => {
    // Loading the policy used to run first and throw, so `doctor --json` died
    // on exactly the defect it exists to diagnose — the one situation where a
    // report is needed produced a bare stderr line and no JSON at all.
    const root = temporaryDirectory();
    try {
      writeFileSync(join(root, "loop_policy.json"), JSON.stringify({
        version: POLICY_SCHEMA_VERSION,
        engin: { }, // typo for "engine"
      }));
      const result = run(["doctor", "--json"], root);
      assert.equal(result.status, 1, "a failed required check must exit non-zero");
      const report = JSON.parse(result.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; ok: boolean; detail: string }>;
      };
      assert.equal(report.ok, false);
      const policyCheck = report.checks.find((check) => check.name === "policy");
      assert.ok(policyCheck, "the policy load is reported as a check");
      assert.equal(policyCheck!.ok, false);
      assert.match(policyCheck!.detail, /unknown policy key "engin"/);
      assert.ok(report.checks.some((check) => check.name === "node"),
        "the remaining checks still ran against the defaults");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("installs the Forge skill directory with its references for a generic client", () => {
    const root = temporaryDirectory();
    try {
      const target = join(root, "skills");
      const workspace = join(root, "workspace");
      mkdirSync(target);
      mkdirSync(workspace);
      const result = run([
        "init", "--client", "generic", "--target", target, "--workspace", workspace,
      ]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Installed:/);
      assert.match(result.stdout, /"loopforge"/);
      const skillDir = join(target, "forge");
      assert.ok(existsSync(join(skillDir, "SKILL.md")));
      assert.ok(existsSync(join(skillDir, "references", "evidence-and-acceptance.md")));
      assert.ok(existsSync(join(skillDir, "references", "recovery-and-views.md")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves an existing Forge skill untouched unless --force is used", () => {
    const root = temporaryDirectory();
    try {
      const target = join(root, "skills");
      const workspace = join(root, "workspace");
      mkdirSync(target);
      mkdirSync(workspace);
      run(["init", "--client", "generic", "--target", target, "--workspace", workspace]);
      const marker = join(target, "forge", "references", "local-notes.md");
      writeFileSync(marker, "user notes\n");
      const second = run([
        "init", "--client", "generic", "--target", target, "--workspace", workspace,
      ]);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /Already present:/);
      assert.match(second.stdout, /--force/);
      assert.ok(existsSync(marker), "default init must not overwrite user files");

      const forced = run([
        "init", "--client", "generic", "--target", target,
        "--workspace", workspace, "--force",
      ]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.match(forced.stdout, /Installed:/);
      assert.equal(existsSync(marker), false, "--force syncs the package-owned tree");
      assert.ok(existsSync(join(target, "forge", "references", "evidence-and-acceptance.md")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("v4.0.4: reports a stale installed skill and refreshes it only with --force", () => {
    const root = temporaryDirectory();
    try {
      const target = join(root, "skills");
      const workspace = join(root, "workspace");
      mkdirSync(target);
      mkdirSync(workspace);
      run(["init", "--client", "generic", "--target", target, "--workspace", workspace]);
      const installedSkill = join(target, "forge", "SKILL.md");
      writeFileSync(installedSkill, "outdated 4.0.3 rules\n");

      const stale = run([
        "init", "--client", "generic", "--target", target, "--workspace", workspace,
      ]);
      assert.equal(stale.status, 0, stale.stderr);
      assert.match(stale.stdout, /Stale:/);
      assert.match(stale.stdout, /--force/);
      assert.equal(readFileSync(installedSkill, "utf8"), "outdated 4.0.3 rules\n",
        "default init never overwrites a stale installed skill");

      const forced = run([
        "init", "--client", "generic", "--target", target,
        "--workspace", workspace, "--force",
      ]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.match(forced.stdout, /Installed:/);
      assert.notEqual(readFileSync(installedSkill, "utf8"), "outdated 4.0.3 rules\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("v4.0.4: doctor warns about a stale workspace Forge skill without repairing it", () => {
    const root = temporaryDirectory();
    try {
      const skillDir = join(root, ".loopforge", "skills", "forge");
      mkdirSync(skillDir, { recursive: true });
      const installedSkill = join(skillDir, "SKILL.md");
      writeFileSync(installedSkill, "outdated rules\n");
      const result = run(["doctor", "--json"], root);
      const report = JSON.parse(result.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; ok: boolean; required: boolean; detail: string }>;
      };
      const skill = report.checks.find((check) => check.name === "skill");
      assert.ok(skill, "doctor must report the workspace-scoped skill");
      assert.equal(skill!.ok, false);
      assert.equal(skill!.required, false, "a stale skill is a warning, not a broken workspace");
      assert.match(skill!.detail, /init --client generic --force/);
      assert.equal(readFileSync(installedSkill, "utf8"), "outdated rules\n",
        "doctor is read-only");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes the default loop_policy.json into the workspace", () => {
    const root = temporaryDirectory();
    const skillsRoot = temporaryDirectory();
    try {
      // v3.8.3: --workspace is the runtime boundary, so this is where the
      // policy the runtime will actually read has to land.
      const result = run([
        "init", "--client", "generic", "--target", skillsRoot, "--workspace", root,
      ]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Created:/);
      const policyPath = join(root, "loop_policy.json");
      assert.ok(existsSync(policyPath), "loop_policy.json should exist");
      const raw = JSON.parse(readFileSync(policyPath, "utf8"));
      // v3.8.1: the written file must declare the CURRENT schema version —
      // the version is load-bearing now, so a stale literal here would make
      // `init` produce a policy the runtime rejects.
      assert.equal(raw.version, POLICY_SCHEMA_VERSION);
      assert.ok(!("max_rounds" in raw.engine));
      assert.equal(raw.evidence.providers[0], "git");
      // The output names all three locations, so "where did it go?" is
      // answered without reading the source.
      assert.match(result.stdout, /(Installed|Already present):.*forge/);
      assert.match(result.stdout, /Workspace: /);
      assert.ok(result.stdout.includes(cli));
      assert.ok(result.stdout.includes("mcp --workspace"));
      assert.doesNotMatch(result.stdout, /npx loopforge/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(skillsRoot, { recursive: true, force: true });
    }
  });

  it("installs generic skills and registers this build in the selected workspace", () => {
    const cwd = temporaryDirectory();
    const project = join(cwd, "work area's project");
    mkdirSync(project);
    try {
      const result = run(["init", "--client", "generic", "--workspace", project], cwd);
      assert.equal(result.status, 0, result.stderr);
      const json = result.stdout.slice(result.stdout.indexOf("{"), result.stdout.lastIndexOf("}") + 1);
      assert.deepEqual(JSON.parse(json).mcpServers.loopforge, {
        command: process.execPath, args: [cli, "mcp", "--workspace", project],
      });
      assert.equal(existsSync(join(cwd, ".loopforge")), false);
      const installed = join(project, ".loopforge", "skills", "forge", "SKILL.md");
      assert.deepEqual(readFileSync(installed), readFileSync(resolve("skills/forge/SKILL.md")));
      writeFileSync(installed, "local change");
      assert.match(run(["doctor", "--json"], project).stdout, /init --client generic --force/);
      for (const client of ["claude", "codex"]) {
        const direct = run(["init", "--client", client, "--workspace", project, "--target", join(cwd, client)], cwd);
        assert.equal(direct.status, 0, direct.stderr);
        assert.ok(direct.stdout.includes(client + " mcp add loopforge -- node "));
        assert.ok(direct.stdout.includes(process.platform === "win32" ? "area''s project" : "area'\\''s project"));
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses a forced skill refresh that would replace the project", () => {
    const root = temporaryDirectory();
    const project = join(root, "forge");
    mkdirSync(project);
    const marker = join(project, "keep.txt");
    writeFileSync(marker, "local work");
    try {
      const result = run(["init", "--client", "generic", "--workspace", project, "--target", root, "--force"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Skill destination/);
      assert.equal(readFileSync(marker, "utf8"), "local work");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps --target about the skill and --workspace about the runtime", () => {
    const skillsRoot = temporaryDirectory();
    const workspaceRoot = temporaryDirectory();
    try {
      const result = run([
        "init", "--client", "generic",
        "--target", skillsRoot, "--workspace", workspaceRoot,
      ]);
      assert.equal(result.status, 0, result.stderr);
      // The skill goes where --target says...
      assert.ok(existsSync(join(skillsRoot, "forge", "SKILL.md")));
      assert.ok(existsSync(join(skillsRoot, "forge", "references", "recovery-and-views.md")));
      // ...and the policy goes where --workspace says, NOT under --target.
      assert.ok(existsSync(join(workspaceRoot, "loop_policy.json")));
      assert.equal(existsSync(join(skillsRoot, "loop_policy.json")), false);
    } finally {
      rmSync(skillsRoot, { recursive: true, force: true });
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("init preserves the operator policy and required commands even during a forced skill refresh", () => {
    const root = temporaryDirectory();
    try {
      writeCommandEvidencePolicy(root, { commands: [failingRequiredCommand()] });
      const path = join(root, "loop_policy.json");
      const before = readFileSync(path);
      for (const flags of [[], ["--force"], ["-f"]]) {
        const result = run(["init", "--client", "generic", ...flags], root);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Already present:.*loop_policy\.json/);
        assert.deepEqual(readFileSync(path), before);
      }
      const report = run(["doctor"], root);
      assert.match(report.stdout, /command:fail-verify: phase=after required=true/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unknown option instead of ignoring it", () => {
    // A typo used to behave exactly like the flag was never passed.
    const unknown = run(["mcp", "--targt", "x"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown option: --targt/);

    const missingValue = run(["init", "--client", "generic", "--workspace"]);
    assert.equal(missingValue.status, 1);
    assert.match(missingValue.stderr, /--workspace requires a value/);
  });

  it("starts the MCP server against the workspace it is given", () => {
    // The server reads its policy and resolves its store root at construction,
    // so --workspace must take effect before that. Proven with a policy that
    // is broken only inside the target directory: the diagnostic names it, so
    // the server demonstrably read THAT file and not the cwd's.
    const root = temporaryDirectory();
    const elsewhere = temporaryDirectory();
    try {
      writeFileSync(join(root, "loop_policy.json"), "{ not json\n");
      const result = run(["mcp", "--workspace", root], elsewhere);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /policy_invalid:/);
      // The path in the message is the workspace's, not the cwd's.
      assert.ok(
        result.stderr.includes(join(root, "loop_policy.json")),
        `diagnostic must name the workspace policy, got: ${result.stderr}`,
      );

      // A directory that is not there is refused rather than ignored.
      const missing = join(root, "does-not-exist");
      const bad = run(["mcp", "--workspace", missing], elsewhere);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /does not exist/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("reports a broken policy as policy_invalid with the file path", () => {
    const root = temporaryDirectory();
    try {
      // Present but unparseable: the operator believes a policy is in force.
      writeFileSync(join(root, "loop_policy.json"), "{ not json\n");
      const result = run(["mcp"], root);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /policy_invalid:/);
      assert.match(result.stderr, /loop_policy\.json/);
      assert.match(result.stderr, /loopforge doctor/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
