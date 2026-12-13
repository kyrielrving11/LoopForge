// Exercise the Adapter's real HTTP relay, but never set an upstream or launch a host.
import assert from 'node:assert/strict';
import { openSegment, tools } from './segment-probe.ts';
const { startAnthropicProbe } = await import(new URL('../../../../../../LoopForgeAdapter/dist/experiments/anthropic-probe.js', import.meta.url).href);
const good = { model: 'deepseek-flash', max_tokens: 100, messages: ['Juniper freight'], tools: tools.map(name => ({ name })) };
const post = async (url: string, data: unknown) => {
  const response = await fetch(url + '/v1/messages', { method: 'POST', body: JSON.stringify(data) });
  return (await response.text()).includes('message_stop');
};
const budget = { remaining: 7 };
const start = () => openSegment(startAnthropicProbe, budget, 'private-marker', () => {}, () => {});
for (const [kind, request] of [
  ['scope', { ...good, messages: ['Juniper freight', 'private-marker'] }],
  ['model', { ...good, model: 'wrong' }], ['task', { ...good, messages: [] }],
  ['tools', { ...good, tools: tools.map(() => good.tools[0]) }],
] as const) {
  const p = await start();
  try {
    await Promise.all([assert.rejects(post(p.url, request)), assert.rejects(p.failed, new RegExp(`Probe ${kind}$`))]);
    assert.equal(p.faults.at(-1), `Probe ${kind}`);
  } finally { await p.close(); }
}
const old = await start();
try {
  assert.ok(await post(old.url, good));
  old.seal();
  await assert.rejects(post(old.url, good));
  assert.deepEqual(old.faults, ['Probe closing']);
} finally { await old.close(); }
const fresh = await start();
try {
  assert.ok(await Promise.race([fresh.failed, post(fresh.url, good)]));
  assert.deepEqual(fresh.faults, []);
} finally { await fresh.close(); }
assert.equal(budget.remaining, 0);
await assert.rejects(start(), /Probe budget/);
console.log('Local HTTP: 4 scope checks, late failure isolated, second segment delivered, budget not reset.');
