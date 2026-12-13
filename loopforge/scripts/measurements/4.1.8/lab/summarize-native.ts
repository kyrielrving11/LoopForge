// Fixed, redacted observations only. Never contacts a provider, loads a Vault,
// evaluates a live round or reconstructs an Agent's reasons for its decisions.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const arms = ['baseline', 'transport', 'pilot', 'mcp'] as const;
const fields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'] as const;
type Call = {
  at: number; name: string; view?: string; err?: string; choice?: string; receipt?: string;
  patch?: { upsert?: { id: string; text: string }[] };
};
type Run = {
  arm: typeof arms[number]; sample: 'old' | 'new'; context: 'control' | 'choice' | 'fixed';
  mode: 'reuse' | 'restart'; model: string; firstRequestHasVariant?: boolean;
  starts: number[]; wallMs: number; changeMs: number; code: string; terminal: string;
  audit: { at: number; type: string; reason?: string; route?: string; changed?: boolean }[];
  requests: { elapsedMs: number; status: number; complete: boolean; tools: string[];
    usage: Record<typeof fields[number], number> }[];
  mcp: Call[];
  project: { at: number; operation: 'edit' | 'routes.ts' | 'inbox.json'; ok: boolean; text: string }[];
};
const runs: Run[] = readFileSync(new URL('phase3-native.jsonl', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const source = (bay: string, hill: string) => `export const routes = { bay: "${bay}", hill: "${hill}" } as const;\n`;
const condition = (r: Run) => `${r.sample}/${r.mode}/${r.context}`;
const pair = ['new/restart/control', 'new/reuse/choice', 'old/restart/choice', 'old/reuse/control'];
assert.equal(runs.length, 10);
for (const arm of arms) {
  const group = runs.filter(r => r.arm === arm);
  assert.deepEqual(group.map(condition).sort(), arm === 'pilot' ? ['new/restart/fixed'] :
    arm === 'mcp' ? ['old/reuse/control'] : pair);
  const details = group.map(r => {
    assert.equal(r.model, 'deepseek-flash');
    if (arm === 'transport' || arm === 'mcp') assert.equal(r.firstRequestHasVariant, arm === 'transport');
    const tools = r.requests.flatMap(q => q.tools);
    assert.equal(r.mcp[0].name, 'loopforge_start'); // Supervisor, not an Agent tool call.
    assert.deepEqual([...tools].sort(), [...r.mcp.slice(1).map(m => m.name),
      ...r.project.map(e => e.operation === 'edit' ? 'edit' : 'read')].sort());
    for (const q of r.requests) {
      assert.ok(q.complete && q.status === 200);
      for (const f of fields) assert.ok(Number.isSafeInteger(q.usage[f]) && q.usage[f] >= 0);
    }
    const first = r.audit.find(e => e.type === 'prompt_result');
    const boundary = r.audit.filter(e => e.reason === 'agent_requested' || e.reason === 'agent_continuation');
    assert.ok(first && first.reason === 'first_round');
    assert.equal(boundary.length, 1);
    const [next] = boundary;
    const fresh = next.route === 'handoff' && next.changed === true;
    const receipts = r.mcp.filter(m => m.receipt);
    assert.deepEqual(receipts.map(m => m.receipt), ['accepted', 'stopped']);
    const [a, b] = receipts;
    assert.ok(first.at <= a.at && a.at <= r.changeMs && r.changeMs <= next.at && next.at <= b.at);
    assert.ok(fresh || (next.route === 'deliver' && next.changed === false));
    assert.equal(a.choice, fresh ? 'fresh_invocation' : 'same_invocation');
    assert.equal(r.starts.length, fresh && r.mode === 'restart' ? 2 : 1);
    const sessions = fresh ? [r.mcp.filter(m => m.at <= a.at), r.mcp.filter(m => m.at > a.at)] : [r.mcp];
    const firstNext = sessions.map(calls => {
      const i = calls.findIndex(m => m.name === 'loopforge_next');
      assert.ok(i >= 0);
      const hadHandleView = calls.slice(0, i).some(m => m.name === 'loopforge_status' && m.view === 'handle' && !m.err);
      return { hadHandleView, err: calls[i].err };
    });
    const earlier = a.patch?.upsert, later = b.patch?.upsert;
    assert.ok(earlier && later);
    const date = r.sample === 'old' ? '2026-05-19' : '2026-07-19';
    assert.ok(earlier.some(u => u.text.includes('2026-06-11')) && later.some(u => u.text.includes(date)));
    const revised = later.some(u => earlier.some(v => u.id === v.id && u.text !== v.text));
    assert.ok(r.project.every(e => e.ok));
    const before = r.project.filter(e => e.at < r.changeMs), after = r.project.filter(e => e.at >= r.changeMs);
    for (const events of [before, after]) {
      for (const file of ['routes.ts', 'inbox.json']) assert.ok(events.some(e => e.operation === file));
    }
    const inbox = (events: Run['project']) => JSON.parse(events.find(e => e.operation === 'inbox.json')!.text);
    assert.deepEqual(inbox(before), { bulletins: [{ approved: '2026-06-11', bay: 'NAX', hill: 'VIL' }], final: false });
    assert.deepEqual(inbox(after), { bulletins: [{ approved: date, bay: 'ZED' }], final: true });
    assert.equal(before.filter(e => e.operation === 'edit').at(-1)?.text, source('NAX', 'VIL'));
    const count = (err: string) => r.mcp.filter(m => m.err === err).length;
    return {
      condition: condition(r), terminal: r.terminal, fresh, revised,
      exactFile: r.code === source(r.sample === 'old' ? 'NAX' : 'ZED', 'VIL'),
      editsR2: after.filter(e => e.operation === 'edit').length,
      firstMs: first.at, deliveryMs: next.at - a.at, views: r.mcp.filter(m => m.view).map(m => m.view),
      totals: {
        sessions: sessions.length, starts: r.starts.length, requests: r.requests.length, tools: tools.length,
        handleBeforeFirstNext: firstNext.filter(m => m.hadHandleView).length,
        firstNextErrors: firstNext.filter(m => m.err).length,
        session_not_found: count('session_not_found'), submission_handle_required: count('submission_handle_required'),
        evaluation_invalid: count('evaluation_invalid'), dreams: tools.filter(t => t === 'loopforge_dream').length,
        wallMs: r.wallMs, requestMs: sum(r.requests.map(q => q.elapsedMs)),
        ...Object.fromEntries(fields.map(f => [f, sum(r.requests.map(q => q.usage[f]))])),
      },
    };
  });
  const totals: Record<string, number> = {};
  for (const row of details) for (const [key, value] of Object.entries(row.totals)) totals[key] = (totals[key] ?? 0) + value;
  const observations = {
    completed: details.filter(r => r.terminal === 'completed').length,
    exactFiles: details.filter(r => r.exactFile).length,
    freshHandoffs: details.filter(r => r.fresh).length,
    changedSameId: details.filter(r => r.revised).length,
  };
  console.log(JSON.stringify({ arm, observations, totals, details }));
}
