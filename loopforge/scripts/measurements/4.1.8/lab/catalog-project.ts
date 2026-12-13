// Restricted, stdio-only project tools for the synthetic catalog experiment.
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sites, source } from './catalog.ts';
const workspace = process.argv[2];
const files = ['catalog.ts', 'inbox.json'];
const tools = [
  { name: 'read', description: 'Read one project file.', inputSchema: { type: 'object', additionalProperties: false,
    properties: { file: { type: 'string', enum: files } }, required: ['file'] } },
  { name: 'publish', description: 'Replace all four code literals in catalog.ts.', inputSchema: {
    type: 'object', additionalProperties: false, required: sites,
    properties: Object.fromEntries(sites.map(s => [s, { type: 'string', pattern: '^[A-Z]{3,5}$' }])) } },
];
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  let result: unknown = {};
  if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: 'catalog', version: '1' } };
  if (msg.method === 'tools/list') result = { tools };
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    let text = 'Invalid project operation or code.', operation = 'invalid';
    if (name === 'read' && files.includes(args?.file)) {
      operation = args.file;
      text = readFileSync(join(workspace, operation), 'utf8');
    } else if (name === 'publish') {
      try { text = source(args); operation = 'publish'; } catch { /* Reject malformed replacements. */ }
      if (operation === 'publish') writeFileSync(join(workspace, 'catalog.ts'), text);
    }
    appendFileSync(join(workspace, 'operations.jsonl'), JSON.stringify({ at: Date.now(), operation, text }) + '\n');
    result = { content: [{ type: 'text', text }], isError: operation === 'invalid' };
  }
  process.stdout.write(JSON.stringify({ id: msg.id, jsonrpc: '2.0', result }) + '\n');
}
