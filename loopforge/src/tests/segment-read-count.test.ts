/** v4.1.7 — the read budget is pinned by counting the actual fs calls:
 *  a warm history read touches no segment body, every history window reads
 *  the directory once, and an ordinary commit publishes one segment plus one
 *  directory. */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileLoopStore } from "../loop-store.js";
import { committedFeedbackRound } from "./_helpers.js";

const require = createRequire(import.meta.url);
const nodeFs = require("node:fs") as typeof import("node:fs");

interface Counters {
  segmentReads: number;
  metadataReads: number;
  sessionReads: number;
  segmentLinks: number;
  metadataRenames: number;
}

let counters: Counters = emptyCounters();
let restore: (() => void) | null = null;

function emptyCounters(): Counters {
  return {
    segmentReads: 0,
    metadataReads: 0,
    sessionReads: 0,
    segmentLinks: 0,
    metadataRenames: 0,
  };
}

function isSegment(path: string): boolean {
  return /[\\/]history[\\/]/.test(path);
}

function installCounters(): void {
  const originalRead = nodeFs.readFileSync as (...args: unknown[]) => unknown;
  const originalLink = nodeFs.linkSync as (...args: unknown[]) => unknown;
  const originalRename = nodeFs.renameSync as (...args: unknown[]) => unknown;
  nodeFs.readFileSync = ((path: string, options?: unknown) => {
    const name = String(path);
    if (isSegment(name)) counters.segmentReads++;
    if (name.endsWith("metadata.json")) counters.metadataReads++;
    if (name.endsWith("session.json")) counters.sessionReads++;
    return originalRead(path, options);
  }) as typeof nodeFs.readFileSync;
  nodeFs.linkSync = ((from: string, to: string) => {
    if (isSegment(String(to))) counters.segmentLinks++;
    return originalLink(from, to);
  }) as typeof nodeFs.linkSync;
  nodeFs.renameSync = ((from: string, to: string) => {
    if (String(to).endsWith("metadata.json")) counters.metadataRenames++;
    return originalRename(from, to);
  }) as typeof nodeFs.renameSync;
  syncBuiltinESMExports();
  counters = emptyCounters();
  restore = () => {
    nodeFs.readFileSync = originalRead as unknown as typeof nodeFs.readFileSync;
    nodeFs.linkSync = originalLink as unknown as typeof nodeFs.linkSync;
    nodeFs.renameSync = originalRename as unknown as typeof nodeFs.renameSync;
    syncBuiltinESMExports();
    restore = null;
  };
}

afterEach(() => {
  restore?.();
});

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "loopforge-read-count-"));
}

describe("segment read and write counts", () => {
  it("a warm history read reads zero segment bodies and one directory", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "warm-read";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 65 }, (_, index) =>
        committedFeedbackRound(index + 1, { loopId })));
      installCounters();
      const entries = store.listEntries(loopId);
      assert.equal(entries.length, 65);
      assert.equal(counters.segmentReads, 0, "no segment body read when warm");
      assert.equal(counters.metadataReads, 1, "one directory read per window");
      assert.equal(counters.sessionReads, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a cold read reads each referenced segment exactly once", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "cold-read";
      const writer = new FileLoopStore(root);
      writer.appendEntries(Array.from({ length: 65 }, (_, index) =>
        committedFeedbackRound(index + 1, { loopId })));
      installCounters();
      const cold = new FileLoopStore(root);
      cold.listEntries(loopId);
      assert.equal(counters.segmentReads, 2);
      assert.equal(counters.metadataReads, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a verification read bypasses the warm cache", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "verify-read";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 65 }, (_, index) =>
        committedFeedbackRound(index + 1, { loopId })));
      store.listEntries(loopId);
      installCounters();
      store.listEntries(loopId, { verify: true });
      assert.equal(counters.segmentReads, 2);
      assert.equal(counters.metadataReads, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an ordinary commit writes one segment and one directory", () => {
    const root = temporaryDirectory();
    try {
      const loopId = "commit-write";
      const store = new FileLoopStore(root);
      store.appendEntries(Array.from({ length: 65 }, (_, index) =>
        committedFeedbackRound(index + 1, { loopId })));
      store.listEntries(loopId); // warm
      installCounters();
      store.appendEntry(committedFeedbackRound(66, { loopId }));
      assert.equal(counters.segmentLinks, 1, "one immutable segment published");
      assert.equal(counters.metadataRenames, 1, "one directory publication");
      assert.equal(counters.segmentReads, 0, "the affected segment was cached");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
