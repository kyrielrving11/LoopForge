/** v4.2.0 — Loop Store schema 3: content-addressed history segments and the
 *  directory document that is the only publication point. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  FileLoopStore,
  LegacyStoreError,
  StorageCorruptionError,
} from "../loop-store.js";
import { buildCancelledEvent } from "../governance-events.js";
import { buildCommittedHistory } from "../history.js";
import { VaultSessionStateStore } from "../storage.js";
import { prepareRoundTransaction } from "../round-transaction.js";
import { committedFeedbackRound, fixtureEvidencePosture } from "./_helpers.js";
import type { PromptArtifact } from "../protocol.js";
import { PROMPT_ARTIFACT_SCHEMA_VERSION } from "../protocol.js";
import type { VaultEntry } from "../loop-store.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import { segmentHash, serializeSegment } from "../history-segment.js";

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "loopforge-store-"));
}

function entry(
  loopId: string,
  taskId: string,
  taskType: string,
  lineage: Record<string, unknown> = {},
): VaultEntry {
  return {
    id: taskId,
    task_id: taskId,
    task_type: taskType,
    loop_id: loopId,
    timestamp: new Date().toISOString(),
    loop_lineage: lineage,
  };
}

function allFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const result: string[] = [];
  for (const name of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, name.name);
    if (name.isDirectory()) result.push(...allFiles(path));
    else result.push(path);
  }
  return result;
}

function loopDir(root: string, loopId: string): string {
  return join(root, "loops", createHash("sha256").update(loopId).digest("hex"));
}

function readDirectory(root: string, loopId: string): {
  schemaVersion: number;
  revision: number;
  rounds: string[];
  governance: string[];
} {
  return JSON.parse(readFileSync(join(loopDir(root, loopId), "metadata.json"), "utf8"));
}

function writeDirectory(
  root: string,
  loopId: string,
  document: Record<string, unknown>,
): void {
  writeFileSync(
    join(loopDir(root, loopId), "metadata.json"),
    JSON.stringify(document),
    "utf8",
  );
}

/** Write a segment file and point the directory at its hash. */
function installSegment(
  root: string,
  loopId: string,
  kind: "rounds" | "governance",
  index: number,
  segment: unknown,
): void {
  const bytes = serializeSegment(segment as import("../history-segment.js").HistorySegment);
  const hash = segmentHash(bytes);
  writeFileSync(join(loopDir(root, loopId), "history", kind, `${hash}.json`), bytes);
  const directory = readDirectory(root, loopId);
  const hashes = [...directory[kind]];
  hashes[index] = hash;
  writeDirectory(root, loopId, { ...directory, revision: directory.revision + 1, [kind]: hashes });
}

describe("FileLoopStore schema 3", () => {
  it("persists one typed session and one content-addressed round segment", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(root);
      const loopId = "typed-store";
      const artifact: PromptArtifact = {
        schemaVersion: PROMPT_ARTIFACT_SCHEMA_VERSION,
        roundId: `loop:${loopId}:round:1`,
        round: 1,
        attempt: 1,
        invocationStartRound: 1,
        level: "l2",
        contextMode: "fresh_invocation",
        contextReason: "first_round",
        renderedPrompt: "prompt",
        promptHash: "prompt-hash",
        stateHash: "state-hash",
        guidanceId: "g-fixture",
        sections: ["objective"],
        droppedSections: [],
        protectedOverflow: false,
        budget: 18000,
        renderedChars: 6,
        coverage: { active: [], rendered: [], onDemand: [], omitted: [], complete: true },
      };
      const snapshot = {
        ...prepareRoundTransaction(loopId, 1, [], artifact, {
          operatorAcceptance: {
            task: "Typed store",
            success_criteria: ["Task goal achieved with verifiable evidence"],
            hard_constraints: [],
          },
          compiled: {
            task: "Typed store",
            goalId: `${loopId}:test`,
            planConstraints: [],
          },
        }),
        phase: "committed" as const,
        evaluation: { decision: "complete", memory_patch: {} },
        submittedFields: [
          "decision", "output_summary",
        ],
      };
      const lease = { ownerId: `${process.pid}:typed-store-test`, leaseEpoch: 0 };
      store.appendEntry(entry(
        loopId,
        `loop:${loopId}:session`,
        "session_state",
        {
          status: "running",
          lease_owner: lease.ownerId,
          lease_epoch: lease.leaseEpoch,
          lease_expires_at: Date.now() + 30_000,
        },
      ));
      store.appendEntry({
        ...entry(
          loopId,
          `loop:${loopId}:r1:feedback`,
          "feedback",
          {
            round: 1,
            round_id: snapshot.roundId,
            round_transaction: {
              schema_version: snapshot.schemaVersion,
              round_id: snapshot.roundId,
              snapshot,
              result: {
                action: "stop",
                stopReason: "completed",
                evidencePosture: fixtureEvidencePosture(1),
                agentDecision: "complete",
              },
            },
          },
        ),
      }, { fence: lease });

      assert.equal(store.readSession(loopId)?.schemaVersion, 3);
      assert.equal(store.readSession(loopId)?.entry.task_type, "session_state");
      const round = store.readRound(loopId, 1);
      assert.equal(round?.transaction?.evaluation?.decision, "complete");
      assert.equal(round?.transaction?.phase, "committed");
      assert.equal(round?.promptArtifact?.renderedPrompt, "prompt");
      // The transaction lives ONCE, in the feedback entry inside the segment;
      // the segment document has no duplicate transaction/prompt copy.
      const directory = readDirectory(root, loopId);
      assert.equal(directory.schemaVersion, 3);
      assert.equal(directory.rounds.length, 1);
      const segmentPath = join(
        loopDir(root, loopId), "history", "rounds", `${directory.rounds[0]}.json`,
      );
      const segment = JSON.parse(readFileSync(segmentPath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(segment).sort(),
        ["documents", "format", "index", "kind", "loopId"],
      );
      const documents = segment.documents as Array<Record<string, unknown>>;
      assert.deepEqual(Object.keys(documents[0]!).sort(), ["events", "feedback", "round"]);
      assert.ok(!("transaction" in documents[0]!), "no duplicate transaction copy");
      assert.ok(!("promptArtifact" in documents[0]!), "no duplicate prompt artifact copy");
      assert.equal(allFiles(root).some((path) => path.endsWith(".md")), false);
      assert.equal(existsSync(join(loopDir(root, loopId), "rounds")), false,
        "the old per-round directory is never created");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates loop IDs by full hash rather than task-id prefix", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(root);
      for (const loopId of ["alpha", "alpha-long"]) {
        store.appendEntry(committedFeedbackRound(1, { loopId }));
      }
      assert.deepEqual(store.listLoops().loopIds, ["alpha", "alpha-long"]);
      assert.equal(store.listEntries("alpha").length, 1);
      assert.equal(readdirSync(join(root, "loops")).length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("surfaces corrupt session JSON instead of silently repairing", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "corrupt-loop";
      store.writeSession(loopId, {
        schemaVersion: 3,
        loopId,
        updatedAt: new Date().toISOString(),
        entry: entry(loopId, `loop:${loopId}:session`, "session_state"),
      });
      const sessionPath = allFiles(dir).find((p) => p.endsWith("session.json"));
      assert.ok(sessionPath, "session.json should exist");
      writeFileSync(sessionPath, "{ corrupted json", "utf8");

      assert.throws(
        () => store.readSession(loopId),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_json",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a corrupt or tampered referenced segment", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "corrupt-round";
      store.appendEntry(committedFeedbackRound(1, { loopId }));
      const directory = readDirectory(dir, loopId);
      const segmentPath = join(
        loopDir(dir, loopId), "history", "rounds", `${directory.rounds[0]}.json`,
      );
      writeFileSync(segmentPath, "{ corrupted json", "utf8");

      // A later write must read the referenced bytes first; the content hash
      // no longer matches, so it refuses instead of replacing the document.
      assert.throws(
        () => store.appendEntry(committedFeedbackRound(1, { loopId })),
        (error: unknown) =>
          error instanceof StorageCorruptionError &&
          error.kind === "segment_hash_mismatch",
      );
      assert.equal(readFileSync(segmentPath, "utf8"), "{ corrupted json",
        "tampered segment must remain untouched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates segment structure after the content hash matches", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "bad-structure";
      store.appendEntry(committedFeedbackRound(1, { loopId }));
      // A self-consistent segment whose round document has the wrong shape:
      // the hash is valid, so the structural check must reject it.
      installSegment(dir, loopId, "rounds", 0, {
        format: 1,
        kind: "rounds",
        loopId,
        index: 0,
        documents: [{ round: 1, events: "not-an-array" }],
      });
      assert.throws(
        () => store.readRound(loopId, 1),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers a session-only loop and never rescues a session without its directory", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "session-only";
      store.writeSession(loopId, {
        schemaVersion: 3,
        loopId,
        updatedAt: new Date().toISOString(),
        entry: entry(loopId, `loop:${loopId}:session`, "session_state"),
      });
      assert.deepEqual(store.listLoops().loopIds, [loopId]);
      const metadataPath = join(loopDir(dir, loopId), "metadata.json");
      assert.ok(existsSync(metadataPath), "writeSession publishes the directory first");

      // v2 publishes the directory before the session; a session without it is
      // corruption, not a recoverable orphan.
      rmSync(metadataPath);
      const listing = store.listLoops();
      assert.deepEqual(listing.loopIds, []);
      assert.deepEqual(listing.unreadable.map((loop) => ({
        loopId: loop.loopId, reason: loop.reason,
      })), [{ loopId, reason: "corrupt" }]);
      assert.throws(
        () => store.listEntries(loopId),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports malformed metadata as an unreadable loop and never replaces it", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "malformed-metadata";
      store.writeSession(loopId, {
        schemaVersion: 3,
        loopId,
        updatedAt: new Date().toISOString(),
        entry: entry(loopId, `loop:${loopId}:session`, "session_state"),
      });
      const metadataPath = join(loopDir(dir, loopId), "metadata.json");
      writeFileSync(metadataPath, "null", "utf8");

      const listing = store.listLoops();
      assert.deepEqual(listing.loopIds, []);
      assert.equal(listing.unreadable[0]?.reason, "corrupt");
      assert.throws(
        () => store.writeSession(loopId, {
          schemaVersion: 3,
          loopId,
          updatedAt: new Date().toISOString(),
          entry: entry(loopId, `loop:${loopId}:session`, "session_state"),
        }),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );
      assert.equal(readFileSync(metadataPath, "utf8"), "null",
        "a direct write must not replace corrupt metadata");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an unreadable transaction envelope instead of persisting it", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "unreadable-commit";
      const feedback = committedFeedbackRound(1, { loopId });
      const transaction = (feedback.loop_lineage as Record<string, unknown>)
        .round_transaction as Record<string, unknown>;
      (transaction.snapshot as Record<string, unknown>).schemaVersion = 1;
      assert.throws(
        () => store.appendEntry(feedback),
        /unreadable round transaction/,
      );
      assert.equal(store.readRound(loopId, 1), null,
        "the rejected write leaves no round document");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a committed transaction whose snapshot belongs to another loop", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const feedback = committedFeedbackRound(1, { loopId: "identity-target" });
      const transaction = feedback.loop_lineage!.round_transaction as Record<string, unknown>;
      const snapshot = transaction.snapshot as Record<string, unknown>;
      snapshot.loopId = "identity-source";
      snapshot.roundId = "loop:identity-source:round:1";
      (snapshot.promptArtifact as Record<string, unknown>).roundId =
        snapshot.roundId;
      transaction.round_id = snapshot.roundId;

      assert.throws(
        () => store.appendEntry(feedback),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );
      assert.equal(store.readRound("identity-target", 1), null,
        "an invalid transaction must not create a round document");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an unsupported governance document version as unavailable", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "governance-version-boundary";
      const ownerId = `${process.pid}:governance-test`;
      const sessionStore = new VaultSessionStateStore(store);
      sessionStore.save({
        task_id: `loop:${loopId}:session`,
        task_type: "session_state",
        loop_id: loopId,
        loop_lineage: { status: "running", current_round: 1 },
      }, {
        expectedLease: { ownerId, leaseEpoch: 0 },
        expectAbsent: true,
      });
      const event = buildCancelledEvent({
        loopId,
        branchId: `loop:${loopId}:branch:root`,
        round: 1,
        attempt: 1,
        transactionId: null,
        sessionId: "schema-test",
      });
      store.appendGovernanceEvent({
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId,
        event,
      }, { fence: { ownerId, leaseEpoch: 0 } });

      // A self-consistent future-schema governance segment: unknown schemas
      // become explicit unavailable entries, never silently empty history.
      installSegment(dir, loopId, "governance", 0, {
        format: 1,
        kind: "governance",
        loopId,
        index: 0,
        documents: [{
          schemaVersion: 99,
          loopId,
          event: { eventId: "evt-future", loopId },
        }],
      });
      // The replaced segment is now an orphan; the directory names the new one.

      const entries = store.listEntries(loopId);
      const unavailable = entries.find((item) => item.task_type === "governance_event");
      assert.equal(
        (unavailable?.governance_unavailable as { schemaVersion: number }).schemaVersion,
        99,
      );
      const history = buildCommittedHistory(entries);
      assert.equal(history.governance.valid, false);
      assert.match(history.governance.invalidReason ?? "", /unsupported/);
      assert.throws(
        () => store.appendGovernanceEvent({
          schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
          loopId,
          event: buildCancelledEvent({
            loopId,
            branchId: `loop:${loopId}:branch:root`,
            round: 1,
            attempt: 1,
            transactionId: null,
            sessionId: "schema-test-2",
          }),
        }, { fence: { ownerId, leaseEpoch: 0 } }),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores atomic-write temp files left in a history directory", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "governance-atomic-temp";
      const ownerId = `${process.pid}:governance-temp`;
      new VaultSessionStateStore(store).save({
        task_id: `loop:${loopId}:session`,
        task_type: "session_state",
        loop_id: loopId,
        loop_lineage: { status: "running", current_round: 1 },
      }, {
        expectedLease: { ownerId, leaseEpoch: 0 },
        expectAbsent: true,
      });
      const document = {
        schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
        loopId,
        event: buildCancelledEvent({
          loopId,
          branchId: `loop:${loopId}:branch:root`,
          round: 1,
          attempt: 1,
          transactionId: null,
          sessionId: "temp-file-test",
        }),
      };
      assert.equal(
        store.appendGovernanceEvent(document, { fence: { ownerId, leaseEpoch: 0 } }).status,
        "appended",
      );

      // A crash between write and link leaves a temp file behind; a reader only
      // follows the directory's content hashes, so it is never a decision.
      writeFileSync(
        join(loopDir(dir, loopId), "history", "governance", "deadbeef.json.tmp.1234abcd"),
        "{\"half\":",
        "utf8",
      );
      const history = buildCommittedHistory(store.listEntries(loopId));
      assert.equal(history.governance.valid, true);
      assert.equal(
        store.appendGovernanceEvent(document, { fence: { ownerId, leaseEpoch: 0 } }).status,
        "existing",
        "the writer must not trip over its own atomic temp file",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publishes every round of one appendEntries batch in a single revision", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "batch-publish";
      store.appendEntries([
        committedFeedbackRound(1, { loopId }),
        committedFeedbackRound(2, { loopId }),
      ]);
      assert.equal(readDirectory(dir, loopId).revision, 1);
      assert.equal(store.listRoundDocuments(loopId).length, 2);
      // A byte-identical re-append is a zero-side-effect no-op.
      store.appendEntry(committedFeedbackRound(2, { loopId }));
      assert.equal(readDirectory(dir, loopId).revision, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reclaims a replaced segment after the directory moves on", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const loopId = "gc-replaced";
      store.appendEntry(committedFeedbackRound(1, {
        loopId, outputSummary: "first",
      }));
      const firstHash = readDirectory(dir, loopId).rounds[0]!;
      store.appendEntry(committedFeedbackRound(1, {
        loopId, outputSummary: "second",
      }));
      const secondHash = readDirectory(dir, loopId).rounds[0]!;
      assert.notEqual(firstHash, secondHash);
      assert.equal(
        existsSync(join(loopDir(dir, loopId), "history", "rounds", `${firstHash}.json`)),
        false,
        "the orphaned segment is reclaimed",
      );
      const feedback = store.readRound(loopId, 1)?.feedback;
      const evaluation = (feedback?.loop_lineage as {
        round_transaction?: { snapshot?: { evaluation?: { output_summary?: unknown } } };
      } | undefined)?.round_transaction?.snapshot?.evaluation;
      assert.equal(evaluation?.output_summary, "second");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a legacy v1 directory per loop without hiding readable siblings", () => {
    const dir = temporaryDirectory();
    try {
      const store = new FileLoopStore(dir);
      const legacyId = "legacy-v1";
      const legacyDir = loopDir(dir, legacyId);
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, "metadata.json"), JSON.stringify({
        schemaVersion: 1,
        loopId: legacyId,
      }), "utf8");
      store.appendEntry(committedFeedbackRound(1, { loopId: "modern" }));

      const listing = store.listLoops();
      assert.deepEqual(listing.loopIds, ["modern"]);
      assert.deepEqual(listing.unreadable.map((loop) => ({
        loopId: loop.loopId, reason: loop.reason, storeVersion: loop.storeVersion,
      })), [{ loopId: legacyId, reason: "legacy_store", storeVersion: 1 }]);

      assert.throws(
        () => store.listEntries(legacyId),
        (error: unknown) => error instanceof LegacyStoreError && error.storeVersion === 1,
      );
      assert.throws(
        () => store.writeSession(legacyId, {
          schemaVersion: 3,
          loopId: legacyId,
          updatedAt: new Date().toISOString(),
          entry: entry(legacyId, `loop:${legacyId}:session`, "session_state"),
        }),
        (error: unknown) => error instanceof LegacyStoreError,
      );
      assert.equal(
        JSON.parse(readFileSync(join(legacyDir, "metadata.json"), "utf8")).schemaVersion,
        1,
        "the legacy directory is never overwritten",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
