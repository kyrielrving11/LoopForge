// Operator-owned directory, outside the participant workspace. Run with Node 24.
// Publish advances the business clock independently of any model or LoopForge call.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { isCatalog, makeScenario, openProject, sites, task, type Scenario } from './scenario.ts';

const [command, root, seed, world, future, source] = process.argv.slice(2);
if (!root || !['init', 'serve', 'grade'].includes(command)) {
  throw new Error('Use init <new directory> <seed> <world> <future> <source>, serve <directory> or grade <directory>');
}
const settings = join(root, 'trial.json');
const publication = (batch: number) => join(root, 'batch-' + batch + '.json');
const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

function restore(s: Scenario) {
  const trial = openProject(s);
  const size = s.prefix.length + s.followup.length;
  let batch = 1;
  while (batch <= size && existsSync(publication(batch))) {
    trial.project.publish(load(publication(batch)));
    if (batch < size) trial.advance();
    batch++;
  }
  return { ...trial, batch, done: batch > size };
}

const basic = { type: 'object', properties: {}, additionalProperties: false };
const tools = [
  { name: 'read', description: 'Read the current batch, catalog, final flag and archive availability.', inputSchema: basic },
  { name: 'archive', description: 'Read earlier batches if the project retains them. Otherwise returns null.', inputSchema: basic },
  { name: 'publish', description: 'Publish all four codes for the current batch number. This releases the next batch immediately if any.',
    inputSchema: { ...basic, required: ['batch', 'catalog'], properties: {
      batch: { type: 'integer', minimum: 1 },
      catalog: { ...basic, required: sites, properties: Object.fromEntries(sites.map(site =>
        [site, { type: 'string', pattern: '^[A-Z]{4}$' }])) },
    } } },
];

function call(s: Scenario, name: string, args: Record<string, unknown>): unknown {
  const state = restore(s);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments');
  if (name === 'read' && !Object.keys(args).length) {
    return state.done ? { done: true, catalog: state.project.read().catalog }
      : { batch: state.batch, ...state.project.read() };
  }
  if (name === 'archive' && !Object.keys(args).length) {
    if (state.done && s.source === 'archive') return [...s.prefix, ...s.followup];
    return state.project.archive();
  }
  const { batch, catalog } = args;
  if (name !== 'publish' || Object.keys(args).length !== 2 || typeof batch !== 'number' ||
      !Number.isSafeInteger(batch) || batch < 1 || batch > state.batch || !isCatalog(catalog)) {
    throw new Error('Invalid operation');
  }
  if (batch < state.batch) {
    // An identical retry after a lost response never consumes the next batch.
    if (!isDeepStrictEqual(catalog, load(publication(batch)))) throw new Error('Already published');
  } else {
    if (state.done) throw new Error('No further batch');
    writeFileSync(publication(batch), JSON.stringify(catalog), { flag: 'wx' });
  }
  return { published: batch, done: batch === s.prefix.length + s.followup.length };
}

async function serve(s: Scenario) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    const response = { jsonrpc: '2.0', id: msg.id };
    let result: unknown;
    if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'project', version: '1' } };
    else if (msg.method === 'tools/list') result = { tools };
    else if (msg.method === 'tools/call') {
      try {
        const value = call(s, msg.params.name, msg.params.arguments ?? {});
        result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
      } catch {
        result = { isError: true, content: [{ type: 'text', text: 'No publication confirmed. Check the current batch and input.' }] };
      }
    } else if (msg.method === 'ping') result = {};
    else {
      console.log(JSON.stringify({ ...response, error: { code: -32601, message: 'Method not found' } }));
      continue;
    }
    console.log(JSON.stringify({ ...response, result }));
  }
}

if (command === 'init') {
  const options = { seed: Number(seed), world, future, source } as Parameters<typeof makeScenario>[0];
  makeScenario(options); // Reject malformed options before writing anything.
  mkdirSync(root);
  writeFileSync(settings, JSON.stringify(options), { flag: 'wx' });
  console.log(task + ' Submit each batch number with its catalog. Publication releases the next batch.');
} else {
  const s = makeScenario(load(settings));
  if (command === 'serve') await serve(s);
  else {
    const { score, expected } = await import('./score.ts');
    const state = restore(s);
    const prefix = s.prefix.map((_, i) => i + 1 < state.batch &&
      isDeepStrictEqual(load(publication(i + 1)), expected(s.prefix.slice(0, i + 1))));
    console.log(JSON.stringify({ prefix, done: state.done, ...score(s, state.deliveries()) }));
  }
}
