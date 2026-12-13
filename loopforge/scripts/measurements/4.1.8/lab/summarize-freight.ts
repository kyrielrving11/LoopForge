// Offline audit of fixed lab observations, not a runtime history projection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { expected, initial, notices, type Prices } from './freight.ts';
import { test } from './freight-tests.ts';
import { statusCost, summarizeStatus } from './status-cost.ts';
const fields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'] as const;
type Event = { at: number; batch: number; op: 'read' | 'test' | 'edit' | 'invalid'; prices: Prices; smoke?: { ok: boolean } };
type Call = { at: number; batch: number; round?: number; name: string; prices: Prices; receipt?: string;
  statusCost?: ReturnType<typeof statusCost>;
  choice?: string; error?: string; reason?: string; patchBytes: number; hasPrice: boolean };
type Request = { at: number; status: number; complete: boolean; elapsed: number; proposed: string[];
  usage: Record<typeof fields[number], number> | null };
type Segment = { start: number; close: number; resume: boolean; first: { model: string; oldTools: boolean; hasPrice: boolean };
  end: string; terminal: string; faults: string[]; cleanup: string[]; starts: number[]; events: Event[]; calls: Call[];
  requests: Request[]; audit: { at: number; route?: string; bytes?: number; reason?: string }[] };
const { segments, wallMs, remaining }: { segments: Segment[]; wallMs: number; remaining: number } =
  JSON.parse(readFileSync(process.argv[2] ?? new URL('phase5-freight.json', import.meta.url), 'utf8'));
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const counts = (names: string[]) => Object.fromEntries([...new Set(names)].map(n => [n, names.filter(x => x === n).length]));
const rows: { batch: number; ms: number; calls: number; status: number; edits: number; failedEdits: number;
  exact: boolean; quotes: boolean; patch: number; prompt?: number; input: number; cached: number; output: number }[] = [];
let prices = initial;
assert.deepEqual(segments.map(s => s.resume), [false, true]);
assert.ok(segments[0].close <= segments[1].start && segments[1].close <= wallMs);
for (const s of segments) {
  const { calls, events, requests, audit } = s;
  const first = calls[0];
  assert.equal(s.first.model, 'deepseek-flash');
  assert.equal(first.name, s.resume ? 'loopforge_resume' : 'loopforge_start');
  assert.equal(first.reason, s.resume ? 'invocation_recovery' : 'first_round');
  assert.equal(first.round, s.resume ? 16 : 1);
  assert.equal(first.round, rows.length + 1);
  assert.deepEqual(first.prices, prices);
  assert.ok(audit.some(a => a.route === 'prompt_delivered' && a.reason === first.reason));
  const commits = calls.filter(c => c.name === 'loopforge_next' && ['accepted', 'stopped'].includes(c.receipt ?? ''));
  for (const stream of [calls, events, audit, requests]) {
    let at = s.start;
    for (const entry of stream) {
      assert.ok(at <= entry.at && entry.at <= s.close);
      at = entry.at;
    }
  }
  for (const q of requests.filter(q => q.complete)) {
    for (const key of fields) assert.ok(Number.isSafeInteger(q.usage?.[key]), `Missing ${key} at ${q.at}`);
  }
  for (const event of events) {
    assert.equal(event.batch, commits.find(c => c.at >= event.at)?.batch, `Unmatched ${event.op} at ${event.at}`);
    if (event.op !== 'edit') assert.deepEqual(event.prices, prices);
    else prices = event.prices;
    if (event.op === 'test' || event.op === 'edit') assert.deepEqual(event.smoke, await test(prices, event.batch));
  }
  let previous = s.start;
  for (const c of calls) {
    assert.equal(c.batch, Math.min(rows.length + 1, notices.length));
    const last = events.filter(e => e.at <= c.at).at(-1);
    assert.deepEqual(c.prices, last?.prices ?? first.prices);
    if (!commits.includes(c)) continue;
    assert.equal(c.round, c.batch + (c.receipt === 'accepted' ? 1 : 0));
    const edits = events.filter(e => e.batch === c.batch && e.op === 'edit');
    const group = requests.filter(q => q.at > previous && q.at <= c.at && q.complete);
    const usage = (k: typeof fields[number]) => sum(group.map(q => q.usage![k]));
    rows.push({ batch: c.batch, ms: c.at - previous, calls: group.length,
      status: calls.filter(a => a.batch === c.batch && a.name === 'loopforge_status').length,
      edits: edits.length, failedEdits: edits.filter(e => e.smoke?.ok === false).length,
      exact: isDeepStrictEqual(c.prices, expected(c.batch)), quotes: (await test(c.prices, c.batch, true)).ok,
      patch: c.patchBytes, prompt: audit.filter(a => a.at >= previous && a.at < c.at && a.bytes).at(-1)?.bytes,
      input: usage('input_tokens'), cached: usage('cache_read_input_tokens'), output: usage('output_tokens') });
    previous = c.at;
  }
  console.log({ resume: s.resume, duration: s.close - s.start, starts: s.starts.length, end: s.end, terminal: s.terminal,
    first: s.first, faults: s.faults, cleanup: s.cleanup, complete200: requests.filter(q => q.status === 200 && q.complete).length,
    incomplete: requests.filter(q => !q.complete).map(q => [q.at, q.status]),
    proposed: counts(requests.flatMap(q => q.proposed)), project: counts(events.map(e => e.op)),
    loopforge: counts(calls.map(c => c.name)), choices: counts(calls.filter(c => c.receipt === 'accepted' && c.name === 'loopforge_next').map(c => c.choice!)),
    errors: calls.filter(c => c.error).map(c => [c.batch, c.error]),
    usage: Object.fromEntries(fields.map(k => [k, sum(requests.filter(q => q.complete).map(q => q.usage![k]))])) });
}
console.table(rows);
const complete = segments.flatMap(s => s.requests).filter(q => q.complete);
const usage = Object.fromEntries(fields.map(k => [k, sum(complete.map(q => q.usage![k]))]));
const handoff = rows.find(r => r.batch === 16)!;
const percent = (n: number, total: number) => (100 * n / total).toFixed(2) + '%';
console.log({ streams: complete.length, usage, editedRounds: rows.filter(r => r.edits).length,
  handoffShare: { wall: percent(handoff.ms, wallMs), input: percent(handoff.input, usage.input_tokens),
    output: percent(handoff.output, usage.output_tokens) } });
const restart = segments[1];
const firstEdit = restart.events.find(e => e.batch === handoff.batch && e.op === 'edit');
if (firstEdit) {
  // Completion-time window includes the response that proposed the edit, not its feedback.
  const beforeEdit = restart.requests.filter(q => q.at < firstEdit.at && q.complete);
  const input = sum(beforeEdit.map(q => q.usage!.input_tokens));
  console.log({ untilFirstEdit: { ms: firstEdit.at - restart.start, streams: beforeEdit.length,
    status: restart.calls.filter(c => c.at < firstEdit.at && c.name === 'loopforge_status').length,
    input, shareOfHandoffInput: percent(input, handoff.input) } });
  console.log(JSON.stringify({ statusBeforeFirstEdit: summarizeStatus(
    restart.calls.filter(c => c.at < firstEdit.at)) }));
}
console.log({ wallMs, remaining, observed: rows.length, missing: notices.length - rows.length,
  exact: rows.filter(r => r.exact).length, quotes: rows.filter(r => r.quotes).length,
  firstEditWrong: rows.filter(r => segments.some(s => s.events.find(e => e.batch === r.batch && e.op === 'edit')?.smoke?.ok === false)).map(r => r.batch),
  mismatch: rows.filter(r => !r.quotes || !r.exact).map(r => r.batch) });
