// The experiment owns the probe, never the runtime. One relay per host segment;
// the ONLY object shared by relays is the remaining request budget.
export const tools = ['mcp__project__read', 'mcp__project__edit', 'mcp__project__test',
  ...['status', 'next', 'dream'].map(t => `mcp__loopforge-adapter__loopforge_${t}`)];
export type Input = { model: string; messages: unknown; tools?: { name: string }[] };
export type Measurement = { status: number; elapsedMs: number; complete: boolean; toolNames: string[];
  usage: Partial<Record<'input_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens' | 'output_tokens', number>> | null };
type Open = (options: { upstream?: URL; maximumRequests: number; requestTimeoutMs: number; maximumOutputTokens: number;
  inspect(input: Input): void; measured(m: Measurement): void; onFailure(m: Measurement): void;
  localReply?(): { text: string } }) => Promise<{ url: string; failed: Promise<never>; close(): Promise<void> }>;
export async function openSegment(open: Open, budget: { remaining: number }, secret: string,
  record: (m: Measurement) => void, inspected: (input: Input) => void, online = false) {
  if (budget.remaining < 1) throw Error('Probe budget');
  let closing = false;
  const faults: string[] = [];
  const relay = await open({ maximumRequests: budget.remaining, requestTimeoutMs: 60000, maximumOutputTokens: 4096,
    ...(online ? { upstream: new URL('https://api.deepseek.com/anthropic') } : { localReply: () => ({ text: 'fixture' }) }),
    measured: record, onFailure: record,
    inspect(input) {
      const fail = (category: string): never => { throw Error(`Probe ${category}`); };
      if (budget.remaining <= 0) fail('budget');
      budget.remaining--;
      if (closing) fail('closing');
      const body = JSON.stringify(input);
      if (!/^deepseek-flash(?:\[1m\])?$/.test(input.model)) fail('model');
      const names = new Set(input.tools?.map(t => t.name));
      if (input.tools?.length !== tools.length || !tools.every(t => names.has(t))) {
        const missing = tools.filter(t => !names.has(t)).map(t => t.split('__').at(-1));
        faults.push(`tool-count:${input.tools?.length ?? 0};missing:${missing.join(',')}`);
        fail('tools');
      }
      if (body.includes(secret) || /LoopforgeJiHe|<claude_md>|<user-memory>|<project-memory>/i.test(body)) fail('scope');
      if (!body.includes('Juniper freight')) fail('task');
      inspected(input);
    } });
  // A failure may arrive after the cut won the race. Preserve it on THIS segment.
  void relay.failed.catch((e: Error) => {
    const label = /^(Probe (budget|closing|model|tools|scope|task)|Provider HTTP \d+; body withheld)$/.test(e.message)
      ? e.message : e.message.startsWith('Provider request timed out') ? 'timeout' : 'other';
    faults.push(label);
  });
  return { url: relay.url, failed: relay.failed, faults, seal() { closing = true; },
    async close() { closing = true; await relay.close(); } };
}
