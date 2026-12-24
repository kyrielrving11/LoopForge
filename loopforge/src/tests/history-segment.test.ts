/** v4.1.7 — content-addressed history segments: structure, boundaries,
 *  corruption detection and the cache/verify equivalence.
 *
 *  (Replaces the retired v2 round-sequence stamp suite: round continuity is
 *  now structural — a segment's documents are positioned dense and a
 *  non-last segment must be full.)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  FileLoopStore,
  StorageCorruptionError,
} from "../loop-store.js";
import {
  HISTORY_SEGMENT_FORMAT,
  SEGMENT_DOCUMENT_COUNT,
  parseGovernanceHistorySegment,
  parseRoundHistorySegment,
  segmentFirstNumber,
} from "../history-segment.js";
import { buildCancelledEvent, buildEnforcementRejectedEvent } from "../governance-events.js";
import { buildAudit } from "../audit.js";
import { buildExplain } from "../explain.js";
import { buildCommittedHistory, loadCommittedHistory } from "../history.js";
import { deriveLoopMemory } from "../loop-memory.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { VaultSessionStateStore } from "../storage.js";
import { committedBacktrackRound, committedFeedbackRound } from "./_helpers.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import type { VaultEntry } from "../loop-store.js";

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "loopforge-segment-"));
}

function loopDir(root: string, loopId: string): string {
  return join(root, "loops", createHash("sha256").update(loopId).digest("hex"));
}

function readDirectory(root: string, loopId: string): {
  revision: number;
  rounds: string[];
  governance: string[];
} {
  return JSON.parse(readFileSync(join(loopDir(root, loopId), "metadata.json"), "utf8"));
}

function segmentPath(root: string, loopId: string, kind: "rounds" | "governance", hash: string): string {
  return join(loopDir(root, loopId), "history", kind, `${hash}.json`);
}

function roundSegment(index: number, documents: unknown[]): Record<string, unknown> {
  return {
    format: HISTORY_SEGMENT_FORMAT,
    kind: "rounds",
    loopId: "boundary",
    index,
    documents,
  };
}

describe("history segment structure", () => {
  it("accepts exactly 64 documents in a non-last segment and rejects 63", () => {
    const documents = Array.from({ length: SEGMENT_DOCUMENT_COUNT }, (_, position) => ({
      round: segmentFirstNumber(0) + position,
      events: [],
    }));
    const parsed = parseRoundHistorySegment(
      roundSegment(0, documents),
      { loopId: "boundary", index: 0, isLast: false },
    );
    assert.equal(parsed.documents.length, 64);
    assert.equal(parsed.documents[63]!.round, 64);
    assert.throws(
      () => parseRoundHistorySegment(
        roundSegment(0, documents.slice(0, 63)),
        { loopId: "boundary", index: 0, isLast: false },
      ),
      (error: unknown) =>
        error instanceof StorageCorruptionError && error.kind === "invalid_format",
    );
    // The last segment may be partial.
    const last = parseRoundHistorySegment(
      roundSegment(1, [{ round: 65, events: [] }]),
      { loopId: "boundary", index: 1, isLast: true },
    );
    assert.equal(last.documents.length, 1);
  });

  it("rejects a misplaced document number, identity, format or unknown field", () => {
    const malformed: unknown[] = [
      roundSegment(0, [{ round: 2, events: [] }]),                  // first round must be 1
      roundSegment(2, [{ round: 129, events: [] }]),                // index mismatch for position
      { ...roundSegment(0, [{ round: 1, events: [] }]), kind: "governance" },
      { ...roundSegment(0, [{ round: 1, events: [] }]), format: 2 },
      { ...roundSegment(0, [{ round: 1, events: [] }]), loopId: "other" },
      { ...roundSegment(0, [{ round: 1, events: [] }]), extra: true },
      roundSegment(0, [{ round: 1, events: [], sequence: 1 }]),
    ];
    for (const [index, raw] of malformed.entries()) {
      assert.throws(
        () => parseRoundHistorySegment(raw, { loopId: "boundary", index: 0, isLast: true }),
        (error: unknown) => error instanceof StorageCorruptionError,
        `malformed case ${index}`,
      );
    }
  });

  it("rejects a current-schema governance document with a wrong sequence", () => {
    const event = buildCancelledEvent({
      loopId: "boundary",
      branchId: "loop:boundary:branch:root",
      round: 1,
      attempt: 1,
      transactionId: null,
      sessionId: "s",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.throws(
      () => parseGovernanceHistorySegment({
        format: HISTORY_SEGMENT_FORMAT,
        kind: "governance",
        loopId: "boundary",
        index: 0,
        documents: [{
          schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
          loopId: "boundary",
          event: { ...event, eventSequence: 2 },
        }],
      }, { loopId: "boundary", index: 0, isLast: true }),
      (error: unknown) =>
        error instanceof StorageCorruptionError && error.kind === "invalid_format",
    );
  });
});

describe("segment boundaries and read consistency", () => {
  for (const length of [63, 64, 65, 127, 128, 129]) {
    it(`stores and reads a ${length}-round loop across segments`, () => {
      const root = temporaryDirectory();
      try {
        const loopId = `boundary-${length}`;
        const store = new FileLoopStore(root);
        store.appendEntries(Array.from({ length }, (_, index) =>
          committedFeedbackRound(index + 1, { loopId })));
        const directory = readDirectory(root, loopId);
        assert.equal(directory.rounds.length, Math.ceil(length / 64));
        assert.deepEqual(store.listRoundDocuments(loopId),
          Array.from({ length }, (_, index) => index + 1));
        assert.equal(store.readRound(loopId, length)?.round, length);
        // Every boundary segment is full except the last.
        for (let index = 0; index < directory.rounds.length - 1; index++) {
          const segment = JSON.parse(readFileSync(
            segmentPath(root, loopId, "rounds", directory.rounds[index]!),
            "utf8",
          )) as { documents: unknown[] };
          assert.equal(segment.documents.length, 64);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("cold, hot and full-verification reads produce the same window", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "read-consistency";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 70 }, (_, index) =>
        committedFeedbackRound(index + 1, { loopId })));
      const hot = store.listEntries(loopId);
      const cold = new FileLoopStore(root).listEntries(loopId);
      const verified = store.listEntries(loopId, { verify: true });
      assert.deepEqual(hot, cold);
      assert.deepEqual(verified, cold);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects a missing, duplicated, swapped or tampered segment", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "corruption-matrix";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 65 }, (_, index) =>
        committedFeedbackRound(index + 1, { loopId })));
      const directory = readDirectory(root, loopId);
      assert.equal(directory.rounds.length, 2);

      const metadataPath = join(loopDir(root, loopId), "metadata.json");
      const writeMetadata = (rounds: string[]): void => {
        writeFileSync(metadataPath, JSON.stringify({
          schemaVersion: 3, loopId, revision: directory.revision + 1,
          rounds, governance: directory.governance,
        }), "utf8");
      };

      // Duplicated reference.
      writeMetadata([directory.rounds[0]!, directory.rounds[0]!]);
      assert.throws(
        () => store.listEntries(loopId),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );

      // Swapped (segment 1 installed at position 0): valid hash, wrong index.
      const segmentOnePath = segmentPath(root, loopId, "rounds", directory.rounds[1]!);
      const segmentOneBytes = readFileSync(segmentOnePath);
      const segmentOneHash = createHash("sha256").update(segmentOneBytes).digest("hex");
      writeFileSync(
        segmentPath(root, loopId, "rounds", segmentOneHash),
        segmentOneBytes,
      );
      // One reference, but it names a segment that declares index 1.
      writeMetadata([segmentOneHash]);
      assert.throws(
        () => store.listEntries(loopId),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "invalid_format",
      );

      // Missing referenced file.
      writeMetadata(directory.rounds);
      unlinkSync(segmentOnePath);
      assert.throws(
        () => store.listEntries(loopId),
        (error: unknown) =>
          error instanceof StorageCorruptionError && error.kind === "segment_missing",
      );

      // Restore a consistent directory, then tamper the bytes (and the
      // fingerprint): a hot read must notice.
      writeFileSync(segmentOnePath, segmentOneBytes);
      writeMetadata(directory.rounds);
      const tampered = segmentPath(root, loopId, "rounds", directory.rounds[0]!);
      writeFileSync(tampered, "{\"format\":1,\"kind\":\"rounds\",\"loopId\":\"x\"}", "utf8");
      assert.throws(
        () => store.listEntries(loopId),
        (error: unknown) =>
          error instanceof StorageCorruptionError &&
          error.kind === "segment_hash_mismatch",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refreshes a warm read after a same-round redo and an event-only round", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "hot-redo";
      const store = new FileLoopStore(root);
      const outputSummary = (): unknown => {
        const entry = store.listEntries(loopId).find((item) =>
          item.task_id === `loop:${loopId}:r1:feedback`);
        const transaction = (entry?.loop_lineage as {
          round_transaction?: { snapshot?: { evaluation?: { output_summary?: unknown } } };
        } | undefined)?.round_transaction;
        return transaction?.snapshot?.evaluation?.output_summary;
      };
      store.appendEntry(committedFeedbackRound(1, {
        loopId, outputSummary: "original",
      }));
      assert.equal(outputSummary(), "original");

      // A same-round redo rewrites the held round's segment in place.
      store.appendEntry(committedFeedbackRound(1, {
        loopId, outputSummary: "redone",
      }));
      assert.equal(outputSummary(), "redone");

      // A rollback directive is an event on its own round document.
      store.appendEntry(committedBacktrackRound(2, loopId, 1));
      const directive = store.listEntries(loopId).find((entry) =>
        entry.task_type === "rollback_directive");
      assert.ok(directive, "the directive is visible on a warm read");

      // An event-only round document (a held-round Operator Assistance
      // record) needs no feedback slot.
      const assistance: VaultEntry = {
        task_id: `loop:${loopId}:r3:assistance:oa-0000000000000000:request`,
        task_type: "operator_assistance_request",
        loop_id: loopId,
        loop_lineage: { round: 3 },
      };
      store.appendEntry(assistance);
      assert.equal(
        store.listEntries(loopId).filter((entry) =>
          entry.task_type === "operator_assistance_request").length,
        1,
      );
      assert.equal(store.readRound(loopId, 3)?.feedback, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("opens a new governance segment at the 65th event", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "governance-boundary";
      const ownerId = `${process.pid}:governance-boundary`;
      const store = new FileLoopStore(root);
      new VaultSessionStateStore(store).save({
        task_id: `loop:${loopId}:session`,
        task_type: "session_state",
        loop_id: loopId,
        loop_lineage: { status: "running", current_round: 1 },
      }, {
        expectedLease: { ownerId, leaseEpoch: 0 },
        expectAbsent: true,
      });
      for (let attempt = 1; attempt <= 65; attempt++) {
        const event = buildEnforcementRejectedEvent({
          loopId,
          branchId: `loop:${loopId}:branch:root`,
          round: 3,
          attempt,
          transactionId: null,
          checkId: "required_command_failed",
          reason: "failed",
          notice: "rejected",
          findingIds: [`f-${attempt}`],
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        assert.equal(
          store.appendGovernanceEvent({
            schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
            loopId,
            event,
          }, { fence: { ownerId, leaseEpoch: 0 } }).status,
          "appended",
        );
      }
      const directory = readDirectory(root, loopId);
      assert.equal(directory.governance.length, 2);
      const events = store.listEntries(loopId)
        .filter((entry) => entry.task_type === "governance_event");
      assert.equal(events.length, 65);
      assert.deepEqual(
        events.map((entry) => entry.event_sequence),
        Array.from({ length: 65 }, (_, index) => index + 1),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("v4.1.7 — the cache is a discardable derivation", () => {
  it("refuses to turn a missing directory into a new loop during offline writes", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(root);
      const loopId = "lost-root";
      store.appendEntry(committedFeedbackRound(1, { loopId }));
      unlinkSync(join(loopDir(root, loopId), "metadata.json"));
      assert.throws(() => store.listEntries(loopId), StorageCorruptionError);
      assert.throws(() => store.appendEntry(committedFeedbackRound(1, { loopId })),
        StorageCorruptionError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates the exact serialized entry before changing the authoritative directory", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(root);
      const loopId = "invalid-serialized";
      store.appendEntry(committedFeedbackRound(1, { loopId }));
      const before = readDirectory(root, loopId);
      const row = committedFeedbackRound(2, { loopId });
      store.listEntries(loopId);
      assert.throws(() => store.appendEntry({
        ...row, toJSON: () => ({ ...row, loop_id: "other" }),
      }), StorageCorruptionError);
      assert.deepEqual(readDirectory(root, loopId), before);
      assert.deepEqual(store.listRoundDocuments(loopId), [1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reuses only a stable directory and re-reads it for verification, replacement or corruption", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "poll-same-root";
      const writer = new FileLoopStore(root);
      const reader = new FileLoopStore(root);
      const cache = reader as unknown as { lastStableDirectory?: object };
      writer.appendEntry(committedFeedbackRound(1, { loopId }));
      const initial = reader.listEntries(loopId);
      const first = cache.lastStableDirectory;
      assert.ok(first);
      assert.deepEqual(reader.listEntries(loopId), initial);
      assert.equal(cache.lastStableDirectory, first);
      assert.deepEqual(reader.listEntries(loopId, { verify: true }), initial);
      assert.notEqual(cache.lastStableDirectory, first);
      const verified = cache.lastStableDirectory;
      writer.appendEntry(committedFeedbackRound(2, { loopId }));
      assert.deepEqual(reader.listRoundDocuments(loopId), [1, 2]);
      assert.notEqual(cache.lastStableDirectory, verified);
      writeFileSync(join(loopDir(root, loopId), "metadata.json"), "{");
      assert.throws(() => reader.listEntries(loopId), StorageCorruptionError);
      assert.equal(cache.lastStableDirectory, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the old prefix after a failed directory replacement and reclaims the unpublished tail", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "replace-failed";
      const store = new FileLoopStore(root);
      store.appendEntry(committedFeedbackRound(1, { loopId }));
      const before = readDirectory(root, loopId);
      const writer = store as unknown as { atomicWrite(path: string, value: unknown): void };
      const write = writer.atomicWrite.bind(store);
      let orphan = "";
      writer.atomicWrite = (path, value) => {
        assert.equal(path, join(loopDir(root, loopId), "metadata.json"));
        const directory = value as ReturnType<typeof readDirectory>;
        orphan = segmentPath(root, loopId, "rounds", directory.rounds[0]!);
        assert.ok(existsSync(orphan));
        throw Object.assign(new Error("locked destination"), { code: "EPERM" });
      };
      assert.throws(() => store.appendEntry(committedFeedbackRound(2, {
        loopId, outputSummary: "unpublished",
      })), { code: "EPERM" });
      assert.deepEqual(readDirectory(root, loopId), before);
      const cold = new FileLoopStore(root);
      for (const reader of [store, cold]) {
        assert.deepEqual(reader.listRoundDocuments(loopId), [1]);
        assert.equal(reader.readRound(loopId, 2), null);
      }
      writer.atomicWrite = write;
      store.appendEntry(committedFeedbackRound(2, { loopId, outputSummary: "published" }));
      assert.equal(readDirectory(root, loopId).revision, before.revision + 1);
      assert.equal(existsSync(orphan), false);
      assert.equal(readdirSync(join(loopDir(root, loopId), "history", "rounds")).length, 1);
      assert.deepEqual(cold.listRoundDocuments(loopId), [1, 2]);
      assert.deepEqual(store.listEntries(loopId), cold.listEntries(loopId, { verify: true }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reconciles a post-rename sync error and never repeats publication or accepts a stale root", () => {
    const root = temporaryDirectory();
    try {
      const store = new FileLoopStore(root);
      const loopId = "uncertain";
      store.appendEntry(committedFeedbackRound(1, { loopId }));
      const writer = store as unknown as { atomicWrite(path: string, value: unknown): void };
      const write = writer.atomicWrite.bind(store);
      let calls = 0;
      writer.atomicWrite = (path, value) => {
        if (++calls === 1) write(path, value);
        throw Object.assign(new Error("uncertain"), { code: "publication_uncertain" });
      };
      store.appendEntry(committedFeedbackRound(2, { loopId }));
      assert.equal(calls, 1);
      assert.deepEqual(new FileLoopStore(root).listRoundDocuments(loopId), [1, 2]);
      assert.throws(() => store.appendEntry(committedFeedbackRound(3, { loopId })), /uncertain/);
      assert.equal(calls, 2);
      assert.deepEqual(store.listRoundDocuments(loopId), [1, 2]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rechecks a cached partial tail when the directory makes it an interior segment", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "short-tail";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 65 }, (_, i) =>
        committedFeedbackRound(i + 1, { loopId })));
      const metadata = join(loopDir(root, loopId), "metadata.json");
      const directory = readDirectory(root, loopId);
      const first = segmentPath(root, loopId, "rounds", directory.rounds[0]!);
      const segment = JSON.parse(readFileSync(first, "utf8"));
      segment.documents.pop();
      const bytes = JSON.stringify(segment);
      const hash = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(segmentPath(root, loopId, "rounds", hash), bytes);
      writeFileSync(metadata, JSON.stringify({ ...directory, rounds: [hash] }));
      assert.equal(store.listEntries(loopId).length, 63);
      directory.rounds[0] = hash;
      writeFileSync(metadata, JSON.stringify(directory));
      for (const reader of [store, new FileLoopStore(root)]) {
        assert.throws(() => reader.listEntries(loopId), /non-last segment needs 64/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cannot mutate decoded history across requests or retain superseded tails", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "immutable-facts";
      const store = new FileLoopStore(root);
      for (let i = 1; i <= 5; i++) store.appendEntry(committedFeedbackRound(i, { loopId }));
      const cache = (store as unknown as { segmentCache: { size: number } }).segmentCache;
      assert.equal(cache.size, 1);
      const first = loadCommittedHistory(store, loopId).rounds[0]!;
      assert.throws(() => first.compiled!.planConstraints.push("injected"), TypeError);
      assert.throws(() => first.observationDelta.pop(), TypeError);
      const second = loadCommittedHistory(store, loopId).rounds[0]!;
      assert.ok(!second.compiled!.planConstraints.includes("injected"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("dropping every cached segment changes no projection", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "cache-equivalence";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 5 }, (_, index) =>
        committedFeedbackRound(index + 1, {
          loopId,
          memoryPatch: {
            upsert: [{ id: "plan", text: `v${index}` }],
          },
        })));
      const projection = (current: FileLoopStore) => {
        const history = buildCommittedHistory(current.listEntries(loopId));
        return {
          entries: current.listEntries(loopId),
          explain: buildExplain(loopId, history),
          audit: buildAudit(loopId, history),
          metrics: derivePolicyMetrics(loopId, history),
          fold: deriveLoopMemory(history, 6),
        };
      };
      const warm = projection(store);
      const cold = projection(new FileLoopStore(root));
      assert.deepEqual(cold, warm);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
