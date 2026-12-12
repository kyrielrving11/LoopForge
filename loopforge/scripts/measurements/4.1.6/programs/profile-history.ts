/** Offline component timings. Direct fixture insertion is confined to a disposable store. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { FileLoopStore } from "../loop-store.js";
import { buildCommittedHistory } from "../history.js";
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
const probe = store as unknown as { readJson(path: string): unknown };
const read = probe.readJson.bind(store);
let reuse = false;
let metadata: unknown;
probe.readJson = path => {
  const key = basename(path) === "metadata.json" ? "metadata" : "other";
  if (reuse && key === "metadata" && metadata !== undefined) return metadata;
  const t = performance.now();
  try {
    const value = read(path);
    if (reuse && key === "metadata") metadata = value;
    return value;
  }
  finally {
    tally[key] = (tally[key] ?? 0) + 1;
    tally[key + "Ms"] = (tally[key + "Ms"] ?? 0) + performance.now() - t;
  }
};
const fixtures: ReturnType<typeof committedFeedbackRound>[] = [];
try {
  for (const n of [100, 1000, 10000]) {
    while (fixtures.length < n) {
      const i = fixtures.length + 1;
      const entry = committedFeedbackRound(i, { loopId, task, memoryPatch: {
        upsert: [{ id: "progress", text: "step " + i }],
      } });
      if (n <= 1000) store.appendEntry(entry);
      fixtures.push(entry);
    }
    const req = makeLoopCompileRequest({ loop_id: loopId, task, round: n + 1, max_rounds: n + 2 });
    for (let sample = 0; sample <= 5; sample++) {
      tally = {};
      const measure = <T>(key: string, work: () => T) => {
        const start = performance.now();
        const result = work();
        tally[key] = performance.now() - start;
        return result;
      };
      const scan = (once: boolean) => {
        reuse = once;
        metadata = undefined;
        tally = {};
        const result = measure("listMs", () => store.listEntries(loopId));
        return { result, timing: tally };
      };
      let rows: typeof fixtures = fixtures;
      if (n <= 1000) {
        // Paired, alternating order on immutable fixtures. Never used by the runtime.
        const a = scan(sample % 2 === 0);
        const b = scan(sample % 2 !== 0);
        const [baseline, once] = sample % 2 === 0 ? [b, a] : [a, b];
        assert.deepEqual(once.result, baseline.result);
        assert.equal(once.timing.metadata, 1);
        rows = baseline.result;
        tally = { ...baseline.timing, singleReadListMs: once.timing.listMs };
      }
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
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
