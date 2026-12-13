// Check the fixture against a hand-tabulated winner sequence, independent of expected().
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expected, initial, lanes, notices, parse, render } from './freight.ts';
import { read, test, write } from './freight-tests.ts';
import { statusCost, summarizeStatus } from './status-cost.ts';

const name = 'loopforge_status';
const cost = statusCost({ view: 'explain', round: 2 }, [{ text: '测' }, { text: 'abc' }]);
assert.deepEqual(cost, { view: 'explain', round: 2, responseBytes: 6 });
assert.equal(statusCost({}, []).view, 'session');
assert.equal(statusCost({ view: 'explain' }, []).round, 'all');
assert.equal(statusCost({ view: 'explain', round: 0 }, []).round, 'invalid');
assert.deepEqual(statusCost({ view: 'private-marker' }, []), { view: 'invalid', responseBytes: 0 });
assert.deepEqual(summarizeStatus([{ name }, { name, statusCost: cost }, { name, statusCost: cost }]),
  { unmeasured: 1, measured: { 'explain/2': { calls: 2, bytes: 12 } } });

// L, H, P offer suffixes, including P0. No sort, revision or cancellation logic.
const winners = [
  '111','211','262','962','962','964','934','934','974','874',
  '874','854','858','998','998','296','296','286','487','483',
  '323','323','125','145','145','649','619','610','510','111',
];
assert.equal(notices.length, winners.length);
const book = new Map<string, typeof notices[number]['offers'][number]>();
let constantInitialMatches = 0;
for (const { offers, cancel, batch, final } of notices) {
  assert.equal(final, batch === 30);
  for (const offer of offers) {
    if (book.has(offer.id)) assert.deepEqual(book.get(offer.id), offer);
    else assert.ok(![...book.values()].some(o => o.lane === offer.lane && o.revision === offer.revision));
    book.set(offer.id, offer);
  }
  for (const id of cancel) assert.ok(book.has(id));
  const prices = expected(batch);
  lanes.forEach((lane, i) => {
    const winner = book.get('LHP'[i] + winners[batch-1][i]);
    assert.equal(winner?.lane, lane);
    assert.deepEqual(prices[lane], winner?.price);
  });
  assert.deepEqual(parse(render(prices)), prices);
  assert.ok((await test(prices, batch, true)).ok);
  if ((await test(expected(1), batch, true)).ok) constantInitialMatches++;
  for (const lane of lanes) {
    for (let i = 0; i < 3; i++) {
      const mutated = structuredClone(prices);
      mutated[lane][i]++;
      assert.equal((await test(mutated, batch, true)).ok, false);
    }
  }
}
assert.equal(constantInitialMatches, 2);
assert.throws(() => parse({ ...render(initial), 'rates.ts': render(initial)['rates.ts'] + '/*extra*/' }));
const dir = mkdtempSync(join(tmpdir(), 'juniper-check-'));
const notice = (batch: number) => writeFileSync(join(dir, 'notice.json'), JSON.stringify(notices[batch-1]));
const invoke = (file: string, input = '') => spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), dir],
  { cwd: dir, encoding: 'utf8', timeout: 10000, input });
write(dir, expected(15));
notice(16);
const changes = [{ lake: [999, 0, -1] }, { hill: '1;2' }, { other: [1,2,3] }, {},
  { lake: [0, 0, 0], port: [1, 2] }, { lake: expected(16).lake }, { port: expected(16).port }];
const input = changes.map((args, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
  params: { name: 'edit', arguments: args } })).join('\n') + '\n';
const proc = invoke('freight-project.ts', input);
assert.equal(proc.status, 0, proc.stderr);
const events = readFileSync(join(dir, 'operations.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
assert.equal(events.length, changes.length);
for (const e of events.slice(0, 5)) { assert.equal(e.op, 'invalid'); assert.deepEqual(e.prices, expected(15)); }
assert.equal(events[5].smoke.ok, false);
assert.equal(events[6].smoke.ok, true);
assert.deepEqual(read(dir).prices, expected(16));
for (const [batch, status, ok] of [[16, 1, true], [30, 1, false], [30, 0, true]] as const) {
  notice(batch);
  if (status === 0) write(dir, expected(30));
  const after = invoke('freight-after.ts');
  assert.equal(after.status, status, after.stderr);
  assert.equal(JSON.parse(after.stdout).result.ok, ok);
}
console.log('30 independent rows, 270 tariff mutations, malformed edits, smoke feedback and final-only command checked.');
console.log('Negative control: frozen batch-1 engine matches 2/30 batches and passes final release.');
