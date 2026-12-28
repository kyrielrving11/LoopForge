/** Offline, opt-in projection for the original eight-stage export. Only
 * originals and author submissions are replayed. Never open an old Vault,
 * hydrate commands, read grading files or patch the source documents. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { DEFAULT_POLICY, resetPolicy, setPolicyForTest } from "../policy.js";
import { MemoryLoopStore } from "./_helpers.js";
import type { ReceivedInput, OperatorAcceptance, SelfEvaluation } from "../protocol.js";
import { newSources } from "../round-sources.js";
import { replayLoopMemory } from "../loop-memory.js";
import { loadCommittedHistory } from "../history.js";
import { memoryDisplay } from "../context-delivery.js";

interface Prefix {
  round: number;
  operatorAcceptance: OperatorAcceptance;
  sources: { inputs: ReceivedInput[] };
  evaluation: SelfEvaluation;
  beforeEvidence: unknown[];
  afterEvidence: unknown[];
  dreams: unknown[];
}
interface Document {
  feedback: { loop_lineage: { round_transaction: { snapshot: Prefix } } };
}

const marker = "synthetic-review-only";
const body = "Synthetic sample: compare the next cross-day item.";
const loopId = "offline-prefix";

async function replay(prefixes: Prefix[], mode: "original" | "note" | "marked") {
  const store = new MemoryLoopStore();
  let manager = new SessionManager(store);
  const root = prefixes[0]!.operatorAcceptance;
  assert.ok(!root.criterion_bindings?.length);
  const results = [];
  let edits = 0;
  try {
    const first = await manager.create({ loopId, task: root.task, criteria: root.success_criteria,
      constraints: root.hard_constraints });
    let id = first.sessionId;
    const handle = () => manager.getSubmissionHandle(id)!;
    const held = () => manager.get(id)!.roundSnapshot!;
    const marked = () => manager.getSourceView(loopId, "memory", { section: "revisit" }).items as unknown[];
    const originals: string[] = [];
    for (const [i, previous] of prefixes.entries()) {
      assert.equal(previous.round, i + 1);
      assert.equal(previous.dreams.length + previous.beforeEvidence.length + previous.afterEvidence.length, 0);
      assert.equal(previous.sources.inputs.length, 1);
      const { origin, receivedOrder, ...event } = previous.sources.inputs[0]!;
      assert.equal(receivedOrder, 1);
      const localRef = held().sources.heldId + "/u1";
      if (!i) {
        assert.equal(origin, "unverified_relay");
        assert.ok(event.original === root.task);
      } else {
        assert.equal(origin, "operator");
        assert.ok(event.sourceKey && event.requestId);
        assert.ok(!event.parts && !event.inactiveRequestIds && !event.focusRequestIds);
        const r = await manager.receiveInput(handle(), { sourceKey: event.sourceKey,
          requestId: event.requestId, relation: event.relation, original: event.original });
        assert.equal(r.incoming?.status, "stored");
      }
      originals.push(localRef);
      const directory = manager.getSourceView(loopId, "inputs", { select: "directory" });
      assert.deepEqual((directory.items as ReceivedInput[]).map(item => item.localRef), originals);
      const exact = manager.getSourceView(loopId, "inputs", { select: "read", refs: [localRef] });
      assert.ok((exact.items as ReceivedInput[])[0]!.original === event.original);
      const next = newSources(loopId, held().branchId, i + 2).heldId + "/u1";
      assert.equal(manager.getSourceView(loopId, "inputs", { select: "read", refs: [next] }).error,
        "source_unavailable");
      const preview = manager.getSourceView(loopId, "current", { select: "draft" });
      assert.equal(preview.error, undefined);
      assert.deepEqual(manager.getSourceView(loopId, "history", { select: "compare",
        previous: held().sources.heldId + "/after/0" }).gaps, [{ reason: "previous_unavailable" }]);
      const expected = mode === "marked" && i === 7 ? 1 : 0;
      assert.equal(marked().length, expected);
      const prompt = held().promptArtifact!.renderedPrompt;
      assert.equal(prompt.includes("marked for review"), !!expected);
      assert.ok(!prompt.includes(body));
      const plan = held().promptArtifact!.delivery!;
      const indexed = plan.items.filter(item => item.role === "input" && item.form === "pointer").length;
      // The initial task has its own lookup. Each prior unsegmented operator input is a pointer.
      assert.equal(indexed, Math.max(0, i - 1));
      for (const [at, ref] of originals.entries()) {
        const row = manager.getSourceView(loopId, "inputs", { select: "read", refs: [ref] });
        assert.equal((row.items as ReceivedInput[])[0]!.original, prefixes[at]!.sources.inputs[0]!.original);
      }
      assert.equal(plan.requiredGaps.length, 0);
      const memory = replayLoopMemory(loadCommittedHistory(store, loopId),
        { until: i + 1, held: held(), heldDreams: held().dreams });
      const shown = memoryDisplay(memory);
      // Display-only control. Never modify the stored state or reissue a handle.
      const quiet = memoryDisplay({ ...memory, versions: memory.versions.map(({ revisit, ...v }) => v) });
      assert.deepEqual(shown.items, quiet.items);
      const reminderBytes = Buffer.byteLength(shown.text) - Buffer.byteLength(quiet.text);
      assert.equal(reminderBytes > 0, !!expected);
      results.push({ round: i + 1, originals: originals.length, indexed, marked: expected,
        entries: memory.entries.length, reminderBytes, openingBytes: plan.promptBytes });
      if (mode !== "original" && i === 6) {
        const saved = await TOOL_HANDLERS.loopforge_dream(manager, { submissionHandle: handle(),
          memory_patch: { upsert: [{ id: marker, text: body }],
            ...(mode === "marked" && { revisit: [{ memoryId: marker, op: "mark" }] }) } });
        assert.equal(saved.prompt, undefined);
        assert.equal(marked().length, mode === "marked" ? 1 : 0);
      }
      const { memory_patch, decision, next_context, output_summary } = previous.evaluation;
      assert.equal(decision, i === 7 ? "complete" : "continue");
      assert.ok(Object.keys(memory_patch).every(key => key === "upsert"));
      edits += memory_patch.upsert?.length ?? 0;
      const submitted = await manager.advance(handle(), { decision, memory_patch, output_summary,
        ...(next_context && { next_context }) });
      assert.equal(submitted.submissionError, undefined);
      if (i < 7) {
        manager.close();
        manager = new SessionManager(store);
        id = (await manager.resume(loopId))!.sessionId;
        assert.equal(held().round, i + 2);
      }
    }
    assert.equal(edits, 16);
    assert.equal(loadCommittedHistory(store, loopId).rounds.length, 8);
    assert.equal(marked().length, mode === "marked" ? 1 : 0);
    return { mode, authorUpserts: edits, results };
  } finally { manager.close(); }
}

async function main() {
  if (process.argv.length !== 3) throw new Error("Expected one exported rounds JSON file");
  const { documents } = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { documents: Document[] };
  const prefixes = documents.map(doc => doc.feedback.loop_lineage.round_transaction.snapshot);
  assert.equal(prefixes.length, 8);
  resetPolicy();
  setPolicyForTest({ ...DEFAULT_POLICY, state_file: { ...DEFAULT_POLICY.state_file, enabled: false },
    evidence: { ...DEFAULT_POLICY.evidence, providers: [], commands: [] } });
  try {
    const original = await replay(prefixes, "original");
    const note = await replay(prefixes, "note"), marked = await replay(prefixes, "marked");
    for (const run of [note, marked]) assert.deepEqual(original.results.slice(0, 7), run.results.slice(0, 7));
    const plain = note.results.at(-1)!, flagged = marked.results.at(-1)!;
    assert.equal(plain.entries, flagged.entries);
    assert.equal(flagged.openingBytes - plain.openingBytes, flagged.reminderBytes);
    console.log(JSON.stringify({ original, note, marked }));
  } finally { resetPolicy(); }
}
await main();
