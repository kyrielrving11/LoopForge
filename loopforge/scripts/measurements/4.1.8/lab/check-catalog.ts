// Offline fixture checks: derive effective grants independently of the table in catalog.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { empty, scenario, sites, source, type Catalog } from './catalog.ts';
const east = scenario('east'), west = scenario('west');
for (const trial of [east, west]) {
  const approvals = new Map<string, typeof trial[number]['inbox']['approvals'][number]>();
  const withdrawn = new Set<string>();
  for (const [i, { inbox, expected }] of trial.entries()) {
    assert.equal(inbox.final, i === 9);
    for (const item of inbox.approvals) {
      if (approvals.has(item.id)) assert.deepEqual(approvals.get(item.id), item);
      else assert.ok(![...approvals.values()].some(v => v.site === item.site && v.revision === item.revision));
      approvals.set(item.id, item);
    }
    for (const id of inbox.withdrawals) { assert.ok(approvals.has(id)); withdrawn.add(id); }
    const result = {} as Catalog;
    for (const site of sites) {
      const active = [...approvals.values()].filter(a => a.site === site && !withdrawn.has(a.id));
      result[site] = active.sort((a, b) => b.revision - a.revision)[0]?.code ?? 'NONE';
    }
    assert.equal(source(result), expected, `batch ${i + 1}`);
  }
}
assert.deepEqual(east.slice(1).map(r => r.inbox), west.slice(1).map(r => r.inbox));
assert.deepEqual(east.slice(1, 6), west.slice(1, 6));
for (let i = 6; i < 10; i++) assert.notEqual(east[i].expected, west[i].expected);
for (const ash of ['OK', 'lowercase', 'AAA";', 'AAA\n', 'ABCDDD']) {
  assert.throws(() => source({ ash, birch: 'AAA', cedar: 'AAA', dune: 'AAA' }));
}
console.log('20 independent expectations checked; identical R2-R6, divergent R7-R10 despite identical subsequent inputs.');

// Exercise the same stdio surface used by the host, without a model or Vault.
const dir = mkdtempSync(join(tmpdir(), 'catalog-check-'));
writeFileSync(join(dir, 'catalog.ts'), empty);
writeFileSync(join(dir, 'inbox.json'), JSON.stringify(east[0].inbox));
const grant = { ash: 'PIK', birch: 'LUM', cedar: 'RIM', dune: 'YON' };
const calls = [
  ['read', { file: 'inbox.json' }], ['read', { file: './inbox.json' }],
  ['publish', { ...grant, extra: 'ABC' }], ['publish', { ...grant, cedar: 'ABC\n' }],
  ['read', { file: 'catalog.ts' }], ['publish', grant], ['read', { file: 'catalog.ts' }],
];
const input = calls.map(([name, args], id) => JSON.stringify({ jsonrpc: '2.0', id,
  method: 'tools/call', params: { name, arguments: args } })).join('\n') + '\n';
const child = spawnSync(process.execPath, [fileURLToPath(new URL('catalog-project.ts', import.meta.url)), dir],
  { input, encoding: 'utf8', timeout: 10000 });
assert.equal(child.status, 0, child.error?.message ?? child.stderr);
const replies = child.stdout.trim().split(/\r?\n/).map(s => JSON.parse(s).result);
assert.deepEqual(replies.map(r => r.isError), [false, true, true, true, false, false, false]);
assert.deepEqual(JSON.parse(replies[0].content[0].text), east[0].inbox);
assert.equal(replies[4].content[0].text, empty);
assert.equal(replies[6].content[0].text, east[0].expected);
assert.equal(readFileSync(join(dir, 'catalog.ts'), 'utf8'), east[0].expected);
assert.equal(readFileSync(join(dir, 'operations.jsonl'), 'utf8').trim().split(/\r?\n/)
  .filter(s => JSON.parse(s).operation === 'publish').length, 1);
console.log('Project stdio: restricted reads, rejected writes and one exact publication checked.');
