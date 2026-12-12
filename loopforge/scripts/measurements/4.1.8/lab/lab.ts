// Research only: exercise the MCP dispatcher, not a reimplementation of its handlers.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '../../../../dist/mcp/server.js';
import { getPolicy, resetPolicy } from '../../../../dist/policy.js';
import { MemoryLoopStore } from '../../../../dist/tests/_helpers.js';

export const bytes = (v: unknown) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v));
export const loopId = 'lab-export';
export const patch = (text: string) => ({ upsert: [{ id: 'dialect', text }] });
export const evaluation = (memory_patch: object, fresh = false) => ({
  outcome: 'partial', should_continue: true,
  next_context: fresh ? 'fresh_invocation' : 'same_invocation', memory_patch,
});

type Tool = { name: string; description: string; inputSchema: { properties: Record<string, unknown> }; outputSchema: object };
type Meta = {
  ok: boolean; error?: { code: string }; submissionHandle?: object; round?: number;
  level?: string; contextReason?: string; requestId?: string; warnings?: string[];
  dream?: { applied: boolean; delivery: string; reason: string };
  timeline?: { memory_upserted_ids: string[] }[];
};
// The transport entry point is private. Keep that dependency local to the probe.
interface Transport {
  dispatch(req: { method: 'initialize' }): Promise<{ instructions: string; serverInfo: { version: string } }>;
  dispatch(req: { method: 'tools/list' }): Promise<{ tools: Tool[] }>;
  dispatch(req: { method: 'tools/call'; params: { name: string; arguments: object } }): Promise<{ content: { text: string }[] }>;
}
class ObservedStore extends MemoryLoopStore {
  saves = 0;
  override writeSession(...args: Parameters<MemoryLoopStore['writeSession']>) {
    this.saves++;
    super.writeSession(...args);
  }
}
export class Lab {
  readonly store = new ObservedStore();
  server = new McpServer(this.store);
  handle?: object;
  get rpc() { return this.server as unknown as Transport; }
  async reconnect() {
    await this.server.shutdown();
    this.server = new McpServer(this.store);
  }
  async call(tool: string, input: object, allowError = false) {
    const args = ['dream', 'next', 'operator_assist'].includes(tool)
      ? { submissionHandle: this.handle, ...input } : input;
    const { content } = await this.rpc.dispatch({ method: 'tools/call',
      params: { name: 'loopforge_' + tool, arguments: args } });
    const raw = content.at(-1)!.text;
    const meta = JSON.parse(raw) as Meta;
    if (!allowError) assert.equal(meta.ok, true, raw.slice(0, 400));
    if (meta.submissionHandle) this.handle = meta.submissionHandle;
    const prompt = content.length === 2 ? content[0].text : '';
    const total = bytes(args) + bytes(raw) + bytes(prompt);
    return { meta, prompt, raw, total };
  }
}
export async function experiment<T>(run: (lab: Lab) => Promise<T>) {
  const lab = new Lab();
  try { return await run(lab); } finally { await lab.server.shutdown(); }
}
// Only run as an isolated CLI. No project policy, Git worktree or file-backed Vault.
export async function isolated<T>(run: () => Promise<T>) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'loopforge-lab-'));
  try {
    process.chdir(dir);
    resetPolicy();
    const policy = getPolicy();
    policy.evidence.providers = [];
    policy.evidence.commands = [];
    policy.state_file.enabled = false;
    return await run();
  } finally {
    resetPolicy();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
}
