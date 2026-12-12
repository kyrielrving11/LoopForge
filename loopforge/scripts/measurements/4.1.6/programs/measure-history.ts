/** Serial SessionManager benchmark with evidence providers disabled.
 * FileLoopStore retains its normal locking and automatic checkpoint attempts. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { getPolicy } from "../policy.js";
import { FileLoopStore } from "../loop-store.js";
import { SessionManager } from "../mcp/session.js";
import { MemoryLoopStore } from "./_helpers.js";

const count = Number(process.argv[2] ?? 10000);
const backend = process.argv[3] ?? "memory";
assert.ok(Number.isSafeInteger(count) && count > 0 && ["memory", "file"].includes(backend));
const original = process.cwd();
const root = mkdtempSync(join(tmpdir(), "lf-history-"));
process.chdir(root);
const policy = getPolicy();
policy.evidence = { ...policy.evidence, providers: [], commands: [] };
policy.state_file.enabled = false;
const store = backend === "memory" ? new MemoryLoopStore() : new FileLoopStore(join(root, ".loopforge"));
const loopId = "scale";
const task = "Keep the original round-trip requirement";
let reads = 0, entries = 0, readMs = 0;
const list = store.listEntries.bind(store);
store.listEntries = (...args) => {
  const start = performance.now();
  const rows = list(...args);
  readMs += performance.now() - start;
  reads++;
  entries += rows.length;
  return rows;
};
const manager = new SessionManager(store);
try {
  let held = await manager.create({ task, loopId, maxRounds: count + 1 });
  const started = performance.now();
  let times: number[] = [];
  let bytes = 0;
  reads = entries = readMs = 0;
  for (let i = 1; i <= count; i++) {
    assert.equal(held.round, i);
    assert.ok(held.prompt?.includes(task));
    const start = performance.now();
    held = await manager.advance(held.submissionHandle!, "", {
      outcome: "partial", should_continue: true, output_summary: "fixed workload",
      next_context: i % 25 ? "same_invocation" : "fresh_invocation",
      memory_patch: { upsert: [{ id: "position", text: "Iteration " + i }] },
    });
    times.push(performance.now() - start);
    assert.equal(held.round, i + 1, JSON.stringify(held.submissionError));
    assert.ok(held.prompt?.includes("Iteration " + i));
    const doc = store.readRound(loopId, i);
    assert.ok(doc?.feedback);
    bytes += Buffer.byteLength(JSON.stringify(doc));
    if (i === 10 || i === 100 || i % 500 === 0 || i === count) {
      times.sort((a, b) => a - b);
      const { heapUsed, rss } = process.memoryUsage();
      console.log(JSON.stringify({ backend, i, n: times.length, elapsedMs: Math.round(performance.now() - started),
        medianMs: times[Math.ceil(times.length * .5) - 1], p95Ms: times[Math.ceil(times.length * .95) - 1],
        reads, entries, readMs, heapUsed, rss, bytes, promptBytes: Buffer.byteLength(held.prompt!) }));
      times = [];
      reads = entries = readMs = 0;
    }
  }
  assert.equal(store.listRoundSequences(loopId).length, count);
  assert.equal(manager.get(held.sessionId)?.operatorAcceptance?.task, task);
} finally {
  manager.close();
  process.chdir(original);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
