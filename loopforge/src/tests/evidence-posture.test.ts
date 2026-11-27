/** v4.0.3/v4.1.1: the evidence-posture judgment table, ordering and caps.
 *
 *  These tests pin the ONE derivation every read surface consumes. The rules
 *  under test are the release invariants: contradicted outranks everything,
 *  unknown never degrades to verified/empty, a success claim needs machine
 *  backing, and the display caps never change the status decision. The
 *  Operator bindings replace the former Round Contract as the acceptance
 *  axis.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  EVIDENCE_POSTURE_CAPS,
  deriveEvidencePosture,
  rollbackEvidencePosture,
  type EvidencePostureInput,
} from "../evidence-posture.js";
import type {
  CommandObservation,
  CustomObservation,
  GitObservation,
  MachineObservation,
  SelfEvaluation,
  VerificationFlag,
} from "../protocol.js";
import { makeSelfEvaluation, makeVerificationFlag } from "../protocol.js";
import type { ObservationDelta } from "../evidence-provider.js";
import type { AcceptanceEvaluation, CriterionAcceptance } from "../acceptance.js";

// ── Fixtures ───────────────────────────────────────────────────────────────

function gitObservation(): GitObservation {
  return {
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase: "after",
    startedAt: 1,
    finishedAt: 2,
    status: "observed",
    files: [],
    data: {
      dirty: [],
      fingerprints: {},
      coverage: "tracked_and_non_ignored_untracked",
    },
  };
}

function commandObservation(
  commandId: string,
  status: CommandObservation["status"],
  required = false,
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
      required,
      exitCode: status === "passed" ? 0 : 1,
      signal: null,
      durationMs: 1,
      stdoutSha256: "",
      stderrSha256: "",
      stdoutExcerpt: "",
      stderrExcerpt: "",
      truncated: false,
      entrypointFiles: [],
    },
  };
}

function customObservation(
  providerId: string,
  status: CustomObservation["status"],
): CustomObservation {
  return {
    schemaVersion: 1,
    providerId,
    kind: "custom",
    phase: "after",
    startedAt: 1,
    finishedAt: 2,
    status,
    files: [],
    data: {},
  };
}

function gitDelta(files: string[] = []): ObservationDelta {
  return {
    providerId: "git",
    kind: "git",
    before: gitObservation(),
    after: gitObservation(),
    changedFiles: files,
    progress: null,
  };
}

function commandDelta(
  commandId: string,
  status: CommandObservation["status"],
  required = false,
): ObservationDelta {
  const observation = commandObservation(commandId, status, required);
  return {
    providerId: observation.providerId,
    kind: "command",
    before: null,
    after: observation,
    changedFiles: null,
    progress: null,
  };
}

function criterion(
  index: number,
  status: CriterionAcceptance["status"],
): CriterionAcceptance {
  return {
    id: `cr-0000000${index}`,
    criterion: `criterion ${index}`,
    status,
    commands: ["verify"],
    reasons: status === "verified" ? [] : [`command ${index} ${status}`],
  };
}

function acceptance(
  statuses: Array<CriterionAcceptance["status"]>,
): AcceptanceEvaluation {
  const criteria = statuses.map((status, index) => criterion(index, status));
  return {
    criteria,
    verifiedCount: criteria.filter((item) => item.status === "verified").length,
    insufficientCount:
      criteria.filter((item) => item.status === "insufficient").length,
    contradictedCount:
      criteria.filter((item) => item.status === "contradicted").length,
  };
}

function claim(overrides: Partial<SelfEvaluation> = {}): SelfEvaluation {
  return makeSelfEvaluation({
    outcome: "success",
    output_summary: "done",
    should_continue: false,
    ...overrides,
  });
}

function input(overrides: Partial<EvidencePostureInput> = {}): EvidencePostureInput {
  return {
    round: 3,
    kind: "evaluation",
    selfEval: null,
    afterEvidence: [gitObservation()],
    evidenceDeltas: [gitDelta()],
    verificationFlags: [],
    machineBackedSuccess: false,
    acceptance: null,
    verificationConfigured: false,
    filesReconciliation: null,
    interRoundDrift: { status: "not_applicable", reason: "first_round" },
    ...overrides,
  };
}

// ── Status table ───────────────────────────────────────────────────────────

describe("v4.0.3 — evidence post — status table", () => {
  it("a rollback carries no evidence", () => {
    const posture = rollbackEvidencePosture(4);
    assert.equal(posture.status, "not_applicable");
    assert.equal(posture.acceptance, null);
    assert.equal(posture.machineBackedSuccess, false);
    assert.deepEqual(posture.omitted, {
      providers: 0,
      commands: 0,
      findings: 0,
    });
  });

  it("no claim, no bound criterion and no verification capability is not_applicable", () => {
    assert.equal(deriveEvidencePosture(input()).status, "not_applicable");
  });

  it("a fully verified acceptance with no success claim is verified coverage", () => {
    const posture = deriveEvidencePosture(input({
      acceptance: acceptance(["verified"]),
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "passed")],
    }));
    assert.equal(posture.status, "verified");
    assert.equal(posture.acceptance?.verifiedCount, 1);
    assert.equal(posture.machineBackedSuccess, false,
      "verified coverage is not a success verdict");
  });

  it("an error-level finding outranks a verified acceptance", () => {
    const flag = makeVerificationFlag({
      severity: "error",
      field: "outcome",
      check: "success_with_remaining_criteria",
      detail: "denied",
    });
    const posture = deriveEvidencePosture(input({
      acceptance: acceptance(["verified"]),
      verificationFlags: [flag],
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "passed")],
    }));
    assert.equal(posture.status, "contradicted");
  });

  it("a contradicted bound criterion is contradicted", () => {
    const posture = deriveEvidencePosture(input({
      acceptance: acceptance(["contradicted"]),
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "failed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "failed")],
    }));
    assert.equal(posture.status, "contradicted");
    assert.equal(posture.acceptance?.contradictedCount, 1);
  });

  it("an unobservable workspace with a bound criterion is unknown", () => {
    const posture = deriveEvidencePosture(input({
      acceptance: acceptance(["verified"]),
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [{
        ...gitDelta(),
        changedFiles: null,
      }, commandDelta("verify", "passed")],
    }));
    assert.equal(posture.status, "unknown");
  });

  it("an insufficient bound criterion is insufficient", () => {
    const posture = deriveEvidencePosture(input({
      acceptance: acceptance(["insufficient"]),
      verificationConfigured: true,
      // A passed observation exists (so the boundary was observable); the
      // binding is insufficient for its own reason (e.g. a reconfigured
      // command caught by the frozen hash).
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "passed")],
    }));
    assert.equal(posture.status, "insufficient");
    assert.equal(posture.acceptance?.insufficientCount, 1);
  });

  it("a success claim needs machine backing for verified coverage", () => {
    const unbacked = deriveEvidencePosture(input({
      selfEval: claim(),
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "passed")],
    }));
    assert.equal(unbacked.status, "insufficient");

    const backed = deriveEvidencePosture(input({
      selfEval: claim(),
      machineBackedSuccess: true,
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "passed")],
    }));
    assert.equal(backed.status, "verified");
    assert.equal(backed.machineBackedSuccess, true);
  });

  it("indeterminate after observations never read as a pass", () => {
    for (const status of ["timeout", "unavailable", "error", "aborted"] as const) {
      const posture = deriveEvidencePosture(input({
        afterEvidence: [gitObservation(), commandObservation("verify", status)],
        evidenceDeltas: [gitDelta(), commandDelta("verify", status)],
      }));
      assert.equal(posture.status, "unknown", `${status} must be unknown`);
    }
  });
});

// ── Ordering and caps ──────────────────────────────────────────────────────

describe("v4.0.3 — evidence post — ordering and caps", () => {
  it("orders providers, commands, acceptance criteria and findings deterministically", () => {
    const posture = deriveEvidencePosture(input({
      acceptance: acceptance(["contradicted", "verified"]),
      verificationConfigured: true,
      afterEvidence: [
        customObservation("z-provider", "observed"),
        customObservation("a-provider", "observed"),
        commandObservation("verify-b", "passed"),
        commandObservation("verify-a", "failed"),
        gitObservation(),
      ],
      evidenceDeltas: [gitDelta()],
      verificationFlags: [
        makeVerificationFlag({
          severity: "warn", field: "b", check: "z-check", detail: "x",
        }),
        makeVerificationFlag({
          severity: "error", field: "a", check: "a-check", detail: "y",
        }),
      ],
    }));
    assert.deepEqual(posture.providers.map((entry) => entry.providerId), [
      "git", "a-provider", "z-provider",
    ]);
    assert.deepEqual(posture.commands.map((entry) => entry.commandId), [
      "verify-a", "verify-b",
    ]);
    assert.deepEqual(posture.acceptance?.criteria.map((entry) => entry.id), [
      "cr-00000000", "cr-00000001",
    ]);
    assert.deepEqual(posture.findings.map((entry) => entry.check), [
      "a-check", "z-check",
    ]);
  });

  it("display caps never change the status or the acceptance counts", () => {
    const manyFindings = Array.from(
      { length: EVIDENCE_POSTURE_CAPS.findings + 3 },
      (_, index) => makeVerificationFlag({
        severity: index === EVIDENCE_POSTURE_CAPS.findings + 2 ? "error" : "warn",
        field: `f${index}`,
        check: `check-${index}`,
        detail: "detail",
      }),
    );
    const posture = deriveEvidencePosture(input({
      verificationFlags: manyFindings,
      acceptance: acceptance(["verified"]),
      verificationConfigured: true,
      afterEvidence: [gitObservation(), commandObservation("verify", "passed")],
      evidenceDeltas: [gitDelta(), commandDelta("verify", "passed")],
    }));
    assert.equal(posture.status, "contradicted",
      "the status decision sees every finding, not the capped list");
    assert.equal(posture.findings.length, EVIDENCE_POSTURE_CAPS.findings);
    assert.ok(posture.omitted.findings > 0);
    assert.equal(posture.acceptance?.verifiedCount, 1);
  });
});
