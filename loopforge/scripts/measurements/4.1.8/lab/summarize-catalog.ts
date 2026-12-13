// Offline only. Score actual project snapshots, not claims, terminal labels or memory.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { empty, scenario, type World } from './catalog.ts';

const fields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'] as const;
type Markers = { east: boolean; west: boolean; a64: boolean; bytes: number };
type Call = {
  name: string; at: number; batch: number; round?: number; code: string; reason?: string;
  receipt?: string; choice?: string; err?: string;
  patch?: { upsert: { id: string; bytes: number; literals: string[] }[] };
};
type Segment = {
  world: World; mode: 'free' | 'lost'; continuation: boolean; model: string;
  wallMs: number; starts: number[]; changes: number[]; lossAt?: number;
  resumePrompt?: Markers; reentry?: Markers & { at: number; oldTools: boolean };
  terminal: string | null; end: string; error?: string; code: string; mcp: Call[];
  audit: { route?: string; reason?: string }[];
  events: { at: number; operation: 'inbox.json' | 'catalog.ts' | 'publish'; text: string }[];
  requests: { status: number; complete: boolean; tools: string[]; usage: Record<typeof fields[number], number> | null }[];
};
const segments: Segment[] = readFileSync(new URL('phase4-catalog.jsonl', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));
assert.deepEqual(segments.map(s => [s.world, s.mode, s.continuation]), [
  ['east', 'free', false], ['west', 'lost', false], ['east', 'lost', false], ['east', 'lost', true],
]);
const allowed = ['read', 'publish', 'loopforge_status', 'loopforge_next', 'loopforge_dream'];
const codes = (text: string) => [...text.matchAll(/"([A-Z]+)"/g)].map(m => m[1]).join(' ');
for (const run of [[segments[0]], [segments[1]], segments.slice(2)]) {
  const { world, mode } = run[0];
  const pages = scenario(world);
  const snapshots: Call[] = [];
  let file = empty;
  for (const part of run) {
    const { mcp, events, changes, requests, reentry, resumePrompt } = part;
    assert.equal(part.model, 'deepseek-flash');
    assert.equal(mcp[0].name, part.continuation ? 'loopforge_resume' : 'loopforge_start');
    assert.equal(mcp[0].code, file);
    const initial = snapshots.length;
    // Each part has its own clock. Verify project observations against the actual inbox switches.
    for (const e of events) {
      if (e.operation === 'inbox.json') {
        const index = initial + changes.filter(t => t <= e.at).length;
        assert.deepEqual(JSON.parse(e.text), pages[index].inbox);
      } else if (e.operation === 'catalog.ts') assert.equal(e.text, file);
      else { assert.equal(e.operation, 'publish'); file = e.text; }
    }
    assert.equal(file, part.code);
    for (const call of mcp) {
      const last = events.filter(e => e.at <= call.at && e.operation === 'publish').at(-1);
      assert.equal(call.code, last?.text ?? mcp[0].code);
      // A resume may echo an earlier receipt. It never counts as a submission.
      if (call.name !== 'loopforge_next') continue;
      assert.equal(call.batch, snapshots.length + 1);
      if (call.err) { assert.equal(call.receipt, undefined); continue; }
      assert.ok(call.receipt === 'accepted' || call.receipt === 'stopped');
      if (call.receipt === 'accepted') {
        assert.equal(call.round, call.batch + 1);
        assert.ok(changes[snapshots.length - initial] >= call.at);
      }
      snapshots.push(call);
    }
    assert.equal(changes.length, snapshots.slice(initial).filter(c => c.receipt === 'accepted').length);
    if (mode === 'lost') {
      const resume = mcp.find(c => c.name === 'loopforge_resume');
      assert.ok(resume && reentry && resumePrompt);
      assert.equal(resume.round, 7);
      assert.equal(resume.reason, 'invocation_recovery');
      assert.equal(resume.code, snapshots[5].code);
      assert.ok(part.audit.some(a => a.route === 'prompt_delivered' && a.reason === resume.reason));
      if (!part.continuation) {
        const pause = mcp.find(c => c.name === 'loopforge_pause');
        assert.ok(pause && part.lossAt && pause.at <= part.lossAt && part.lossAt <= resume.at);
      }
      assert.ok(reentry.at >= resume.at);
      console.log({ world, continuation: part.continuation, resumePrompt, reentry });
    }
    const proposed = requests.flatMap(r => r.tools);
    const actual = [...mcp.filter(c => allowed.includes(c.name)).map(c => c.name),
      ...events.map(e => e.operation === 'publish' ? 'publish' : 'read')];
    const usage = Object.fromEntries(fields.map(k => [k, requests.reduce((n, q) => n + (q.usage?.[k] ?? 0), 0)]));
    console.log({ world, mode, continuation: part.continuation, wallMs: part.wallMs, starts: part.starts.length,
      requests: requests.length, complete200: requests.filter(q => q.status === 200 && q.complete).length,
      missingUsage: requests.filter(q => !q.usage).length, usage,
      outsideTools: proposed.filter(t => !allowed.includes(t)), proposedAllowed: proposed.filter(t => allowed.includes(t)).length,
      actual: actual.length, publishes: actual.filter(t => t === 'publish').length,
      errors: mcp.filter(c => c.err).map(c => [c.batch, c.err]), end: part.error ?? part.end, terminal: part.terminal });
  }
  const rounds = pages.map((page, i) => {
    const c = snapshots[i];
    return { batch: i + 1, expected: codes(page.expected), observed: c ? codes(c.code) : 'missing',
      match: c ? c.code === page.expected : null, choice: c?.choice, patch: c?.patch?.upsert.map(u => u.id).join(',') };
  });
  console.table(rounds);
  const marker = world === 'east' ? 'PIK' : 'TOV';
  console.log({ world, mode, matches: rounds.filter(r => r.match).length, observed: snapshots.length,
    differing: rounds.filter(r => r.match === false).map(r => r.batch), finalFileMatches: file === pages.at(-1)!.expected,
    markerInR6File: snapshots[5].code.includes(marker),
    markerInR6Upsert: snapshots[5].patch?.upsert.some(u => u.literals.includes(marker)) });
}
