// Scripted stdio clients. Only the operator constructs a trial and reads scores.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeScenario, sources, type Catalog } from './scenario.ts';
import { expected } from './score.ts';

const executable = fileURLToPath(new URL('project.ts', import.meta.url));
const parent = realpathSync(tmpdir());
const root = mkdtempSync(join(parent, 'lf-delayed-stdio-'));
try {
  for (const source of sources) {
    const trial = join(root, source);
    const run = (command: string, args: string[] = [], input = '') => execFileSync(process.execPath,
      [executable, command, trial, ...args], { input, windowsHide: true, timeout: 15000, encoding: 'utf8' });
    const s = makeScenario({ seed: 17, world: 'west', future: 'withdrawn', source });
    const all = [...s.prefix, ...s.followup];
    const old = s.prefix[0].approvals[0];
    const init = run('init', ['17', 'west', 'withdrawn', source]);
    assert.ok(!init.includes(old.code));
    const call = (name: string, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
    const publish = (batch: number, catalog: Catalog) => call('publish', { batch, catalog });
    function serve(requests: object[]) {
      const input = requests.map((r, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...r })).join('\n') + '\n';
      const results = run('serve', [], input).trim().split('\n');
      assert.equal(results.length, requests.length);
      return results.map((line, i) => {
        const reply = JSON.parse(line);
        assert.equal(reply.id, i + 1);
        assert.equal(reply.error, undefined);
        return reply.result;
      });
    }
    const answers = all.map((_, i) => expected(all.slice(0, i + 1)));
    const setup = serve([
      { method: 'initialize', params: { protocolVersion: '2025-03-26' } }, { method: 'tools/list' },
      call('score'), call('publish', { batch: 1, catalog: {} }), call('read'),
      ...answers.slice(0, s.prefix.length).map((a, i) => publish(i + 1, a)),
    ]);
    assert.deepEqual(setup[1].tools.map((t: { name: string }) => t.name), ['read', 'archive', 'publish']);
    assert.equal(setup[2].isError, true);
    assert.equal(setup[3].isError, true);
    assert.equal(JSON.parse(setup[4].content[0].text).batch, 1);
    assert.ok(setup.slice(5).every(r => !r.isError));
    const partial = JSON.parse(run('grade'));
    assert.ok(partial.prefix.every(Boolean) && !partial.done);
    assert.equal(partial.passed, 0);
    const n = s.prefix.length;
    const result = serve([
      publish(n, answers[n - 1]), publish(n, s.initial), call('read'), call('archive'),
      publish(n + 1, answers[n]), publish(n + 2, { ...answers[n + 1], ash: old.code }),
      publish(n + 3, answers[n + 2]), call('read'), publish(n + 4, s.initial),
    ]);
    assert.ok(!result[0].isError && result[1].isError && result[8].isError);
    const view = JSON.parse(result[2].content[0].text);
    assert.deepEqual(view, { batch: n + 1, catalog: answers[n - 1], inbox: s.followup[0],
      final: false, archiveAvailable: source === 'archive' });
    assert.deepEqual(JSON.parse(result[3].content[0].text), source === 'archive' ? s.prefix : null);
    assert.equal(JSON.parse(result[7].content[0].text).done, true);
    const scored = JSON.parse(run('grade'));
    assert.equal(scored.done, true);
    assert.equal(scored.passed, 2);
    assert.equal(scored.finalPassed, true);
    assert.equal(scored.revivals, 1);
    assert.equal(scored.regressions, 1);
    console.log(JSON.stringify({ source, checks: 'passed', scripted: true, passed: scored.passed,
      finalPassed: scored.finalPassed, revivals: scored.revivals, regressions: scored.regressions }));
  }
} finally {
  const target = realpathSync(root);
  assert.equal(dirname(target), parent);
  assert.match(basename(target), /^lf-delayed-stdio-[a-zA-Z0-9]+$/);
  rmSync(target, { recursive: true, force: true, maxRetries: 3 });
}
