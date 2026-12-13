import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { lanes, render } from './freight.ts';

const root = process.argv[2];
const basic = { type: 'object', additionalProperties: false, properties: {} };
const tools = [
  { name: 'read', description: 'Current notice, rates.ts and caps.ts.', inputSchema: basic },
  { name: 'test', description: 'Run current quote smoke tests.', inputSchema: basic },
  { name: 'edit', description: 'Set one or more lanes to [fixed, perBox, cap] in rates.ts and caps.ts. Returns smoke test results.',
    inputSchema: { ...basic, minProperties: 1, properties: Object.fromEntries(lanes.map(k => [k, {
      type: 'array', minItems: 3, maxItems: 3, items: { type: 'integer', minimum: 0, maximum: 999 },
    }])) } },
];
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  if (['initialize', 'tools/list'].includes(msg.method)) {
    appendFileSync(join(root, 'project-start.jsonl'), JSON.stringify({ at: Date.now(), method: msg.method }) + '\n');
  }
  let result: unknown;
  if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: 'freight', version: '1' } };
  if (msg.method === 'tools/list') result = { tools };
  if (msg.method === 'tools/call') {
    const { read, test, write } = await import('./freight-tests.ts');
    const { name, arguments: args = {} } = msg.params;
    const { files, prices, notice } = read(root);
    let valid = !!args && typeof args === 'object' && !Array.isArray(args);
    if (valid && name === 'edit') {
      valid = Object.keys(args).length > 0;
      try { render({ ...prices, ...args }); } catch { valid = false; }
      if (valid) write(root, { ...prices, ...args });
    } else valid = valid && ['read', 'test'].includes(name) && !Object.keys(args).length;
    const after = read(root).prices;
    const smoke = valid && name !== 'read' ? await test(after, notice.batch) : undefined;
    const body = valid ? smoke ?? { notice, files } : 'Invalid operation or values.';
    appendFileSync(join(root, 'operations.jsonl'), JSON.stringify({ at: Date.now(), batch: notice.batch,
      op: valid ? name : 'invalid', prices: after, smoke }) + '\n');
    result = { content: [{ type: 'text', text: JSON.stringify(body) }], isError: !valid };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
}
