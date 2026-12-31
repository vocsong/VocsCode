/** The road from a harness to a bot's tools: the packaged stdio server, its capability, and Pi's gate and launch. */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideToolCall } from '../resources/pi/subagent-gate';
import { preparePiLaunch } from '../src/main/harness/pi-launch';
import { SessionEndpoints } from '../src/main/mcp/session-endpoints';
import { defaultSettings } from '../src/main/settings';
import { BUILTIN_READ_ONLY_TOOLS } from '../src/shared/builtin-tools';
import type { SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

vi.mock('../src/main/pi-agents', () => ({ installPiAgentOverrides: vi.fn() }));

const server = path.join(__dirname, '..', 'resources', 'mcp', 'vocs-bots.mjs');
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => { for (const child of children.splice(0)) child.kill(); });

/** Speaks MCP to the packaged server the way a harness does. */
function client(env: Record<string, string>) {
  const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } });
  children.push(child);
  const waiting = new Map<number, (reply: { result?: any; error?: unknown }) => void>();
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const reply = JSON.parse(line) as { id: number; result?: any; error?: unknown };
    waiting.get(reply.id)?.(reply);
  });
  let id = 0;
  return (method: string, params: object = {}) => new Promise<{ result?: any; error?: unknown }>((resolve) => {
    waiting.set(++id, resolve);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

describe('the stdio server', () => {
  it('offers exactly the tools the app trusts, relays calls and results, and does not queue behind a slow one', async () => {
    const endpoints = new SessionEndpoints({ bytes: 256 * 1024, answerMs: 5000 });
    let release: () => void = () => undefined;
    const handled = vi.fn(async (input: unknown) => {
      const { tool } = input as { tool: string };
      if (tool === 'start_job') await new Promise<void>((resolve) => { release = resolve; });
      return JSON.stringify({ ok: tool !== 'forget', text: `did ${tool}` });
    });
    const endpoint = (await endpoints.open('chat', () => true, handled))!;
    const ask = client({ VOCS_BOTS_URL: endpoint.url, VOCS_BOTS_TOKEN: endpoint.token });
    const { tools } = (await ask('tools/list')).result as { tools: { name: string; inputSchema?: { properties?: Record<string, { enum?: string[] }> }; _meta?: object }[] };
    expect(tools.map((tool) => tool.name).sort()).toEqual(BUILTIN_READ_ONLY_TOOLS['vocs-bots']!.filter((name) => name !== 'submit_candidate').sort());
    // Claude Code hides MCP tools behind a search unless each one says otherwise.
    expect(tools.every((tool) => JSON.stringify(tool._meta) === '{"anthropic/alwaysLoad":true}')).toBe(true);
    expect(tools.find((tool) => tool.name === 'message_job')?.inputSchema?.properties?.mode?.enum).toEqual(['steer', 'queue']);

    const slow = ask('tools/call', { name: 'start_job', arguments: { title: 'x' } });
    expect((await ask('tools/call', { name: 'list_jobs' })).result).toEqual({ content: [{ type: 'text', text: 'did list_jobs' }] });
    await vi.waitFor(() => expect(handled).toHaveBeenCalledWith({ tool: 'start_job', args: { title: 'x' } }, expect.any(Function)));
    release();
    expect((await slow).result).toEqual({ content: [{ type: 'text', text: 'did start_job' }] });
    expect((await ask('tools/call', { name: 'forget', arguments: { memory: 'x' } })).result).toMatchObject({ isError: true });
    expect((await ask('tools/call', { name: 'rm_rf' })).error).toBeDefined();

    // The runtime went away: the same capability opens nothing.
    endpoints.revoke('chat');
    expect((await ask('tools/call', { name: 'list_jobs' })).result).toMatchObject({ isError: true });
    expect(handled).toHaveBeenCalledTimes(3);
  });

  it('offers the builder of a job one tool, which only names a commit', async () => {
    const endpoints = new SessionEndpoints();
    const handled = vi.fn(async () => JSON.stringify({ ok: true, text: 'handed over' }));
    const endpoint = (await endpoints.open('job', () => true, handled))!;
    const ask = client({ VOCS_BOTS_URL: endpoint.url, VOCS_BOTS_TOKEN: endpoint.token, VOCS_BOTS_FOR: 'job' });
    const { tools } = (await ask('tools/list')).result as { tools: { name: string; inputSchema: object }[] };
    expect(tools.map(({ name, inputSchema }) => [name, inputSchema])).toEqual([['submit_candidate', { type: 'object', additionalProperties: false, required: ['commit'], properties: { commit: expect.anything() } }]]);
    expect((await ask('tools/call', { name: 'start_job', arguments: {} })).error).toBeDefined();
    expect((await ask('tools/call', { name: 'submit_candidate', arguments: { commit: 'abcdef1' } })).result).toEqual({ content: [{ type: 'text', text: 'handed over' }] });
    expect(handled).toHaveBeenCalledExactlyOnceWith({ tool: 'submit_candidate', args: { commit: 'abcdef1' } }, expect.any(Function));
    endpoints.revoke('job');
  });

  it('answers nobody without the exact capability, and never a web page', async () => {
    const endpoints = new SessionEndpoints();
    const handled = vi.fn(async () => '{}');
    const { url, token } = (await endpoints.open('chat', () => true, handled))!;
    const post = (headers: Record<string, string>) => fetch(url, { method: 'POST', headers, body: '{}' }).then((response) => response.status);
    expect(await post({})).toBe(403);
    expect(await post({ authorization: 'Bearer wrong' })).toBe(403);
    expect(await post({ authorization: `Bearer ${token}`, origin: 'https://example.com' })).toBe(403);
    expect(handled).not.toHaveBeenCalled();
    expect(await post({ authorization: `Bearer ${token}` })).toBe(200);
    endpoints.revoke('chat');
  });
});

describe('Pi', () => {
  it('blocks every change in a conversation and lets the bot’s own tools through', async () => {
    const own = new Set(BUILTIN_READ_ONLY_TOOLS['vocs-bots']!.map((tool) => `mcp__vocs_bots__${tool}`));
    const decide = (tool: string, conversationOnly = true) => decideToolCall({ tool, input: { command: 'git status', path: 'a' }, cwd: os.tmpdir(), mode: 'full-auto', sessionAllowed: new Set(['bash', 'edit']), readOnlyMcp: own, conversationOnly });
    // `deploy` stands for a tool a user's own Pi extension adds: nothing says what it does, so it stays out.
    for (const tool of ['bash', 'powershell', 'edit', 'write', 'deploy', 'subagent', 'mcp__github__create_issue', 'read_mcp_resource']) expect((await decide(tool)).action, tool).toBe('block');
    for (const tool of ['read', 'grep', 'find', 'ls', 'rg', 'glob', 'ask_user', 'mcp__vocs_bots__start_job']) expect((await decide(tool)).action, tool).toBe('allow');
    expect((await decide('deploy', false)).action, 'an ordinary session keeps its extensions').toBe('allow');
  });

  it('starts a conversation without the extensions that delegate or schedule on their own', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bot-pi-'));
    const settings = defaultSettings();
    const launch = (conversationOnly: boolean, reportsToBot = false) => preparePiLaunch(makeTestHarnessContext({
      session: () => ({ cwd, config: { projectRoot: cwd, harness: 'pi' }, harnessRef: {} }) as SessionMeta,
      settings: () => settings, mcpServers: async () => [], permissionMode: () => 'plan', ...(conversationOnly ? { conversationOnly } : {}), ...(reportsToBot ? { reportsToBot } : {}),
      runtime: { resolve: () => ({ path: process.execPath }), resource: (...parts: string[]) => path.join(cwd, ...parts) }, sessionDir: cwd
    }), { extensionNonce: 'nonce', fastModeRequested: false });
    try {
      const chat = await launch(true);
      const ordinary = await launch(false);
      for (const name of ['vocs-code-subagents.ts', 'vocs-code-schedule.ts']) {
        expect(chat.args.join('\n'), name).not.toContain(name);
        expect(ordinary.args.join('\n'), name).toContain(name);
      }
      // An ordinary session skips this one when the user's own Pi profile already has it.
      expect(chat.args.join('\n')).not.toContain('builder-wake.ts');
      expect(chat.args.join('\n')).toContain('vocs-code-approvals.ts');
      expect(chat.args.join('\n')).toContain('vocs-code-tools.ts');
      expect(chat.env.VOCS_CODE_REPORTS_TO_BOT).toBe('0');
      expect([chat.env.VOCS_CODE_CONVERSATION_ONLY, ordinary.env.VOCS_CODE_CONVERSATION_ONLY]).toEqual(['1', '0']);
      // A job's questions go in its reply, so it isn't given the tool that asks the user.
      expect([(await launch(false, true)).env.VOCS_CODE_REPORTS_TO_BOT, ordinary.env.VOCS_CODE_REPORTS_TO_BOT]).toEqual(['1', '0']);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});
