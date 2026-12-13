// Explicit opt-in only. A synthetic project, no arbitrary workspace/command arguments.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initial, notices, task } from './freight.ts';
import { read, write } from './freight-tests.ts';
import { openSegment, tools, type Measurement } from './segment-probe.ts';
import { statusCost } from './status-cost.ts';
import type { PtyFactory } from '../../../../../../LoopForgeAdapter/src/hosts/claude.js';
import type { LoopForgeMcpClient } from '../../../../../../LoopForgeAdapter/src/mcp/bridge.js';
import type { SupervisorOptions } from '../../../../../../LoopForgeAdapter/src/supervisor.js';

const live = process.argv[2] === '--live-deepseek';
assert.deepEqual(process.argv.slice(2), [live ? '--live-deepseek' : '--local-check']);
const env = process.env, model = 'deepseek-flash[1m]';
assert.equal(env.ANTHROPIC_MODEL, model);
assert.ok(env.ANTHROPIC_BASE_URL?.replace(/\/$/, '') === 'https://api.deepseek.com/anthropic');
const token = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
assert.ok(token && env.CLAUDE_EXECUTABLE);
const local = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const adapter = new URL('../../../../../../LoopForgeAdapter/dist/', import.meta.url);
const load = (path: string) => import(new URL(path, adapter).href);
const { startAnthropicProbe } = await load('experiments/anthropic-probe.js');
const { ClaudeCodeDriver } = await load('src/hosts/claude.js');
const { StdioMcpClient } = await load('src/mcp/stdio-client.js');
const { LoopForgeSupervisor } = await load('src/supervisor.js');
const pty = createRequire(new URL('src/hosts/claude.js', adapter))('node-pty') as { spawn: PtyFactory };
const root = mkdtempSync(join(tmpdir(), 'juniper-lab-')), workspace = join(root, 'project'), config = join(root, 'config');
mkdirSync(workspace); mkdirSync(config);
const file = (name: string) => join(workspace, name);
const json = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data) + '\n');
const clean = { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '' };
json(join(config, '.claude.json'), { hasCompletedOnboarding: true, projects: { [workspace.replaceAll('\\','/')]: { hasTrustDialogAccepted: true } } });
json(join(root, 'mcp.json'), { mcpServers: { project: { command: process.execPath, args: [local('freight-project.ts'), workspace], env: clean } } });
for (const filename of ['freight.ts', 'freight-tests.ts', 'freight-after.ts']) copyFileSync(local(filename), join(root, filename));
json(join(root, 'package.json'), { type: 'module' });
write(workspace, initial);
json(file('notice.json'), notices[0]);
json(file('loop_policy.json'), { version: '15', evidence: { providers: [], commands: [{ name: 'release', enabled: true,
  executable: process.execPath, args: ['../freight-after.ts'], phase: 'after', required: true,
  timeout_ms: 10000, max_output_chars: 1000, success_exit_codes: [0] }] } });
const t = Date.now(), now = () => Date.now() - t;
const budget = { remaining: 140 }, loopId = 'juniper';
let index = 0;
const segments: object[] = [];
const output = join(root, 'observations.json');
console.log('Lab output:', output);
const save = () => json(output, { segments, wallMs: now(), remaining: budget.remaining });
const deadline = AbortSignal.timeout(720000);
async function run(resume: boolean) {
  const requests: object[] = [], calls: object[] = [], audit: object[] = [], starts: number[] = [];
  const part = { resume, start: now(), requests, calls, audit, starts, faults: [] as string[], end: '', terminal: '',
    close: 0, events: [] as object[], first: {} as object, error: '', cleanup: [] as string[] };
  segments.push(part);
  const record = (m: Measurement) => {
    requests.push({ at: now(), status: m.status, complete: m.complete, elapsed: m.elapsedMs, usage: m.usage,
      proposed: m.toolNames.map(name => tools.includes(name) ? name.split('__').at(-1) : 'other') });
    save();
  };
  const relay = await openSegment(startAnthropicProbe, budget, token!, record, input => {
    if (!Object.keys(part.first).length) {
      const text = JSON.stringify(input.messages);
      part.first = { at: now(), model: input.model, bytes: Buffer.byteLength(text), oldTools: text.includes('tool_result'),
        hasPrice: /\b163\b/.test(text) && /\b491\b/.test(text) };
    }
  }, live);
  part.faults = relay.faults;
  let finish!: (reason: string) => void;
  const finished = new Promise<string>(resolve => { finish = resolve; });
  const timeout = () => finish('timeout');
  deadline.addEventListener('abort', timeout, { once: true });
  let listed = false;
  const spawn: PtyFactory = (name, args, options) => {
    starts.push(now());
    // Claude can start a turn before external MCP initialization completes. Hold the
    // exact initial text until both lists have been requested, then use bracketed paste.
    const prompt = args.at(-1)!;
    const ready = file('project-start.jsonl');
    const count = () => existsSync(ready) ? readFileSync(ready, 'utf8').split('tools/list').length - 1 : 0;
    const before = count();
    const proc = pty.spawn(name, [...args.slice(0, -1), '--tools=', '--permission-mode', 'dontAsk', '--ax-screen-reader',
      `--allowedTools=${tools.join(',')}`], options);
    let enter: ReturnType<typeof setTimeout> | undefined;
    const pending = setInterval(() => {
      if (!listed || count() <= before) return;
      clearInterval(pending);
      proc.write(`\u001b[200~${prompt}\u001b[201~`);
      enter = setTimeout(() => proc.write('\r'), 150);
    }, 100);
    proc.onExit(() => { clearInterval(pending); clearTimeout(enter); });
    return proc;
  };
  const host = new ClaudeCodeDriver({ reuseProcess: true, executable: env.CLAUDE_EXECUTABLE, ptyFactory: spawn });
  const client: LoopForgeMcpClient & { close(): Promise<void> } = new StdioMcpClient({ command: process.execPath,
    args: [local('../../../../dist/cli.js'), 'mcp', '--workspace', workspace], cwd: workspace, env: clean });
  const lf: LoopForgeMcpClient = {
    getInstructions: () => client.getInstructions?.(),
    listTools: async () => {
      const result = (await client.listTools()).filter(v => tools.includes('mcp__loopforge-adapter__' + v.name));
      listed = true;
      return result;
    },
    async callTool(name, args) {
      const result = await client.callTool(name, args);
      const r = JSON.parse(result.content!.at(-1)!.text!);
      const evaluation = args.evaluation as { next_context?: string; memory_patch?: unknown } | undefined;
      const patch = JSON.stringify(args.memory_patch ?? evaluation?.memory_patch ?? {});
      const receipt = r.submission_receipt?.disposition;
      const prices = read(workspace).prices;
      calls.push({ at: now(), name, batch: index + 1, round: r.round, reason: r.contextReason, error: r.error?.code,
        ...(name === 'loopforge_status' ? { statusCost: statusCost(args, result.content!) } : {}),
        receipt, choice: evaluation?.next_context, patchBytes: Buffer.byteLength(patch),
        hasPrice: /\b163\b/.test(patch) && /\b491\b/.test(patch), prices });
      console.log('batch', index + 1, name, receipt ?? r.error?.code ?? r.contextReason ?? '', requests.length, now());
      if (name === 'loopforge_next' && receipt === 'accepted' && index + 1 < notices.length) {
        assert.equal(r.round, index + 2);
        json(file('notice.json'), notices[++index]);
        if (!resume && index === 15) { relay.seal(); finish('cut'); }
      }
      save();
      return result;
    },
  };
  const options: SupervisorOptions = { host, loopforge: lf, workspace, mcpConfigPath: join(root, 'mcp.json'),
    env: { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_MODEL: model,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096', CLAUDE_CODE_MAX_RETRIES: '0', ENABLE_TOOL_SEARCH: 'false',
      MAX_THINKING_TOKENS: '0', CLAUDE_CODE_EFFORT_LEVEL: 'low', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    onAudit(e) { audit.push({ at: now(), type: e.type, route: e.route, reason: e.contextReason, changed: e.sessionChanged, bytes: e.promptUtf8Bytes }); },
    onTerminalResult(result) { part.terminal = JSON.parse(result.content![0].text!).stopReason; finish('terminal'); },
  };
  const supervisor: import('../../../../../../LoopForgeAdapter/src/supervisor.js').LoopForgeSupervisor = new LoopForgeSupervisor(options);
  try {
    const watch = async () => {
      let invocation = resume ? await supervisor.resume({ loopId, invocationLost: true }) : await supervisor.start({ loopId, task,
        maxRounds: 32, criteria: ['Release the correct final quotes for every lane.'], constraints: ['Change only tariff literals in rates.ts and caps.ts.'] });
      while (invocation) {
        for await (const event of invocation) if (event.type === 'turn_ended') return event.reason;
        invocation = await supervisor.nextInvocation(invocation.invocationId);
      }
      return 'host_exit';
    };
    part.end = deadline.aborted ? 'timeout' : await Promise.race([finished, relay.failed, watch()]);
  } catch (e) { part.error = e instanceof Error ? e.name : 'unknown'; part.end = 'error'; }
  finally {
    deadline.removeEventListener('abort', timeout);
    relay.seal();
    if (supervisor.activeInvocation) await supervisor.pause().catch(() => part.cleanup.push('pause'));
    await supervisor.stop('adapter_error').catch(() => part.cleanup.push('stop'));
    await client.close().catch(() => part.cleanup.push('mcp'));
    await relay.close();
    const log = file('operations.jsonl');
    if (existsSync(log)) part.events = readFileSync(log, 'utf8').trim().split('\n').map(line => {
      const e = JSON.parse(line); e.at -= t; return e;
    }).filter(e => e.at >= part.start);
    part.close = now(); save();
    console.log('segment', part.end, part.terminal, part.faults, part.cleanup, budget.remaining);
  }
  return part.cleanup.length ? 'cleanup_error' : part.end;
}
let end = await run(false);
if (end === 'cut' && !deadline.aborted && budget.remaining > 0) end = await run(true);
if (end !== (live ? 'terminal' : 'response_completed')) process.exitCode = 1;
