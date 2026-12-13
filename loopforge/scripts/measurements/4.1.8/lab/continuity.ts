// Exercise the public MCP call path over one long-lived loop. All expected
// values are synthetic fixture data; no production code reads these results.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { bytes, evaluation, experiment, isolated, loopId, patch } from './lab.ts';

const rounds = 100;
const result = await isolated(() => experiment(async lab => {
  let held = await lab.call('start', { loopId, task: 'Maintain the export configuration.' });
  let reconnects = 0, stale = 0, dreams = 0, fresh = 0;
  const sizes = [];
  for (let round = 1; round <= rounds; round++) {
    assert.equal(held.meta.round, round);
    const start = held.meta.submissionHandle!;
    const draft = `DRAFT:${round}:`;
    const final = `REVISED:${round}:`;
    const first = await lab.call('dream', { memory_patch: patch(draft) });
    const second = await lab.call('dream', { memory_patch: patch(final), delivery: 'effect' });
    assert.equal(second.meta.dream?.delivery, 'effect');
    const third = await lab.call('dream', { memory_patch: patch(draft) });
    assert.equal(third.prompt, first.prompt);
    const fourth = await lab.call('dream', { memory_patch: patch(final) });
    const handles = [start, ...[first, second, third, fourth].map(x => x.meta.submissionHandle!)];
    assert.equal(new Set(handles.map(h => JSON.stringify(h))).size, 5);
    dreams += 4;
    const check = (prompt: string) => {
      assert.ok(prompt.includes(`- [dialect] (r${round}) ${final}`));
      assert.ok(!prompt.includes('DRAFT:'));
      assert.equal(prompt.split('REVISED:').length, 2);
    };
    check(fourth.prompt);
    const lost = round % 5 === 0;
    if (round % 2 === 0 || lost) {
      await lab.reconnect();
      const resumed = await lab.call('resume', { loopId, invocationLost: lost });
      reconnects++;
      check(resumed.prompt);
      assert.equal(resumed.meta.round, round);
      assert.match(resumed.prompt, /Attempt: 1/);
      if (lost && held.meta.level === 'l1') {
        assert.equal(resumed.meta.level, 'l2');
        assert.notDeepEqual(lab.handle, handles[4]);
        fresh++;
      } else {
        assert.equal(resumed.prompt, fourth.prompt);
        assert.deepEqual(lab.handle, handles[4]);
      }
    }
    const saves = lab.store.saves;
    const current = lab.handle;
    for (const submissionHandle of handles.slice(0, 4)) {
      const redelivery = await lab.call('next', { submissionHandle, evaluation: evaluation({}) });
      assert.equal(redelivery.meta.round, round);
      assert.deepEqual(redelivery.meta.submissionHandle, current);
      assert.match(String(redelivery.meta.warnings), /submissionHandle/);
      check(redelivery.prompt);
      stale++;
    }
    assert.equal(lab.store.saves, saves);
    assert.equal(lab.store.listRoundDocuments(loopId).length, round - 1);
    held = await lab.call('next', { evaluation: evaluation({}, round % 10 === 0) });
    check(held.prompt);
    if (round % 10 === 0) sizes.push({ round: round + 1, level: held.meta.level, promptBytes: bytes(held.prompt) });
  }
  assert.deepEqual(lab.store.listRoundDocuments(loopId), Array.from({length: rounds}, (_, i) => i + 1));
  await lab.reconnect();
  const resumed = await lab.call('resume', { loopId, invocationLost: true });
  assert.deepEqual(resumed.meta.submissionHandle, held.meta.submissionHandle);
  assert.equal(resumed.prompt, held.prompt);
  return { store: 'memory', rounds, dreams, stale, heldReconnects: reconnects, l1ToL2: fresh,
    finalResumeRound: resumed.meta.round, sizes };
}));
const json = JSON.stringify(result, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(new URL('continuity.json', import.meta.url), json);
else process.stdout.write(json);
