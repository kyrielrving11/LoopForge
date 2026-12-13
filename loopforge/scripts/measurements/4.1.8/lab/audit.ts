import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { writeFileSync } from 'node:fs';
import { bytes, evaluation, experiment, isolated, loopId, patch, type Lab } from './lab.ts';

async function surface(lab: Lab) {
  const { instructions, serverInfo } = await lab.rpc.dispatch({ method: 'initialize' });
  const { tools } = await lab.rpc.dispatch({ method: 'tools/list' });
  const inputs = tools.map(({ outputSchema, ...rest }) => rest);
  const profile = (...names: string[]) => bytes(instructions) + bytes({
    tools: inputs.filter(t => !names.length || names.includes(t.name.slice('loopforge_'.length))),
  });
  const next = inputs.find(t => t.name === 'loopforge_next')!;
  return {
    version: serverInfo.version, node: process.version, instructions: bytes(instructions),
    withInstructions: { next: profile('next'), nextDream: profile('next', 'dream'),
      allInputs: profile(), allWithOutputs: bytes(instructions) + bytes({ tools }) },
    perTool: inputs.map(t => ({ name: t.name, bytes: bytes(t) })),
    nextProperties: Object.fromEntries(Object.entries(next.inputSchema.properties).map(([k, v]) => [k, bytes(v)])),
  };
}

const start = { loopId, task: 'Preserve the current export settings.' };
const old = 'Use the legacy dialect.';
const revision = 'Use the modern dialect.';
async function interrupt(lab: Lab, fresh: boolean, mode: 'none' | 'noop' | 'effect' | 'full', lost: boolean) {
  await lab.call('start', start);
  const held = await lab.call('next', { evaluation: evaluation(patch(old), fresh) });
  const changed = mode === 'full' || mode === 'effect';
  let dreamBytes = 0;
  let reportedDelivery: string | undefined;
  if (mode !== 'none') {
    const before = structuredClone(lab.store);
    const d = await lab.call('dream', { memory_patch: patch(changed ? revision : old),
      delivery: mode === 'full' ? 'full' : 'effect' });
    dreamBytes = d.total;
    reportedDelivery = d.meta.dream?.delivery;
    assert.equal(d.meta.dream?.applied, changed);
    assert.equal(!!d.prompt, mode === 'full');
    assert.equal(isDeepStrictEqual(lab.handle, held.meta.submissionHandle), !changed);
    if (!changed) {
      assert.equal(d.meta.dream?.reason, 'no_effect');
      assert.deepEqual(structuredClone(lab.store), before);
    }
  }
  const last = lab.handle;
  const r1 = structuredClone(lab.store.readRound(loopId, 1));
  await lab.reconnect(); // Deliberately NO next between dream and reconnect.
  const restored = await lab.call('resume', { loopId, ...(lost ? { invocationLost: true } : {}) });
  assert.deepEqual(lab.store.listRoundDocuments(loopId), [1]);
  assert.deepEqual(lab.store.readRound(loopId, 1), r1);
  assert.equal(restored.meta.round, 2);
  assert.match(restored.prompt, /Attempt: 1/);
  assert.equal(restored.meta.level, fresh || lost ? 'l2' : 'l1');
  assert.equal(restored.prompt.includes(revision), changed);
  assert.equal(restored.prompt.includes(old), !changed);
  const rotated = !isDeepStrictEqual(lab.handle, last);
  assert.equal(rotated, !fresh && lost);
  return { initial: held.meta.level, mode, lost, dreamBytes, reportedDelivery, resumed: restored.meta.level,
    reason: restored.meta.contextReason, rotated, revisionPresent: restored.prompt.includes(revision) };
}

async function precedence(lab: Lab) {
  const first = await lab.call('start', start);
  const held = await lab.call('next', { evaluation: evaluation({}) });
  const rows = [];
  for (const [name, args] of Object.entries({ evaluation: { evaluation: {} }, recovery: { recovery: {} },
    conflict: { recovery: {}, evaluation: {} },
    populatedConflict: { evaluation: evaluation({}), recovery: { target_checkpoint_id: 'ck-' + 'a'.repeat(24),
      reason: 'Contradictory actions', memory_patch: {} } },
    blankInstruction: { currentUserInstruction: ' ' },
    currentConflict: { recovery: {}, evaluation: {} } })) {
    const before = structuredClone(lab.store);
    const { meta, prompt } = await lab.call('next', { ...args, submissionHandle:
      name === 'currentConflict' ? held.meta.submissionHandle : first.meta.submissionHandle }, true);
    assert.deepEqual(structuredClone(lab.store), before);
    assert.deepEqual(lab.handle, held.meta.submissionHandle);
    if (name === 'currentConflict') {
      assert.equal(meta.error?.code, 'recovery_invalid');
      assert.equal(prompt, '');
    } else {
      assert.equal(meta.ok, true);
      assert.equal(prompt, held.prompt);
      assert.match(String(meta.warnings), /submissionHandle/);
    }
    rows.push({ name, code: meta.error?.code ?? 'ok', redelivered: !!prompt, saves: lab.store.saves - before.saves });
  }
  return rows;
}

async function report(lab: Lab, duplicate: boolean) {
  await lab.call('start', start);
  const summary = 'SUMMARY_MARKER';
  const marker = 'EXTRA_MARKER';
  const result = await lab.call('next', { evaluation: { ...evaluation(patch(old)), output_summary: summary },
    ...(duplicate ? { output: marker.padEnd(4096, 'x') } : {}) });
  const r1 = JSON.stringify(lab.store.readRound(loopId, 1));
  assert.ok(r1.includes(summary));
  assert.ok(!r1.includes(marker));
  const again = await lab.call('next', { evaluation: evaluation(patch(old)) });
  assert.ok(again.prompt.includes(`(r1) ${old}`));
  await lab.call('next', { evaluation: evaluation(patch(revision)) });
  const replay = await lab.call('replay', { loopId, start: 2, end: 2 });
  const explain = await lab.call('status', { loopId, view: 'explain', round: 2 });
  assert.deepEqual(replay.meta.timeline?.[0].memory_upserted_ids, ['dialect']);
  assert.ok(!replay.raw.includes(old));
  assert.ok(explain.raw.includes(old) && !explain.raw.includes(revision));
  return { duplicate, nextBytes: result.total, summaryStored: r1.includes(summary), extraStored: r1.includes(marker),
    repeatedId: replay.meta.timeline![0].memory_upserted_ids, lastChange: 1, replayBytes: replay.total, explainBytes: explain.total };
}

async function instruction(lab: Lab) {
  const held = await lab.call('start', start);
  const currentUserInstruction = 'Use fixture LOCAL_INSTRUCTION for this invocation.';
  const changed = await lab.call('next', { currentUserInstruction });
  assert.equal(changed.meta.round, held.meta.round);
  assert.notDeepEqual(changed.meta.submissionHandle, held.meta.submissionHandle);
  assert.ok(changed.prompt.includes(currentUserInstruction) && changed.prompt.includes(start.task));
  assert.deepEqual(lab.store.listRoundDocuments(loopId), []);
  const next = await lab.call('next', { evaluation: evaluation({}, true) });
  assert.equal(next.meta.round, 2);
  assert.ok(next.prompt.includes(start.task) && !next.prompt.includes('LOCAL_INSTRUCTION'));
  return { sameRound: changed.meta.round === held.meta.round, rotated: !isDeepStrictEqual(changed.meta.submissionHandle, held.meta.submissionHandle),
    nextIncludesInstruction: next.prompt.includes('LOCAL_INSTRUCTION') };
}

async function assistance(lab: Lab, record: boolean) {
  await lab.call('start', start);
  await lab.call('next', { evaluation: evaluation({}) });
  const question = await lab.call('operator_assist', { operation: 'request', question: 'Which format?', blocker: 'Two supported formats.' });
  assert.ok(question.meta.requestId);
  const answer = 'REPLY_MARKER: use the modern dialect.';
  const response = await lab.call('operator_assist', { operation: 'respond', requestId: question.meta.requestId, response: answer });
  assert.ok(response.prompt.includes(answer));
  await lab.reconnect();
  const resumed = await lab.call('resume', { loopId, invocationLost: true });
  assert.ok(resumed.prompt.includes(answer));
  const next = await lab.call('next', { evaluation: evaluation(record ? patch(revision) : {}, true) });
  assert.equal(next.meta.round, 3);
  assert.ok(!next.prompt.includes('REPLY_MARKER'));
  assert.equal(next.prompt.includes(revision), record);
  assert.ok(JSON.stringify(lab.store.entries).includes('REPLY_MARKER'));
  return { record, heldReply: resumed.prompt.includes(answer), nextReply: next.prompt.includes('REPLY_MARKER'),
    nextJudgment: next.prompt.includes(revision) };
}

const result = await isolated(async () => {
  const interruption = [];
  for (const fresh of [false, true]) for (const lost of [false, true]) {
    for (const mode of ['none', 'noop', 'effect', 'full'] as const) {
      interruption.push(await experiment(lab => interrupt(lab, fresh, mode, lost)));
    }
  }
  return { surface: await experiment(surface), interruption, precedence: await experiment(precedence),
    report: [await experiment(lab => report(lab, false)), await experiment(lab => report(lab, true))],
    instruction: await experiment(instruction),
    assistance: [await experiment(lab => assistance(lab, false)), await experiment(lab => assistance(lab, true))] };
});
const json = JSON.stringify(result, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(new URL('candidate-audit.json', import.meta.url), json);
else process.stdout.write(json);
