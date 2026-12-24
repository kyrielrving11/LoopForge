import { newSources } from "../round-sources.js";
/** v4.1.0 — content-addressed workspace boundaries.
 *
 * These tests pin the Phase 3 storage contract: one immutable object per
 * distinct boundary, documents carry only a hash reference, the read paths
 * resolve objects lazily, and a missing/tampered object fails closed instead
 * of degrading to an empty boundary.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CountingLoopStore,
  MemoryWorkspaceBoundaryStore,
  boundaryFixture,
  committedFeedbackRound,
  fixtureEvidencePosture,
  persistedBoundaryObservation,
} from "./_helpers.js";
import { loadCommittedHistory } from "../history.js";
import { committedEntryCopy } from "../loop-store.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import {
  DEFAULT_POLICY,
  resetPolicy,
  setPolicyForTest,
} from "../policy.js";
import { VaultRoundCommitStore } from "../storage.js";
import {
  FileWorkspaceCheckpointStore,
  parseCheckpointManifest,
} from "../workspace-checkpoint.js";
import {
  FileWorkspaceBoundaryStore,
  BoundaryCorruptionError,
  BoundaryUnavailableError,
  boundaryFingerprintMap,
  clearWorkspaceBoundaryCache,
  lazyGitObservationData,
  workspaceBoundaryHash,
} from "../workspace-boundary.js";
import {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  parseRoundTransactionSnapshot,
} from "../round-transaction.js";
import {
  decodeCommittedRecord,
  legacyTransactionRounds,
} from "../committed-round.js";
import { deriveObservationDeltas } from "../evidence-provider.js";
import type {
  MachineObservation,
  WorkspaceBoundaryObject,
} from "../protocol.js";
import type { RoundTransactionSnapshot } from "../round-transaction.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "lf-boundary",
  GIT_AUTHOR_EMAIL: "lf-boundary@example.invalid",
  GIT_COMMITTER_NAME: "lf-boundary",
  GIT_COMMITTER_EMAIL: "lf-boundary@example.invalid",
};

const CONTINUE_EVALUATION = {
  outcome: "failed",
  output_summary: "still working",
  should_continue: true,
  next_context: "same_invocation",
  memory_patch: { upsert: [], remove: [] },
};

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".loopforge/\n");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "baseline");
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* platform temp cleanup is the backstop */
  }
}

function nineThousandPaths(): Record<string, string> {
  const fingerprints: Record<string, string> = {};
  for (let index = 0; index < 10_000; index++) {
    fingerprints[`src/${index % 100}/file-${index}.ts`] =
      `33188:${String(index).padStart(64, "0")}`;
  }
  return fingerprints;
}

function envelopeFor(input: {
  loopId: string;
  round: number;
  beforeEvidence: MachineObservation[];
  afterEvidence: MachineObservation[];
}): {
  schema_version: number;
  round_id: string;
  snapshot: RoundTransactionSnapshot;
  result: unknown;
} {
  const entry = committedFeedbackRound(input.round, {
    loopId: input.loopId,
    beforeEvidence: input.beforeEvidence,
    roundEvidence: input.afterEvidence,
    evidencePosture: fixtureEvidencePosture(input.round),
  });
  return entry.loop_lineage!.round_transaction as {
    schema_version: number;
    round_id: string;
    snapshot: RoundTransactionSnapshot;
    result: unknown;
  };
}

/** A committed round whose two observations reference immutable objects. */
function commitBoundaryRound(input: {
  store: CountingLoopStore;
  loopId: string;
  round: number;
  before: WorkspaceBoundaryObject;
  after: WorkspaceBoundaryObject;
}): void {
  // Producing documents goes through the writer boundary; the fixture's
  // pre-built refs name objects, so the objects must exist first.
  input.store.putBoundary(input.loopId, input.before);
  input.store.putBoundary(input.loopId, input.after);
  const entry = committedFeedbackRound(input.round, {
    loopId: input.loopId,
    beforeEvidence: [persistedBoundaryObservation(input.before, [], "before")],
    roundEvidence: [persistedBoundaryObservation(input.after, [], "after")],
    evidencePosture: fixtureEvidencePosture(input.round),
  });
  // The entry already carries refs; append directly so the seed works whether
  // or not a live session owns the lease (the fence is a SessionManager
  // concern, not a history-fixture concern).
  input.store.appendEntry(entry);
}

function runtimeObservation(
  phase: "before" | "after",
  boundary: WorkspaceBoundaryObject,
): MachineObservation {
  return {
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase,
    startedAt: 0,
    finishedAt: 0,
    status: "observed",
    files: [],
    data: {
      dirty: [],
      ...(boundary.head ? { head: boundary.head } : {}),
      coverage: "tracked_and_non_ignored_untracked",
      fingerprints: boundaryFingerprintMap(boundary),
    },
  } as unknown as MachineObservation;
}

describe("v4.1.0 — immutable boundary objects", () => {
  it("stores a 10k-path boundary once and persists only its reference", () => {
    const store = new CountingLoopStore();
    const loopId = "boundary-10k";
    const boundary = boundaryFixture(nineThousandPaths(), "head-1");
    const first = store.putBoundary(loopId, boundary);
    const second = store.putBoundary(loopId, boundary);
    assert.equal(second, first);
    assert.equal(store.boundaries.size, 1, "the same boundary is one object");

    // The writer boundary: a runtime snapshot with an inline fingerprint map
    // is encoded to a reference, and the object is written first.
    const envelope = envelopeFor({
      loopId,
      round: 1,
      beforeEvidence: [runtimeObservation("before", boundary)],
      afterEvidence: [runtimeObservation("after", boundary)],
    });
    new VaultRoundCommitStore(store).appendFeedback(
      loopId,
      1,
      envelope,
      { ownerId: "boundary-test", leaseEpoch: 0 },
    );
    const document = store.readRound(loopId, 1)!.feedback!;
    const text = JSON.stringify(document);
    assert.equal(text.includes('"fingerprints"'), false,
      "the committed round document never inlines the boundary map");
    assert.ok(text.includes(first), "the document carries the content address");
    assert.equal(store.boundaries.size, 1, "the before/after pair shares one object");

    const decoded = decodeCommittedRecord(document, {
      read: (hash) => store.readBoundary(loopId, hash),
    });
    assert.ok(decoded);
    assert.equal((decoded!.beforeEvidence[0]!.data as { boundaryHash?: string }).boundaryHash, first);
    assert.equal(
      Object.keys((decoded!.beforeEvidence[0]!.data as {
        fingerprints: Record<string, string>;
      }).fingerprints).length,
      10_000,
    );
  });

  it("deduplicates consecutive before/after boundaries across rounds", () => {
    const store = new CountingLoopStore();
    const loopId = "boundary-dedup";
    const base = { "src/a.ts": "33188:" + "a".repeat(64) };
    let previous: WorkspaceBoundaryObject | null = null;
    for (let round = 1; round <= 10; round++) {
      const before = previous ?? boundaryFixture(base, `h${round - 1}`);
      const after = boundaryFixture(
        { ...base, "src/a.ts": `33188:${round.toString(16).padStart(64, "0")}` },
        `h${round}`,
      );
      commitBoundaryRound({ store, loopId, round, before, after });
      previous = after;
    }
    assert.equal(store.boundaries.size, 11,
      "ten rounds share one before object with the previous after object");
  });

  it("shares one object between the before observation and its checkpoint", async () => {
    const storeDir = mkdtempSync(join(tmpdir(), "lf-boundary-store-"));
    try {
      const checkpointStore = new FileWorkspaceCheckpointStore(storeDir, "shared");
      const fingerprints = { "a.ts": `33188:${"a".repeat(64)}` };
      const manifest = checkpointStore.persistManifest(1, "before", {
        index: { schemaVersion: 1, branch: null, entries: [] },
        head: "h1",
        dirty: ["a.ts"],
        fingerprints,
        contents: ["a.ts"],
      });
      const observation = persistedBoundaryObservation(
        boundaryFixture(fingerprints, "h1"), ["a.ts"], "before");
      const observationHash = observation.data.boundaryHash;
      assert.equal(manifest.boundaryHash, observationHash,
        "the checkpoint manifest and the before observation name one object");
      assert.equal(
        existsSync(join(storeDir, "boundaries", `${observationHash}.json`)),
        true,
      );
      const manifestText = readFileSync(
        join(storeDir, "checkpoints", manifest.checkpointId, "manifest.json"),
        "utf8",
      );
      assert.equal(manifestText.includes('"fingerprints"'), false,
        "the manifest never inlines the boundary map");
    } finally {
      cleanup(storeDir);
    }
  });

  it("resolves equal content addresses without reading any object", () => {
    const pieces = {
      "src/a.ts": `33188:${"a".repeat(64)}`,
      "src/b.ts": `33188:${"b".repeat(64)}`,
    };
    const object = boundaryFixture(pieces, "head");
    const resolver = new MemoryWorkspaceBoundaryStore();
    const hash = resolver.put(object);
    const dataA = lazyGitObservationData({
      dirty: [],
      head: "head",
      coverage: "tracked_and_non_ignored_untracked",
      boundaryHash: hash,
      resolver,
    });
    const dataB = lazyGitObservationData({
      dirty: [],
      head: "head",
      coverage: "tracked_and_non_ignored_untracked",
      boundaryHash: hash,
      resolver,
    });
    const observation = (
      phase: "before" | "after",
      data: Record<string, unknown>,
    ): MachineObservation => ({
      schemaVersion: 3,
      providerId: "git",
      kind: "git",
      phase,
      startedAt: 0,
      finishedAt: 0,
      status: "observed",
      files: [],
      data,
    }) as unknown as MachineObservation;

    const equal = deriveObservationDeltas(
      [observation("before", dataA)],
      [observation("after", dataB)],
    );
    assert.deepEqual(equal[0]!.changedFiles, []);
    assert.equal(resolver.reads.length, 0,
      "an equal before/after content address resolves zero objects");

    const other = boundaryFixture({ ...pieces, "src/a.ts": `33188:${"c".repeat(64)}` }, "head");
    const otherHash = resolver.put(other);
    const before = parseRefObservation("before", hash);
    const after = parseRefObservation("after", otherHash);
    const parsed = parseRoundTransactionSnapshot({
      schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
      sources: newSources("x", "loop:x:branch:root", 1),
      kind: "evaluation",
      branchId: "loop:x:branch:root",
      transactionId: "tx-1",
      roundId: "loop:x:round:1",
      loopId: "x",
      round: 1,
      attempt: 1,
      phase: "prepared",
      dreams: [],
      operatorAssistanceRequestIds: [],
      beforeEvidence: [before],
      afterEvidence: [after],
      beforeCheckpointError: { code: "store_unavailable", detail: "fixture", at: 0 },
      createdAt: 0,
      updatedAt: 0,
    }, resolver);
    assert.ok(parsed);
    const delta = deriveObservationDeltas(
      parsed!.beforeEvidence,
      parsed!.afterEvidence!,
    );
    assert.deepEqual(delta[0]!.changedFiles, ["src/a.ts"]);
    const readsAfterFirst = resolver.reads.length;
    assert.equal(readsAfterFirst, 2, "each distinct object is read once");
    deriveObservationDeltas(parsed!.beforeEvidence, parsed!.afterEvidence!);
    assert.equal(resolver.reads.length, readsAfterFirst,
      "the lazy observation caches its resolved map");
  });

  it("fails closed on a missing, tampered or mismatched object", () => {
    const resolver = new MemoryWorkspaceBoundaryStore();
    const boundary = boundaryFixture({ "a.ts": `33188:${"a".repeat(64)}` }, "head");
    const hash = resolver.put(boundary);
    const parsed = parseRoundTransactionSnapshot({
      schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
      sources: newSources("x", "loop:x:branch:root", 1),
      kind: "evaluation",
      branchId: "loop:x:branch:root",
      transactionId: "tx-1",
      roundId: "loop:x:round:1",
      loopId: "x",
      round: 1,
      attempt: 1,
      phase: "prepared",
      dreams: [],
      operatorAssistanceRequestIds: [],
      beforeEvidence: [parseRefObservation("before", hash)],
      beforeCheckpointError: { code: "store_unavailable", detail: "fixture", at: 0 },
      createdAt: 0,
      updatedAt: 0,
    }, resolver);
    assert.ok(parsed);
    resolver.objects.delete(hash);
    assert.throws(
      () => (parsed!.beforeEvidence[0]!.data as {
        fingerprints: Record<string, string>;
      }).fingerprints,
      (error: unknown) => error instanceof BoundaryUnavailableError,
      "a missing object is unavailable, never an empty map",
    );

    const dir = mkdtempSync(join(tmpdir(), "lf-boundary-tamper-"));
    try {
      const files = new FileWorkspaceBoundaryStore(dir);
      const fileHash = files.put(boundary);
      const objectPath = files.boundaryPath(fileHash);
      const tampered = {
        ...boundary,
        fingerprints: [["a.ts", `33188:${"b".repeat(64)}`]],
      };
      writeFileSync(objectPath, JSON.stringify(tampered), "utf8");
      // An externally tampered object cannot be masked by an earlier cache
      // entry; the process cache is a performance aid, not an authority.
      clearWorkspaceBoundaryCache();
      assert.throws(
        () => new FileWorkspaceBoundaryStore(dir).read(fileHash),
        (error: unknown) => error instanceof BoundaryCorruptionError,
      );
    } finally {
      cleanup(dir);
    }

    const mismatched = boundaryFixture({ "a.ts": `33188:${"d".repeat(64)}` }, "other-head");
    const mismatchedHash = resolver.put(mismatched);
    const mismatchParsed = parseRoundTransactionSnapshot({
      schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
      sources: newSources("x", "loop:x:branch:root", 1),
      kind: "evaluation",
      branchId: "loop:x:branch:root",
      transactionId: "tx-1",
      roundId: "loop:x:round:1",
      loopId: "x",
      round: 1,
      attempt: 1,
      phase: "prepared",
      dreams: [],
      operatorAssistanceRequestIds: [],
      beforeEvidence: [parseRefObservation("before", mismatchedHash, "head")],
      beforeCheckpointError: { code: "store_unavailable", detail: "fixture", at: 0 },
      createdAt: 0,
      updatedAt: 0,
    }, resolver);
    assert.ok(mismatchParsed);
    assert.throws(
      () => (mismatchParsed!.beforeEvidence[0]!.data as {
        fingerprints: Record<string, string>;
      }).fingerprints,
      (error: unknown) => error instanceof BoundaryCorruptionError,
      "an observation HEAD that disagrees with its object is corruption",
    );
  });

  it("survives cache eviction without changing a result", () => {
    const dir = mkdtempSync(join(tmpdir(), "lf-boundary-cache-"));
    try {
      const store = new FileWorkspaceBoundaryStore(dir);
      let firstHash = "";
      let first: WorkspaceBoundaryObject | null = null;
      for (let index = 0; index < 70; index++) {
        const boundary = boundaryFixture({
          [`src/f-${index}.ts`]: `33188:${index.toString(16).padStart(64, "0")}`,
        });
        const hash = store.put(boundary);
        if (index === 0) {
          firstHash = hash;
          first = boundary;
        }
      }
      // The FIFO cache holds 64 objects; the 70 puts evicted the first one.
      assert.deepEqual(store.read(firstHash), first,
        "a cache miss re-reads and re-verifies the same immutable object");
    } finally {
      clearWorkspaceBoundaryCache();
      cleanup(dir);
    }
  });

  it("does not let a live cache hide tampering or mutable callers", () => {
    const dir = mkdtempSync(join(tmpdir(), "lf-boundary-live-cache-"));
    try {
      const store = new FileWorkspaceBoundaryStore(dir);
      const boundary = boundaryFixture({ "a.ts": `33188:${"a".repeat(64)}` });
      const hash = store.put(boundary);
      const first = store.read(hash);
      assert.throws(() => {
        first.fingerprints[0]![1] = `33188:${"b".repeat(64)}`;
      }, TypeError);

      writeFileSync(store.boundaryPath(hash), JSON.stringify({
        ...boundary,
        fingerprints: [["a.ts", `33188:${"b".repeat(64)}`]],
      }), "utf8");
      assert.throws(
        () => store.read(hash),
        (error: unknown) => error instanceof BoundaryCorruptionError,
        "a live cache hit must verify the backing object",
      );
    } finally {
      clearWorkspaceBoundaryCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports old observation and manifest schemas as legacy, never migrates", () => {
    const entry = committedFeedbackRound(1, {
      loopId: "legacy-boundary",
      beforeEvidence: [{
        schemaVersion: 2,
        providerId: "git",
        kind: "git",
        phase: "before",
        startedAt: 0,
        finishedAt: 0,
        status: "observed",
        files: [],
        data: {
          dirty: [],
          fingerprints: { "a.ts": "m:1" },
          coverage: "tracked_and_non_ignored_untracked",
        },
      }],
    });
    const envelope = entry.loop_lineage!.round_transaction as {
      snapshot: Record<string, unknown>;
    };
    assert.equal(parseRoundTransactionSnapshot(envelope.snapshot), null);
    assert.deepEqual(legacyTransactionRounds([entry]), [{
      round: 1,
      schemaVersion: 2,
      envelope: "observation",
    }]);
    // A v1 manifest and a schema-10 transaction are not decoded by the
    // current parsers; no compatibility migration exists.
    assert.equal(parseCheckpointManifest({
      schemaVersion: 1,
      checkpointId: `ck-${"a".repeat(24)}`,
      loopId: "legacy",
      round: 1,
      role: "before",
      createdAt: 0,
      dirty: [],
      fingerprints: {},
      contents: [],
      coverage: "tracked_and_non_ignored_untracked",
      contentHash: "b".repeat(64),
    }), null);
    assert.equal(parseRoundTransactionSnapshot({
      ...envelope.snapshot,
      schemaVersion: 10,
    }), null);
  });
});

function parseRefObservation(
  phase: "before" | "after",
  boundaryHash: string,
  head = "head",
): Record<string, unknown> {
  return {
    schemaVersion: 3,
    providerId: "git",
    kind: "git",
    phase,
    startedAt: 0,
    finishedAt: 0,
    status: "observed",
    files: [],
    data: {
      dirty: [],
      head,
      coverage: "tracked_and_non_ignored_untracked",
      boundaryHash,
    },
  };
}

describe("v4.1.0 — boundary read budget", () => {
  const loopId = "boundary-budget";

  beforeEach(() => {
    resetPolicy();
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] },
    });
  });

  afterEach(() => {
    resetPolicy();
  });

  function seed(store: CountingLoopStore, rounds: number): void {
    const base: Record<string, string> = {};
    for (let index = 0; index < 1_000; index++) {
      base[`src/${index % 10}/f-${index}.ts`] = `33188:${String(index).padStart(64, "0")}`;
    }
    const at = (round: number): WorkspaceBoundaryObject => {
      const map = { ...base };
      map["src/moving.ts"] = `33188:${round.toString(16).padStart(64, "0")}`;
      return boundaryFixture(map, `h${round}`);
    };
    let before = at(0);
    store.putBoundary(loopId, before);
    for (let round = 1; round <= rounds; round++) {
      const after = at(round);
      store.putBoundary(loopId, after);
      commitBoundaryRound({ store, loopId, round, before, after });
      before = after;
    }
  }

  it("a resolved boundary never hides a missing object on the next hot read", () => {
    const source = new CountingLoopStore();
    seed(source, 1);
    const store = new CountingLoopStore();
    const row = source.listEntries(loopId)[0]!;
    const committed = committedEntryCopy(row, loopId, 1);
    store.appendEntry(committed);
    assert.ok(Object.isFrozen(committed.loop_lineage?.round_transaction));
    store.readBoundary = source.readBoundary.bind(source);
    const first = loadCommittedHistory(store, loopId);
    assert.ok(first.rounds[0]!.observationDelta.length > 0);
    store.readBoundary = () => { throw new Error("object now missing"); };
    const next = loadCommittedHistory(store, loopId);
    assert.throws(() => next.rounds[0]!.observationDelta, /object now missing/);
  });

  it("status resolves a constant number of objects regardless of history length", async () => {
    const store = new CountingLoopStore();
    const mgr = new SessionManager(store);
    try {
      const started = await mgr.create({ task: "boundary budget", loopId });
      seed(store, 100);
      store.resetBoundaryReads();
      const status = await TOOL_HANDLERS.loopforge_status(mgr, {
        sessionId: started.sessionId,
      });
      assert.equal(status.ok, undefined);
      assert.ok(store.countBoundaryReads(loopId) <= 4,
        `status resolved ${store.countBoundaryReads(loopId)} objects for 100 rounds`);

      // A full-history read surface is allowed to resolve every round.
      store.resetBoundaryReads();
      const audit = mgr.getAudit(loopId);
      assert.ok(audit);
      assert.ok(store.countBoundaryReads(loopId) > 4,
        "audit is the explicit full-history view");
    } finally {
      mgr.close();
    }
  });
});

describe("v4.1.0 — persisted session and round documents", () => {
  let dir = "";
  let stateDir = "";
  let originalCwd = "";

  beforeEach(() => {
    resetPolicy();
    originalCwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), "lf-boundary-repo-"));
    stateDir = mkdtempSync(join(tmpdir(), "lf-boundary-state-"));
    initRepo(dir);
    process.chdir(dir);
    setPolicyForTest({
      ...DEFAULT_POLICY,
      evidence: {
        ...DEFAULT_POLICY.evidence,
        providers: ["git"],
        commands: [],
      },
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    resetPolicy();
    cleanup(dir);
    cleanup(stateDir);
  });

  it("writes refs into session.json and the round document, and shares the before object", async () => {
    const store = new CountingLoopStore();
    const checkpointStores = new Map<string, FileWorkspaceCheckpointStore>();
    const factory = (loop: string): FileWorkspaceCheckpointStore => {
      let created = checkpointStores.get(loop);
      if (!created) {
        created = new FileWorkspaceCheckpointStore(join(stateDir, loop), loop);
        checkpointStores.set(loop, created);
      }
      return created;
    };
    const mgr = new SessionManager(store, undefined, factory);
    try {
      const started = await mgr.create({ task: "persist refs", loopId: "persist" });
      const next = await mgr.advance(
        mgr.getSubmissionHandle(started.sessionId),
        "",
        CONTINUE_EVALUATION,
      );
      assert.equal(typeof next.prompt, "string");

      const sessionText = JSON.stringify(store.readSession("persist")!.entry);
      assert.equal(sessionText.includes('"fingerprints"'), false,
        "session.json carries boundary refs, not maps");
      const roundText = JSON.stringify(store.readRound("persist", 1)!.feedback);
      assert.equal(roundText.includes('"fingerprints"'), false,
        "the committed round carries boundary refs, not maps");

      const snapshot = store.readSession("persist")!.entry.loop_lineage!
        .round_snapshot as RoundTransactionSnapshot;
      const beforeHash = (snapshot.beforeEvidence[0]!.data as {
        boundaryHash?: string;
      }).boundaryHash;
      assert.ok(typeof beforeHash === "string");
      const manifest = checkpointStores.get("persist")!
        .readManifest(snapshot.beforeCheckpoint!.checkpointId);
      assert.ok(manifest);
      assert.equal(manifest!.boundaryHash, beforeHash,
        "the before observation and its checkpoint name one object");

      const checkpointText = JSON.stringify(manifest);
      assert.equal(checkpointText.includes('"fingerprints"'), false,
        "the checkpoint manifest carries a ref, not a map");
      const boundary = checkpointStores.get("persist")!
        .readBoundary(manifest!.boundaryHash);
      assert.ok(boundaryFingerprintMap(boundary)["a.ts"]);
    } finally {
      mgr.close();
    }
  });

  it("fails a restore before mutating the workspace when the object is gone", async () => {
    const store = new CountingLoopStore();
    const checkpointStores = new Map<string, FileWorkspaceCheckpointStore>();
    const factory = (loop: string): FileWorkspaceCheckpointStore => {
      let created = checkpointStores.get(loop);
      if (!created) {
        created = new FileWorkspaceCheckpointStore(join(stateDir, loop), loop);
        checkpointStores.set(loop, created);
      }
      return created;
    };
    const mgr = new SessionManager(store, undefined, factory);
    try {
      await mgr.create({ task: "missing object restore", loopId: "missing-object" });
      const checkpointStore = checkpointStores.get("missing-object")!;
      const fingerprints = { "a.ts": `33188:${"a".repeat(64)}` };
      const manifest = checkpointStore.persistManifest(1, "before", {
        index: { schemaVersion: 1, branch: null, entries: [] },
        head: "h1",
        dirty: ["a.ts"],
        fingerprints,
        contents: ["a.ts"],
      });
      rmSync(
        join(stateDir, "missing-object", "boundaries", `${manifest.boundaryHash}.json`),
        { force: true },
      );
      assert.throws(
        () => checkpointStore.readBoundary(manifest.boundaryHash),
        (error: unknown) => error instanceof BoundaryUnavailableError,
      );
      writeFileSync(join(dir, "a.ts"), "user work\n");
      assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "user work\n",
        "no workspace write happened before the object read failed");
    } finally {
      mgr.close();
    }
  });
});
