// Cross-process control: real stdio, file-backed Vault and the default lease duration.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getPolicy } from '../../../../dist/policy.js';
import { FileLoopStore } from '../../../../dist/loop-store.js';
import { evaluation, isolated, loopId, patch } from './lab.ts';

const cli = fileURLToPath(new URL('../../../../dist/cli.js', import.meta.url));
function launch() {
  const env = { ...process.env };
  delete env.LOOPFORGE_MCP_TRACE;
  const child = spawn(process.execPath, [cli, 'mcp'], { env, windowsHide: true, timeout: 20000 });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', text => { diagnostic += text; });
  let id = 0;
  async function call(name: string, args: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name: 'loopforge_' + name, arguments: args } }) + '\n');
    const line = await lines.next();
    assert.ok(!line.done, diagnostic);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.ok(response.result, line.value.slice(0, 600));
    const content = response.result.content;
    const meta = JSON.parse(content.at(-1).text);
    assert.equal(meta.ok, true, content.at(-1).text.slice(0, 600));
    return { meta, prompt: content.length === 2 ? String(content[0].text) : '' };
  }
  return { call, async stop(abrupt: boolean) {
    if (abrupt) child.kill('SIGKILL'); // Only this probe's own, still-open child.
    else child.stdin.end();
    const [code, signal] = await closed;
    if (!abrupt) assert.equal(code, 0, diagnostic);
    else assert.ok(signal || code !== 0, 'Expected ungraceful exit');
  } };
}

async function crash(mode: 'none' | 'effect' | 'full') {
  const policy = getPolicy();
  policy.state_file.enabled = true;
  writeFileSync('loop_policy.json', JSON.stringify(policy));
  const old = 'OLD_DIALECT';
  const update = 'REVISED_DIALECT';
  const writer = launch();
  try {
    const first = await writer.call('start', { loopId, task: 'Configure export.' });
    const held = await writer.call('next', { submissionHandle: first.meta.submissionHandle, evaluation: evaluation(patch(old)) });
    assert.equal(held.meta.level, 'l1');
    if (mode !== 'none') {
      const result = await writer.call('dream', { submissionHandle: held.meta.submissionHandle,
        memory_patch: patch(update), delivery: mode });
      assert.equal(result.meta.dream.applied, true);
      assert.equal(result.meta.dream.delivery, mode);
    }
  } finally { await writer.stop(true); }
  const reader = launch();
  try {
    const { prompt, meta } = await reader.call('resume', { loopId, invocationLost: true });
    assert.equal(meta.round, 2);
    assert.equal(meta.contextReason, 'invocation_recovery');
    assert.equal(meta.level, 'l2');
    assert.match(prompt, /Attempt: 1/);
    assert.equal(prompt.includes(update), mode !== 'none');
    assert.equal(prompt.includes(old), mode === 'none');
    const store = new FileLoopStore();
    const committed = store.listRoundDocuments(loopId);
    assert.deepEqual(committed, [1]);
    assert.ok(!JSON.stringify(store.readRound(loopId, 1)).includes(update));
    return { mode, round: meta.round, level: meta.level, reason: meta.contextReason,
      revised: prompt.includes(update), committed };
  } finally { await reader.stop(false); }
}
const rows = [];
for (const mode of ['none', 'effect', 'full'] as const) rows.push(await isolated(() => crash(mode)));
const output = JSON.stringify(rows, null, 2) + '\n';
if (process.argv.includes('--write')) writeFileSync(new URL('crash.json', import.meta.url), output);
else process.stdout.write(output);
