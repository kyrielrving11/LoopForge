/** Offline, deterministic MCP content byte counts. Run after npm run build.
 *  No host, live command, Vault writes or model calls. */
import assert from "node:assert/strict";
import { CommandEvidenceProvider } from "../evidence-provider.js";
import { applyToolEnvelope } from "../mcp/server.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS, validateToolDispatchInput, validateToolOutput } from "../mcp/tools.js";
import { VERSION } from "../version.js";
import {
  committedFeedbackRound, CountingLoopStore, fixtureEvidencePosture, testCommandProvider,
} from "./_helpers.js";

const loopId = "history-cost";
const provider = new CommandEvidenceProvider({ ...testCommandProvider(), executable: "node" });
const observation = provider.failedObservation("after", 0, "timeout", "deadline");
observation.startedAt = 0;
observation.finishedAt = observation.data.durationMs = 5000;
const dense = { commandId: "verify" };
const sparse = { ...dense, memoryId: "origin" };

async function measure(count: number) {
  const store = new CountingLoopStore();
  const mgr = new SessionManager(store);
  try {
    for (let round = 1; round <= count; round++) {
      store.appendEntry(committedFeedbackRound(round, {
        loopId, decision: "continue", roundEvidence: [observation],
        evidencePosture: fixtureEvidencePosture(round, {
          commands: [{ ...dense, status: "timeout", exitCode: null, required: false, entrypointChanged: null }],
        }),
        ...(round === 1 ? { memoryPatch: { upsert: [{ id: "origin", text: "First decision" }] } } : {}),
      }));
    }
    async function bytes(name: "loopforge_replay" | "loopforge_status",
      options: Record<string, unknown>, expected: number[]) {
      const replay = name === "loopforge_replay";
      const args = { loopId, ...(!replay && { view: "explain" }), ...options };
      store.resetListEntries();
      validateToolDispatchInput(name, args);
      const response = applyToolEnvelope(await TOOL_HANDLERS[name](mgr, args));
      validateToolOutput(name, response);
      assert.equal(response.ok, true);
      assert.equal(store.countListEntries(loopId), 1);
      const rows = (replay ? response.timeline : response.rounds) as { round: number }[];
      assert.deepEqual(rows.map(row => row.round), expected);
      return Buffer.byteLength(JSON.stringify(response), "utf8");
    }
    const positions = Array.from({ length: count }, (_, i) => i + 1);
    const result = {
      rounds: count,
      replayDense: await bytes("loopforge_replay", { filter: dense }, positions.slice(-10)),
      replaySparse: await bytes("loopforge_replay", { filter: sparse }, [1]),
      explainDense: await bytes("loopforge_status", { filter: dense }, positions),
      explainSparse: await bytes("loopforge_status", { filter: sparse }, [1]),
      explainRound: await bytes("loopforge_status", { filter: dense, round: 1 }, [1]),
      explainMiss: await bytes("loopforge_status", { filter: { memoryId: "absent" } }, []),
    };
    assert.equal(store.sessions.size, 0);
    assert.equal(store.entries.length, count);
    return result;
  } finally { mgr.close(); }
}

const samples = [];
for (const count of [10, 100, 1000]) samples.push(await measure(count));
console.log(JSON.stringify({ version: VERSION, unit: "MCP text UTF-8 bytes", samples }, null, 2));
