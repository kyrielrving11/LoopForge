/** Offline component timings. Direct fixture insertion is confined to a disposable store. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { FileLoopStore } from "../loop-store.js";
import { buildCommittedHistory, loadCommittedHistory } from "../history.js";
import { decodeCommittedRecord, resolveBranchViews } from "../committed-round.js";
import { deriveLoopMemory } from "../loop-memory.js";
import { compileLoop } from "../loop-compiler.js";
import { makeLoopCompileRequest } from "../protocol.js";
import { committedFeedbackRound } from "./_helpers.js";

const root = mkdtempSync(join(tmpdir(), "lf-read-"));
const store = new FileLoopStore(root);
const loopId = "profile";
const task = "Check continuity";
let tally: Record<string, number> = {};
const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const read = fs.readFileSync as (...args: unknown[]) => unknown;
fs.readFileSync = ((...args: unknown[]) => {
  const name = basename(String(args[0]));
  const key = name === "metadata.json" ? "metadata" :
    /^[a-f0-9]{64}\.json$/.test(name) ? "segments" : "other";
  tally[key] = (tally[key] ?? 0) + 1;
  return read(...args);
}) as typeof fs.readFileSync;
syncBuiltinESMExports();
const fixtures: ReturnType<typeof committedFeedbackRound>[] = [];
try {
  for (const n of [100, 1000, 10000]) {
    const offset = fixtures.length;
    while (fixtures.length < n) {
      const i = fixtures.length + 1;
      const entry = committedFeedbackRound(i, { loopId, task, memoryPatch: {
        upsert: [{ id: "progress", text: "step " + i }],
      } });
      fixtures.push(entry);
    }
    store.appendEntries(fixtures.slice(offset));
    const req = makeLoopCompileRequest({ loop_id: loopId, task, round: n + 1, max_rounds: n + 2 });
    for (let sample = 0; sample <= 5; sample++) {
      tally = {};
      const measure = <T>(key: string, work: () => T) => {
        const start = performance.now();
        const result = work();
        tally[key] = performance.now() - start;
        return result;
      };
      const expected = Math.ceil(n / 64);
      const cold = measure("verifyMs", () =>
        loadCommittedHistory(store, loopId, { verify: true }));
      assert.equal(tally.metadata, 1);
      assert.equal(tally.segments, expected);
      const warm = measure("hotMs", () => loadCommittedHistory(store, loopId));
      assert.equal(tally.metadata, 2);
      assert.equal(tally.segments, expected, "hot read must not open any segment");
      assert.equal(warm.rounds.length, n);
      assert.deepEqual(warm.entries, cold.entries);
      const rows = warm.entries;
      assert.equal(rows.length, n);
      const history = measure("buildMs", () => buildCommittedHistory(rows));
      assert.equal(history.rounds.length, n);
      const result = measure("compileMs", () => compileLoop(req, null, {}, history));
      assert.ok(result.prompt.includes("step " + n));
      const decoded = measure("decodeMs", () => rows.map(entry => decodeCommittedRecord(entry)!));
      const branch = measure("branchMs", () => resolveBranchViews(decoded));
      assert.equal(branch.rounds.length, n);
      const memory = measure("foldMs", () => deriveLoopMemory(history, n + 1));
      assert.equal(memory.entries[0].text, "step " + n);
      if (sample) console.log(JSON.stringify({ n, sample, ...tally }));
    }
  }
} finally {
  fs.readFileSync = read as typeof fs.readFileSync;
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
