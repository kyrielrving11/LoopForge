/** v4.1.4: the evidence posture is a pure observation projection.
 *
 *  These tests pin the ONE derivation every read surface consumes: commands
 *  report status/exit/required/entrypoint facts, failed and indeterminate
 *  observations are never filtered, workspace is the three-state Git fact,
 *  display caps only hide entries, a rollback carries no evidence, and the
 *  last observed workspace change is the latest evaluation round that
 *  actually observed one.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  EVIDENCE_POSTURE_CAPS,
  deriveEvidencePosture,
  rollbackEvidencePosture,
} from "../evidence-posture.js";
import {
  formatEvidencePostureLines,
  formatLastWorkspaceChangeLine,
  lastObservedWorkspaceChange,
} from "../evidence-posture-view.js";
import type {
  CommandObservation,
  CustomObservation,
  EvidencePosture,
  GitObservation,
  MachineObservation,
} from "../protocol.js";
import type { ObservationDelta } from "../evidence-provider.js";
import {
  fixtureEvidencePosture,
  fixtureRollbackEvidencePosture,
} from "./_helpers.js";

function gitObservation(
  status: GitObservation["status"] = "observed",
): GitObservation {
  return {
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase: "after",
    startedAt: 1,
    finishedAt: 2,
    status,
    files: [],
    data: status === "observed"
      ? {
          dirty: [],
          fingerprints: {},
          coverage: "tracked_and_non_ignored_untracked",
        }
      : {},
  } as unknown as GitObservation;
}

function customObservation(providerId: string): CustomObservation {
  return {
    schemaVersion: 1,
    providerId,
    kind: "custom",
    phase: "after",
    startedAt: 1,
    finishedAt: 2,
    status: "observed",
    files: [],
    data: {},
  };
}

function commandObservation(
  commandId: string,
  status: CommandObservation["status"],
  overrides: {
    required?: boolean;
    exitCode?: number | null;
    entrypointFiles?: string[];
  } = {},
): CommandObservation {
  return {
    schemaVersion: 1,
    providerId: `command:${commandId}`,
    kind: "command",
    phase: "after",
    startedAt: 1,
    finishedAt: 2,
    status,
    files: [],
    data: {
      commandId,
      argv: ["node", "verify.js"],
      cwd: ".",
      configHash: "hash",
      required: overrides.required ?? false,
      exitCode: overrides.exitCode ?? (status === "passed" ? 0 : 1),
      signal: null,
      durationMs: 1,
      stdoutSha256: "",
      stderrSha256: "",
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: overrides.entrypointFiles ?? [],
    },
  };
}

function delta(
  kind: "git" | "custom",
  changedFiles: string[] | null,
  headBefore: string | null = "a",
  headAfter: string | null = "a",
): ObservationDelta {
  const observation = kind === "git" ? gitObservation() : customObservation("custom");
  if (kind === "git") {
    (observation as GitObservation).data = {
      dirty: [],
      fingerprints: {},
      ...(headAfter ? { head: headAfter } : {}),
      coverage: "tracked_and_non_ignored_untracked",
    };
  }
  return {
    providerId: observation.providerId,
    kind,
    before: kind === "git" ? {
      ...observation,
      phase: "before",
      data: {
        dirty: [],
        fingerprints: {},
        ...(headBefore ? { head: headBefore } : {}),
        coverage: "tracked_and_non_ignored_untracked",
      },
    } as ObservationDelta["before"] : null,
    after: observation,
    changedFiles,
    progress: kind === "git"
      ? {
          kind: "git",
          coverage: {
            domain: "workspace",
            object: "git-motion",
            scope: "tracked_and_non_ignored_untracked",
            version: 1,
          },
          state: changedFiles === null ? "unknown" : "changed",
          complete: changedFiles !== null,
        }
      : null,
  };
}

const INTER_ROUND = { status: "not_applicable", reason: "first_round" } as const;

function posture(
  afterEvidence: MachineObservation[],
  deltas: ObservationDelta[] = [],
  extra: {
    entrypointDrift?: ReadonlySet<string>;
    entrypointBaselineAvailable?: boolean;
  } = {},
) {
  return deriveEvidencePosture({
    round: 3,
    kind: "evaluation",
    afterEvidence,
    evidenceDeltas: deltas,
    interRoundDrift: INTER_ROUND,
    ...extra,
  });
}

describe("v4.1.4 — providers", () => {
  it("lists git and custom providers in stable order", () => {
    const result = posture([
      customObservation("z"),
      gitObservation(),
      customObservation("a"),
    ]);
    assert.deepEqual(
      result.providers.map((provider) => `${provider.kind}:${provider.providerId}`),
      ["git:git", "custom:a", "custom:z"],
    );
  });

  it("records an unavailable provider instead of filtering it", () => {
    const result = posture([gitObservation("unavailable")]);
    assert.equal(result.providers[0]!.status, "unavailable");
  });
});

describe("v4.1.4 — commands", () => {
  it("records status, exit code, required and entrypoint facts", () => {
    const result = posture(
      [commandObservation("test", "failed", { required: true })],
      [delta("git", ["package.json"])],
      {
        entrypointDrift: new Set(["package.json"]),
        entrypointBaselineAvailable: true,
      },
    );
    assert.deepEqual(result.commands, [{
      commandId: "test",
      status: "failed",
      required: true,
      exitCode: 1,
      entrypointChanged: null,
    }]);
  });

  it("never filters timeout, unavailable, error or aborted", () => {
    const statuses = ["timeout", "unavailable", "error", "aborted"] as const;
    const result = posture(statuses.map((status, index) =>
      commandObservation(`c${index}`, status)));
    assert.deepEqual(
      result.commands.map((command) => command.status).sort(),
      [...statuses].sort(),
    );
  });

  it("sorts commands by id", () => {
    const result = posture([
      commandObservation("z", "passed"),
      commandObservation("a", "failed"),
    ]);
    assert.deepEqual(result.commands.map((command) => command.commandId), ["a", "z"]);
  });

  it("caps commands and records what the cap hid", () => {
    const many = Array.from(
      { length: EVIDENCE_POSTURE_CAPS.commands + 3 },
      (_, index) => commandObservation(`c${index}`, "passed"),
    );
    const result = posture(many);
    assert.equal(result.commands.length, EVIDENCE_POSTURE_CAPS.commands);
    assert.equal(result.omitted.commands, 3);
  });
});

describe("v4.1.4 — entrypointChanged is a three-state fact", () => {
  it("is true when a green git change set names the entrypoint", () => {
    const result = posture(
      [commandObservation("test", "passed", { entrypointFiles: ["package.json"] })],
      [delta("git", ["package.json"])],
    );
    assert.equal(result.commands[0]!.entrypointChanged, true);
  });

  it("is true when the round-start baseline drifted", () => {
    const result = posture(
      [commandObservation("test", "passed", { entrypointFiles: ["verify.sh"] })],
      [],
      {
        entrypointDrift: new Set(["verify.sh"]),
        entrypointBaselineAvailable: true,
      },
    );
    assert.equal(result.commands[0]!.entrypointChanged, true);
  });

  it("is false when git observed no change to a resolvable entrypoint", () => {
    const result = posture(
      [commandObservation("test", "passed", { entrypointFiles: ["package.json"] })],
      [delta("git", [])],
    );
    assert.equal(result.commands[0]!.entrypointChanged, false);
  });

  it("is null when no entrypoint resolves", () => {
    const result = posture([commandObservation("test", "passed")], []);
    assert.equal(result.commands[0]!.entrypointChanged, null);
  });

  it("is null when neither a baseline nor a comparable boundary exists", () => {
    const result = posture(
      [commandObservation("test", "passed", { entrypointFiles: ["package.json"] })],
      [delta("git", null)],
    );
    assert.equal(result.commands[0]!.entrypointChanged, null);
  });
});

describe("v4.1.4 — workspace", () => {
  it("reports observed, changed path count and HEAD movement", () => {
    const result = posture([], [delta("git", ["a", "b"], "h1", "h2")]);
    assert.deepEqual(result.workspace, {
      status: "observed",
      changedPathCount: 2,
      headMoved: true,
    });
  });

  it("keeps unknown distinct from empty", () => {
    const result = posture([], [delta("git", null)]);
    assert.equal(result.workspace.status, "unknown");
    assert.equal(result.workspace.changedPathCount, 0);
  });

  it("reports not_applicable when Git did not participate", () => {
    const result = posture([]);
    assert.equal(result.workspace.status, "not_applicable");
    assert.equal(result.workspace.headMoved, null);
  });
});

describe("v4.1.4 — rollback and shape", () => {
  it("a rollback posture carries no evidence", () => {
    assert.deepEqual(rollbackEvidencePosture(4), {
      round: 4,
      kind: "rollback",
      workspace: { status: "not_applicable", changedPathCount: 0, headMoved: null },
      providers: [],
      commands: [],
      interRoundDrift: { status: "not_applicable", reason: "rollback" },
      omitted: { providers: 0, commands: 0 },
    });
  });

  it("carries no judgment field", () => {
    const result = posture([]);
    for (const key of [
      "status", "machineBackedSuccess", "verificationConfigured", "files",
      "acceptance", "findings", "no_change_reason", "execution_report",
      "files_changed", "bound_command_hashes", "agent_success_claim",
    ]) {
      assert.equal(key in result, false, `${key} is not a posture field`);
    }
  });
});

describe("v4.1.4 — the last observed workspace change", () => {
  type Workspace = EvidencePosture["workspace"];
  const round = (number: number, workspace: Workspace) => ({
    round: number,
    evidencePosture: fixtureEvidencePosture(number, { workspace }),
  });
  const observed = (changedPathCount: number, headMoved: boolean | null = false): Workspace =>
    ({ status: "observed", changedPathCount, headMoved });

  it("is the latest committed round whose observation changed the workspace", () => {
    assert.equal(lastObservedWorkspaceChange([
      round(1, observed(0)),
      round(2, observed(3)),
      round(3, observed(0)),
    ]), 2);
  });

  it("counts a HEAD move without changed paths", () => {
    assert.equal(lastObservedWorkspaceChange([
      round(1, observed(2)),
      round(2, observed(0, true)),
    ]), 2);
  });

  it("never counts an unknown or not-applicable workspace", () => {
    // Even a malformed unknown/not_applicable shape carrying counts is not an
    // observation of change.
    assert.equal(lastObservedWorkspaceChange([
      round(1, observed(1)),
      round(2, { status: "unknown", changedPathCount: 4, headMoved: true }),
      round(3, { status: "not_applicable", changedPathCount: 4, headMoved: true }),
    ]), 1);
  });

  it("never counts a rollback posture", () => {
    assert.equal(lastObservedWorkspaceChange([
      round(1, observed(1)),
      {
        round: 2,
        evidencePosture: {
          ...fixtureRollbackEvidencePosture(2),
          workspace: observed(5, true),
        },
      },
    ]), 1);
  });

  it("is null when no committed round observed a change", () => {
    assert.equal(lastObservedWorkspaceChange([]), null);
    assert.equal(lastObservedWorkspaceChange([
      round(1, observed(0)),
      round(2, { status: "unknown", changedPathCount: 0, headMoved: null }),
      { round: 3, evidencePosture: null },
      { round: 4 },
    ]), null);
  });

  it("orders by round number, not by input position", () => {
    // The earliest change comes first in the input: only a real ordering
    // finds R3.
    assert.equal(lastObservedWorkspaceChange([
      round(1, observed(1)),
      round(3, observed(1)),
      round(2, observed(0)),
    ]), 3);
  });

  it("renders the round, or that none was observed, as one line", () => {
    assert.equal(formatLastWorkspaceChangeLine(4),
      "- last observed workspace change: R4");
    assert.equal(formatLastWorkspaceChangeLine(null),
      "- last observed workspace change: none observed");
    const evidence = fixtureEvidencePosture(5, { workspace: observed(0) });
    assert.ok(formatEvidencePostureLines(evidence, { lastWorkspaceChangeRound: 2 })
      .includes("- last observed workspace change: R2"));
    assert.ok(!formatEvidencePostureLines(evidence).some((line) =>
      line.includes("last observed workspace change")),
    "the line is the caller's choice, never implied by one posture");
  });
});
