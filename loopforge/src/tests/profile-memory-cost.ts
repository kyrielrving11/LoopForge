/** Compare one fold with the policy metrics used by single-session status. */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { buildCommittedHistory } from "../history.js";
import { deriveLoopMemory } from "../loop-memory.js";
import { derivePolicyMetrics } from "../policy-metrics.js";
import { committedFeedbackRound } from "./_helpers.js";

const loopId = "replay-cost";
for (const kind of ["single", "full", "dream"]) {
  const full = kind === "full";
  const entries = Array.from({length: 1000}, (_, offset) => {
    const i = offset + 1;
    const text = (prefix: string) => prefix.padEnd(full ? 1000 : 12, "x");
    return committedFeedbackRound(i, {
      loopId, memoryPatch: {upsert: [
        { id: "now", text: text("step" + i) },
        ...(!offset && full ? Array.from({length: 11}, (_, j) => ({id: "m" + j, text: text("base" + j)})) : []),
      ]},
      dreams: kind === "dream" ? [{upsert:[{id:"now",text:text("dream" + i)}]}] : [],
    });
  });
  for (const n of [20, 100, 250, 500, 1000]) {
    if (kind === "dream" && n > 500) break;
    const history = buildCommittedHistory(entries.slice(0,n));
    assert.equal(history.rounds.length, n);
    const samples = Array.from({length: 5}, () => {
      const t = performance.now();
      const view = deriveLoopMemory(history,n + 1);
      const elapsed = performance.now() - t;
      assert.equal(view.chars,full ? 12000 : 12);
      return elapsed;
    });
    const costs = Array.from({ length: 6 }, () => {
      const start = performance.now();
      const metrics = derivePolicyMetrics(loopId,history);
      const elapsed = performance.now() - start;
      assert.ok(metrics.loopMemory);
      assert.equal(metrics.loopMemory.evaluationPatches,n);
      assert.equal(metrics.loopMemory.dreamPatches,kind === "dream" ? n : 0);
      return elapsed;
    }).slice(1).sort((a,b) => a-b);
    if (n !== 20) console.log(JSON.stringify({kind,n,foldMedianMs:samples.sort((a,b)=>a-b)[2],
      metricsMs: costs[2], metricsSamplesMs: costs}));
  }
}
