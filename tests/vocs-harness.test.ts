/**
 * Vocs Harness (`vh`) behind the ACP adapter. The child process is fake, but the payloads are the ones
 * vh 0.1.0 sends (recorded from the real binary), and the real ACP SDK frames and dispatches them.
 */
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdapter } from '../src/main/harness/registry';
import type { ApprovalDraft } from '../src/main/harness/types';
import { isPlainVocsHarnessCommand, isVocsHarnessReadOnlyMcp, listVocsHarnessModels, vocsHarnessEnv } from '../src/main/harness/vocs-harness';
import { decodeVocsHarnessModel, parseVocsHarnessModels } from '../src/main/harness/vocs-harness-models';
import { emptyUsage } from '../src/main/models/static-models';
import { RuntimeResolver } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';
import type { PermissionMode, SessionEvent, SessionMeta, TranscriptItem } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

type Json = Record<string, any>;
const spawned = vi.hoisted(() => ({ calls: [] as { file: string; args: string[]; env: NodeJS.ProcessEnv }[], children: [] as unknown[] }));
vi.mock('../src/main/harness/spawn', () => ({
  spawnTool: (file: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    spawned.calls.push({ file, args, env: opts.env });
    return spawned.children.shift();
  },
  // As the real one does: whatever is not written by then never reaches vh.
  shutdownChild: async (child: { stdin: PassThrough }) => { child.stdin.end(); }, killTree: async () => undefined, quoteWin: (arg: string) => arg, usesWindowsCommandShim: () => false
}));

/** Runs while the adapter checks a real path: the moment a tier change can slip in. */
const pathCheck = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }));
vi.mock('../src/main/harness/permissions', async (original) => {
  const real = await original<typeof import('../src/main/harness/permissions')>();
  return { ...real, requiresPathApproval: async (cwd: string, file: string) => { const outside = await real.requiresPathApproval(cwd, file); pathCheck.during?.(); return outside; } };
});

const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const select = (id: string, category: string, currentValue: string, values: string[]) =>
  ({ type: 'select', id, name: id, category, currentValue, options: values.map((value) => ({ value, name: value })) });
const ONCE = { optionId: 'once', name: 'Allow once', kind: 'allow_once' };
const DECLINE = { optionId: 'decline', name: 'Decline', kind: 'reject_once' };
const LASTING = [
  { optionId: 'session', name: 'Allow this in this session', kind: 'allow_always' },
  { optionId: 'project', name: 'Allow this in this project', kind: 'allow_always' }
];
/** What vh asks about: `lasting: false` is how it marks a protected file or one of the user's `ask` rules. */
const ask = (toolCall: Json, lasting = true) => ({ toolCall: { toolCallId: 't1', status: 'pending', ...toolCall }, options: [ONCE, ...(lasting ? LASTING : []), DECLINE] });

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-harness-'));
  spawned.calls.length = 0;
  for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY']) vi.stubEnv(key, '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  pathCheck.during = undefined;
  await fs.rm(dir, { recursive: true, force: true });
});

async function harness(mode: PermissionMode, opts: { decide?: (draft: ApprovalDraft) => string; meta?: Partial<SessionMeta>; agentName?: string; refuseMode?: string; resumeUsage?: Json; resumeError?: string; servers?: string[]; start?: boolean } = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: 1, kill: vi.fn() });
  spawned.children.push(child);
  const requests: { method: string; params: Json }[] = [];
  const waiting = new Map<string, (result: Json) => void>();
  let promptId: unknown;
  let next = 0;
  const write = (message: Json) => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const configOptions = [select('model', 'model', 'anthropic/claude-opus-5-6', ['anthropic/claude-opus-5-6', 'openrouter/z-ai/glm-5']), select('effort', 'thought_level', 'high', ['low', 'high', 'max'])];
  const modes = { currentModeId: 'default', availableModes: MODES.map((id) => ({ id, name: id })) };
  const answer = (method: string, params: Json): Json => {
    if (method === 'initialize') return { protocolVersion: 1, agentInfo: { name: opts.agentName ?? 'vocs-harness', version: '0.1.0' }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } };
    if (method === 'session/new') return { sessionId: 'vh-1', modes, configOptions };
    if (method === 'session/resume') {
      if (opts.resumeError) throw new Error(opts.resumeError);
      // vh repeats the totals after its answer, unless the session has no messages. Late on purpose:
      // nothing may be sent before they are in.
      if (opts.resumeUsage) setTimeout(() => write({ method: 'session/update', params: { sessionId: 'vh-1', update: { sessionUpdate: 'usage_update', used: 100, size: 1000, ...opts.resumeUsage } } }), 50);
      return { modes, configOptions };
    }
    if (method === 'session/set_mode' && params.modeId === opts.refuseMode) throw new Error('no such mode');
    if (method === 'session/set_config_option') {
      if (String(params.value).startsWith('openai/')) throw new Error('There are no credentials for openai.');
      return { configOptions: configOptions.map((option) => option.id === params.configId ? { ...option, currentValue: params.value } : option) };
    }
    return {};
  };
  let buffer = '';
  child.stdin.on('data', (data: Buffer) => {
    buffer += data.toString();
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end)) as Json;
      buffer = buffer.slice(end + 1);
      if (!message.method) { waiting.get(message.id)?.(message.result); continue; }
      requests.push({ method: message.method, params: message.params });
      if (message.method === 'session/prompt') { promptId = message.id; continue; }
      if (message.id === undefined) continue;
      try { write({ id: message.id, result: answer(message.method, message.params) }); }
      catch (error) { write({ id: message.id, error: { code: -32602, message: error instanceof Error ? error.message : 'failed' } }); }
    }
  });

  const meta: SessionMeta = {
    id: 's1', title: 't', createdAt: 0, updatedAt: 0, cwd: dir, status: 'idle', harnessRef: {}, usage: emptyUsage(),
    ...opts.meta, config: { harness: 'vocs-harness', projectRoot: dir, permissionMode: mode, ...opts.meta?.config }
  };
  const approvals: ApprovalDraft[] = [];
  const events: SessionEvent[] = [];
  const items = new Map<string, TranscriptItem>();
  const settings = defaultSettings();
  const adapter = createAdapter('vocs-harness', makeTestHarnessContext({
    session: () => meta, settings: () => settings, sessionDir: path.join(dir, 'session'),
    runtime: { runtimePaths: { appRuntimeDir: dir }, resolve: () => ({ path: 'C:/fake/vh.exe', source: 'system' }) },
    permissionMode: () => meta.config.permissionMode,
    getApiKey: async (id) => id === 'deepseek' ? 'stored-key' : undefined,
    appInstructions: async () => 'App rules.',
    mcpServers: async () => (opts.servers ?? []).map((id) => ({ def: { id, transport: 'http' as const, url: 'http://127.0.0.1:1/' }, missing: [], secretEnvKeys: [], secretHeaderKeys: [] })),
    emit: (event) => { events.push(event); if (event.type === 'item.upsert') items.set(event.item.id, event.item); },
    requestApproval: async (draft) => { approvals.push(draft); return { optionId: opts.decide?.(draft) ?? 'decline' }; },
    updateRef: (patch) => { Object.assign(meta.harnessRef, patch); },
    updateMeta: (patch) => { Object.assign(meta, patch); }
  }));
  if (opts.start !== false) {
    await adapter.start();
    await adapter.send({ text: 'go' });
    await vi.waitFor(() => expect(promptId).toBeDefined());
  }
  return {
    adapter, meta, approvals, events, items, requests,
    update: (update: Json) => write({ method: 'session/update', params: { sessionId: 'vh-1', update } }),
    finish: async (usage?: Json) => { write({ id: promptId, result: { stopReason: 'end_turn', usage } }); await vi.waitFor(() => expect(adapter.busy).toBe(false)); },
    permission: async (request: Json): Promise<string> => {
      const id = `ask-${++next}`;
      const result = await new Promise<Json>((resolve) => { waiting.set(id, resolve); write({ id, method: 'session/request_permission', params: { sessionId: 'vh-1', ...request } }); });
      return result.outcome.optionId ?? result.outcome.outcome;
    },
    modes: () => requests.filter((r) => r.method === 'session/set_mode').map((r) => r.params.modeId),
    prompts: () => requests.filter((r) => r.method === 'session/prompt').map((r) => r.params.prompt[0].text),
    /** The tier as the session manager changes it: the setting first, then the adapter. */
    setTier: (tier: PermissionMode) => { meta.config.permissionMode = tier; return adapter.setPermissionMode(tier); }
  };
}

const edit = (file: string) => ({ name: 'write', title: `Write ${path.basename(file)}`, kind: 'edit', locations: [{ path: file }], rawInput: { path: file } });
const bash = (command: string) => ({ name: 'bash', title: command, kind: 'execute', locations: [], rawInput: { command } });
/** A shell request as vh words it: the first problem only, and the rules that would cover the line. */
const shell = (command: string, rules: string, reason = 'runs a command') => ({
  toolCall: { toolCallId: 't1', status: 'pending', ...bash(command), content: [{ type: 'content', content: { type: 'text', text: `This ${reason}.` } }] },
  options: [ONCE, ...['session', 'project'].map((scope) => ({ optionId: scope, name: `Allow ${rules} in this ${scope}`, kind: 'allow_always' })), DECLINE]
});
const mcp = (tool: string) => ({ name: 'mcp', title: tool, kind: 'other', locations: [], rawInput: { tool, arguments: {} } });

describe('launch', () => {
  it('starts `vh acp` with the session prompt in a file and stored keys in the environment only', async () => {
    const h = await harness('ask', { meta: { config: { harness: 'vocs-harness', projectRoot: '', permissionMode: 'ask', appendSystemPrompt: 'Session rules.' } } });
    const [{ file, args, env }] = spawned.calls;
    const prompt = path.join(dir, 'session', 'append-system-prompt.txt');
    expect([file, ...args]).toEqual(['C:/fake/vh.exe', 'acp', '--append-system-prompt', `@${prompt}`]);
    expect(await fs.readFile(prompt, 'utf8')).toBe('App rules.\n\nSession rules.');
    expect(env.DEEPSEEK_API_KEY).toBe('stored-key');
    expect(h.requests[0].params.clientCapabilities).toMatchObject({ elicitation: { form: {} }, session: { notices: {}, compaction: {} } });
  });

  it('refuses another program at the vh path', async () => {
    const h = await harness('ask', { agentName: 'something-else', start: false });
    await expect(h.adapter.start()).rejects.toThrow(/not Vocs Harness/);
    expect(h.requests.map((r) => r.method)).toEqual(['initialize']);
  });

  it('selects the chosen model by its full name, and fails instead of answering with another one', async () => {
    const config = (provider: string, model: string) => ({ meta: { config: { harness: 'vocs-harness' as const, projectRoot: '', permissionMode: 'ask' as const, model: { provider, model } } } });
    const h = await harness('ask', config('openrouter', 'z-ai/glm-5'));
    expect(h.requests.find((r) => r.method === 'session/set_config_option')?.params).toMatchObject({ configId: 'model', value: 'openrouter/z-ai/glm-5' });
    expect(h.meta.activeModel).toEqual({ provider: 'openrouter', model: 'z-ai/glm-5' });
    // The picker keeps the detailed catalog: the session itself only knows ids.
    expect(h.events.some((event) => event.type === 'models')).toBe(false);
    const missing = await harness('ask', { ...config('openai', 'gpt-6'), start: false });
    await expect(missing.adapter.start()).rejects.toThrow(/could not use gpt-6: .*no credentials for openai/);
  });
});

describe('permission tiers', () => {
  const modes: [PermissionMode, string][] = [['plan', 'plan'], ['ask', 'default'], ['accept-edits', 'default'], ['auto', 'acceptEdits'], ['full-auto', 'bypassPermissions']];
  it.each(modes)('%s runs vh in %s, from the start and when changed to', async (tier, modeId) => {
    expect((await harness(tier)).modes()).toEqual([modeId]);
    const other = await harness(tier === 'plan' ? 'ask' : 'plan');
    await other.setTier(tier);
    expect(other.modes().at(-1)).toBe(modeId);
  });

  it('passes a tier change on during a turn', async () => {
    const h = await harness('full-auto');
    await h.setTier('ask');
    expect(h.modes()).toEqual(['bypassPermissions', 'default']);
    expect(h.adapter.busy).toBe(true);
  });

  it('stops vh when a tier change is not confirmed, mid-turn or idle', async () => {
    const h = await harness('full-auto', { refuseMode: 'plan' });
    // Resolves, so the session manager records and shows the tier the next start has to apply.
    await h.setTier('plan');
    expect(h.adapter.busy).toBe(false);
    expect([...h.items.values()].filter((i) => i.kind === 'turn')).toMatchObject([{ status: 'interrupted' }]);
    expect(h.events.at(-1)).toMatchObject({ type: 'status', status: 'stopped' });

    const idle = await harness('full-auto', { refuseMode: 'plan' });
    await idle.finish();
    await idle.setTier('plan');
    // The next message needs a new process, never the one still in the looser mode.
    spawned.children.push(undefined);
    await expect(idle.adapter.send({ text: 'again' })).rejects.toThrow();
    expect(idle.requests.filter((r) => r.method === 'session/prompt')).toHaveLength(1);
  });

  it('does not start in a mode vh refuses', async () => {
    const h = await harness('plan', { refuseMode: 'plan', start: false });
    await expect(h.adapter.start()).rejects.toThrow();
    await expect(h.adapter.interrupt?.()).resolves.toBeUndefined();
    expect(h.meta.harnessRef.acpSessionId).toBeUndefined();
  });

  it('answers what vh asks according to the tier', async () => {
    const outside = path.join(path.dirname(dir), 'elsewhere.txt');
    const cases: [string, Json, Record<PermissionMode, 'once' | 'decline' | 'asks'>][] = [
      ['web page', ask({ name: 'web_fetch', title: 'Fetch', kind: 'fetch', locations: [] }), { plan: 'once', ask: 'once', 'accept-edits': 'once', auto: 'once', 'full-auto': 'once' }],
      ['read the user wants asked', ask({ name: 'read', title: 'Read .env', kind: 'read', locations: [] }, false), { plan: 'asks', ask: 'asks', 'accept-edits': 'asks', auto: 'asks', 'full-auto': 'once' }],
      ['project edit', ask(edit(path.join(dir, 'a.txt'))), { plan: 'decline', ask: 'asks', 'accept-edits': 'once', auto: 'once', 'full-auto': 'once' }],
      ['outside edit', ask(edit(outside)), { plan: 'decline', ask: 'asks', 'accept-edits': 'asks', auto: 'asks', 'full-auto': 'once' }],
      ['protected edit', ask(edit(path.join(dir, '.npmrc')), false), { plan: 'decline', ask: 'asks', 'accept-edits': 'asks', auto: 'asks', 'full-auto': 'once' }],
      ['command', shell('npm test', 'Bash(npm test:*)'), { plan: 'decline', ask: 'asks', 'accept-edits': 'asks', auto: 'once', 'full-auto': 'once' }],
      ['command that also writes a protected file', shell('npm test && echo x >> .npmrc', 'Bash(npm test && echo x >> .npmrc)'), { plan: 'decline', ask: 'asks', 'accept-edits': 'asks', auto: 'asks', 'full-auto': 'once' }],
      ['dangerous command', shell('rm -rf build', 'Bash(rm -rf build)'), { plan: 'decline', ask: 'asks', 'accept-edits': 'asks', auto: 'asks', 'full-auto': 'once' }],
      ['MCP tool', ask(mcp('github/create_issue')), { plan: 'decline', ask: 'asks', 'accept-edits': 'asks', auto: 'once', 'full-auto': 'once' }]
    ];
    for (const tier of ['plan', 'ask', 'accept-edits', 'auto', 'full-auto'] as const) {
      const h = await harness(tier, { decide: () => 'once' });
      for (const [name, request, expected] of cases) {
        const before = h.approvals.length;
        const reply = await h.permission(request);
        expect(h.approvals.length > before ? 'asks' : reply, `${tier}: ${name}`).toBe(expected[tier]);
      }
    }
  });

  it('offers one session grant, only where it would apply, and says why vh insists', async () => {
    const h = await harness('ask');
    await h.permission(shell('npm test', 'Bash(npm test:*)'));
    await h.permission(shell('rm -rf build', 'Bash(rm -rf build)'));
    await h.permission(ask({ ...edit(path.join(dir, '.npmrc')), content: [{ type: 'content', content: { type: 'text', text: 'This changes .npmrc, a protected file.' } }] }, false));
    expect(h.approvals.map((a) => a.options.map((o) => o.kind))).toEqual([['allow', 'allow_session', 'deny'], ['allow', 'deny'], ['allow', 'deny']]);
    expect(h.approvals[2].description).toBe('This changes .npmrc, a protected file.');
  });

  // Recorded from vh 0.1.0.
  it.each([
    ['npm test', 'Bash(npm test:*)', 'runs a command', true],
    ['python x.py', 'Bash(python x.py)', 'runs a command', true],
    ['PATH=. ls', 'Bash(PATH=. ls)', 'runs a command', false],
    ['env PATH=. ls', 'Bash(env PATH=. ls)', 'runs a command', false],
    ['env PATH="." ls', 'Bash(env PATH=. ls)', 'runs a command', false],
    ['cd src && python x.py', 'Bash(python x.py)', 'runs a command', true],
    ['npm test 2>&1 | tail -20', 'Bash(npm test:*)', 'runs a command', true],
    ['git add -A && git commit -m "x, y"', 'Bash(git add:*), Bash(git commit:*)', 'runs a command', true],
    ['echo x > a.txt', 'Edit(./**)', 'changes a.txt', true],
    ['echo x >> .npmrc', 'Bash(echo x >> .npmrc)', 'changes C:/p/.npmrc, a protected file', false],
    ['npm test && echo x >> .npmrc', 'Bash(npm test && echo x >> .npmrc)', 'runs a command', false],
    ['npm test && echo x > ../y.txt', 'Bash(npm test:*), Edit(C:/**)', 'runs a command', false],
    ['echo $OPENAI_API_KEY', 'Bash(echo $OPENAI_API_KEY)', 'can show $OPENAI_API_KEY, which could be a secret', false],
    ['npm test && echo $OPENAI_API_KEY', 'Bash(npm test:*), Bash(echo $OPENAI_API_KEY)', 'runs a command', false],
    ['for i in 1 2; do echo $i > .npmrc; done', 'Bash(for i in 1 2; do echo $i > .npmrc; done)', 'runs a command that is too complex to check', false],
    ['npm test && npm run lint && cargo test', 'Bash(npm test:*), Bash(npm run lint:*), Bash(cargo te…', 'runs a command', false],
    ['git log', 'Git(C:/p)', 'runs git in a repository that starts other programs', false]
  ])('takes %s as a plain command only when nothing else is in it', (command, rules, reason, plain) => {
    expect(isPlainVocsHarnessCommand(command, `This ${reason}.`, `Allow ${rules} in this session`)).toBe(plain);
    expect(isPlainVocsHarnessCommand(command, `This ${reason}.`, undefined)).toBe(false);
  });

  it('does not let a session grant for commands cover one that writes a protected file', async () => {
    const h = await harness('ask', { decide: (draft) => draft.options.find((o) => o.kind === 'allow_session')?.id ?? 'decline' });
    expect(await h.permission(shell('npm test', 'Bash(npm test:*)'))).toBe('once');
    expect(await h.permission(shell('npm run lint', 'Bash(npm run lint:*)'))).toBe('once');
    expect(h.approvals).toHaveLength(1);
    expect(await h.permission(shell('npm test && echo x >> .npmrc', 'Bash(npm test && echo x >> .npmrc)'))).toBe('decline');
  });

  it('judges by the tier in force once the path is checked', async () => {
    const h = await harness('auto');
    pathCheck.during = () => { h.meta.config.permissionMode = 'plan'; };
    expect(await h.permission(ask(edit(path.join(dir, 'a.txt'))))).toBe('decline');
  });

  it('makes no session grant from a card opened before the tier changed, even when it changed back', async () => {
    const h = await harness('ask', { decide: () => { void h.setTier('accept-edits'); void h.setTier('ask'); return 'session'; } });
    expect(await h.permission(ask(mcp('github/create_issue')))).toBe('once');
    await h.permission(ask(mcp('github/create_issue')));
    expect(h.approvals).toHaveLength(2);
  });

  it('stops the turn when a stricter tier finds an allowed call that has not started', async () => {
    const waiting = await harness('auto');
    expect(await waiting.permission(shell('npm test', 'Bash(npm test:*)'))).toBe('once');
    await waiting.setTier('full-auto');
    expect(waiting.requests.at(-1)?.method).toBe('session/set_mode');
    await waiting.adapter.send({ text: 'and then this' });
    await waiting.setTier('plan');
    // A stopped session also settles its open cards. The mode is never sent: vh would start the call first.
    expect(waiting.adapter.busy).toBe(false);
    expect(waiting.events.at(-1)).toMatchObject({ type: 'status', status: 'stopped', detail: expect.stringMatching(/had not started/) });
    expect([...waiting.items.values()].filter((i) => i.kind === 'turn')).toMatchObject([{ status: 'interrupted' }]);
    expect(waiting.modes()).toEqual(['acceptEdits', 'bypassPermissions']);
    expect(waiting.requests.at(-1)?.method).toBe('session/cancel');
    expect(waiting.meta.queued).toBe(0);
    expect([...waiting.items.values()].some((i) => i.kind === 'info' && /Queued messages were not sent/.test(i.text))).toBe(true);

    const started = await harness('auto');
    await started.permission(shell('npm test', 'Bash(npm test:*)'));
    started.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' });
    await vi.waitFor(() => expect(started.items.has('t1')).toBe(true));
    await started.setTier('plan');
    expect(started.adapter.busy).toBe(true);
    expect(started.requests.some((r) => r.method === 'session/cancel')).toBe(false);
    expect(started.modes().at(-1)).toBe('plan');
  });

  it('keeps a session grant to the one MCP tool, answers vh once, and drops it with the tier', async () => {
    const h = await harness('ask', { decide: (draft) => draft.options.find((o) => o.kind === 'allow_session')?.id ?? 'decline' });
    expect(await h.permission(ask(mcp('github/create_issue')))).toBe('once');
    expect(await h.permission(ask(mcp('github/create_issue')))).toBe('once');
    expect(h.approvals.map((a) => a.toolName)).toEqual(['github/create_issue']);
    await h.permission(ask(mcp('github/delete_repo')));
    expect(h.approvals).toHaveLength(2);
    await h.setTier('accept-edits');
    await h.permission(ask(mcp('github/create_issue')));
    expect(h.approvals).toHaveLength(3);
  });

  it('runs Vocs Code’s own read-only tools in every tier, but not a look-alike vh loaded itself', async () => {
    const h = await harness('plan', { servers: ['gitnexus'] });
    expect(await h.permission(ask(mcp('gitnexus/query')))).toBe('once');
    expect(await h.permission(ask(mcp('gitnexus/rename')))).toBe('decline');
    expect(await h.permission(ask(mcp('vocs-memory/memory_recall')))).toBe('decline');
    expect(h.approvals).toEqual([]);
    expect(isVocsHarnessReadOnlyMcp('query', new Set(['gitnexus']))).toBe(false);
  });

  it('does not carry out an answer given after the user moved to Plan', async () => {
    const h = await harness('ask', { decide: () => { h.meta.config.permissionMode = 'plan'; return 'once'; } });
    expect(await h.permission(shell('npm test', 'Bash(npm test:*)'))).toBe('decline');
  });

  it('shows a plan for review and leaves vh in plan mode', async () => {
    const h = await harness('plan');
    h.update({ sessionUpdate: 'tool_call', toolCallId: 'p1', name: 'exit_plan', title: 'Plan', kind: 'switch_mode', status: 'pending', rawInput: {} });
    const reply = await h.permission({
      toolCall: { toolCallId: 'p1', title: 'The plan is ready', kind: 'switch_mode', status: 'pending', rawInput: { plan: '# Do it\n- step' } },
      options: [{ optionId: 'acceptEdits', name: 'Yes, and accept edits', kind: 'allow_always' }, { optionId: 'default', name: 'Yes', kind: 'allow_once' }, DECLINE]
    });
    h.update({ sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'The user did not approve the plan.' } }] });
    await h.finish();
    expect(reply).toBe('decline');
    expect(h.approvals).toEqual([]);
    expect([...h.items.values()].filter((i) => i.kind === 'assistant')).toMatchObject([{ phase: 'plan', text: '# Do it\n- step', streaming: false }]);
    expect(h.items.get('p1')).toMatchObject({ status: 'done', output: expect.stringMatching(/shown for review/) });
  });
});

describe('transcript and usage', () => {
  it('reports notices and finished compactions as info lines, not as the reply', async () => {
    const h = await harness('ask');
    h.update({ sessionUpdate: 'notice', severity: 'warning', title: 'This model cannot see…', description: 'This model cannot see images, so they were left out.' });
    h.update({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' });
    h.update({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' });
    h.update({ sessionUpdate: 'compaction_update', compactionId: 'c2', status: 'failed', error: 'too long' });
    await h.finish();
    expect([...h.items.values()].filter((i) => i.kind === 'info').map((i) => [i.level, i.text])).toEqual([
      ['warn', 'This model cannot see images, so they were left out.'],
      ['info', 'The agent compacted its context.'],
      ['warn', 'The agent could not compact its context: too long']
    ]);
    expect(h.events.flatMap((event) => event.type === 'compaction' ? [event.active] : [])).toEqual([true, false, false]);
    expect([...h.items.values()].some((i) => i.kind === 'assistant')).toBe(false);
  });

  it('compacts on request, and tells a refusal and a failure from success', async () => {
    const h = await harness('ask');
    await expect(h.adapter.compact?.()).rejects.toThrow(/current turn/);
    await h.finish();
    const compact = async (updates: Json[]) => {
      const sent = h.prompts().length;
      const result = h.adapter.compact?.().catch((error: Error) => error.message);
      await vi.waitFor(() => expect(h.prompts()).toHaveLength(sent + 1));
      for (const update of updates) h.update({ sessionUpdate: 'compaction_update', compactionId: 'c', ...update });
      await h.finish();
      return result;
    };
    expect(await compact([{ status: 'in_progress' }, { status: 'completed' }])).toBe(true);
    expect(await compact([])).toBe(false);
    expect(await compact([{ status: 'failed', error: 'too long' }])).toBe('too long');
    const say = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    expect(await compact([say('Not summarized: there is nothing to summarize yet.')])).toBe(false);
    expect(await compact([say('Not summarized: a hook blocked it: keep it all.')])).toMatch(/a hook blocked it: keep it all/);
    expect(h.prompts().slice(1)).toEqual(Array(5).fill('/compact'));
  });

  it('ends a compaction vh never answers, so later messages are not stuck behind it', async () => {
    const h = await harness('ask');
    await h.finish();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = h.adapter.compact?.().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(await result).toMatch(/timed out/);
    expect(h.adapter.busy).toBe(false);
    expect(h.events.at(-1)).toMatchObject({ type: 'status', status: 'stopped' });
  });

  it('does not count spend twice when a session resumes', async () => {
    const h = await harness('ask', { meta: { harnessRef: { acpSessionId: 'vh-1' }, usage: { ...emptyUsage(), costUsd: 0.5 } }, resumeUsage: { cost: { amount: 0.5, currency: 'USD' } } });
    expect(h.requests.map((r) => r.method)).toContain('session/resume');
    h.update({ sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.7, currency: 'USD' } });
    await h.finish({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, thoughtTokens: 0, totalTokens: 18 });
    const totals = h.events.filter((event) => event.type === 'usage').at(-1)?.totals;
    expect(totals?.costUsd).toBeCloseTo(0.7, 10);
    expect(totals).toMatchObject({ inputTokens: 10, outputTokens: 5, contextTokens: 100, contextWindow: 1000 });
  });
});

describe('reopening a conversation', () => {
  const resume = (resumeError: string) => harness('ask', { meta: { harnessRef: { acpSessionId: 'vh-0' } }, resumeError, start: false });

  it('starts over only when vh no longer has it, never when it is open somewhere else', async () => {
    const locked = await resume('this session is open in another process; use --fork to continue a copy');
    await expect(locked.adapter.start()).rejects.toThrow(/could not reopen this conversation.*another process/);
    expect(locked.requests.some((r) => r.method === 'session/new')).toBe(false);
    expect(locked.meta.harnessRef.acpSessionId).toBe('vh-0');

    const gone = await resume('there is no session "vh-0"');
    await gone.adapter.start();
    expect(gone.meta.harnessRef.acpSessionId).toBe('vh-1');
  });
});

describe('spend after another harness', () => {
  it('counts the first priced turn after resuming a session vh has no spend for', async () => {
    // vh leaves a cost of zero out.
    const h = await harness('ask', { meta: { harnessRef: { acpSessionId: 'vh-1' }, usage: { ...emptyUsage(), costUsd: 1 } }, resumeUsage: {} });
    h.update({ sessionUpdate: 'usage_update', used: 200, size: 1000, cost: { amount: 0.1, currency: 'USD' } });
    await h.finish();
    expect(h.events.filter((event) => event.type === 'usage').at(-1)?.totals.costUsd).toBeCloseTo(1.1, 10);
  });

  it('counts it too when vh has no messages left to repeat totals for', async () => {
    const h = await harness('ask', { meta: { harnessRef: { acpSessionId: 'vh-1' }, usage: { ...emptyUsage(), costUsd: 1 } } });
    h.update({ sessionUpdate: 'usage_update', used: 200, size: 1000, cost: { amount: 0.1, currency: 'USD' } });
    await h.finish();
    expect(h.events.filter((event) => event.type === 'usage').at(-1)?.totals.costUsd).toBeCloseTo(1.1, 10);
  });
});

describe('models and detection', () => {
  it('passes on the stored keys of every provider vh knows', async () => {
    for (const key of ['ZAI_API_KEY', 'CEREBRAS_API_KEY', 'MOONSHOT_API_KEY', 'GEMINI_API_KEY']) vi.stubEnv(key, '');
    vi.stubEnv('GROQ_API_KEY', 'from-environment');
    vi.stubEnv('ZAI_API_KEY', ' ');
    expect(await vocsHarnessEnv(async (id) => `${id}-key`)).toMatchObject({ ZAI_API_KEY: 'zai-key', CEREBRAS_API_KEY: 'cerebras-key', MOONSHOT_API_KEY: 'moonshotai-key', GEMINI_API_KEY: 'gemini-key', GROQ_API_KEY: 'from-environment' });
  });

  const row = (model: string, ready: boolean) => ({ model, name: model, context: 1000, maxOutput: 100, price: { input: 1, output: 2 }, images: false, efforts: ['low', 'max', 'odd'], defaultEffort: 'low', ready });
  const catalog = JSON.stringify([row('anthropic/claude-opus-5-6', false), row('openrouter/z-ai/glm-5', true), { ...row('ollama/tiny', true), price: null, efforts: [] }]);

  it('lists the models with credentials, split at the first slash', () => {
    expect(parseVocsHarnessModels(catalog)).toEqual([
      { provider: 'openrouter', id: 'z-ai/glm-5', displayName: 'openrouter/z-ai/glm-5', contextWindow: 1000, maxOutputTokens: 100, supportsImages: false, supportsReasoning: true, supportedEfforts: ['low', 'max'], defaultEffort: 'low', pricing: { input: 1, output: 2 } },
      expect.objectContaining({ provider: 'ollama', id: 'tiny', supportsReasoning: false, supportedEfforts: [], pricing: undefined })
    ]);
    expect(['', 'x', '/x', 'x/'].map(decodeVocsHarnessModel)).toEqual([null, null, null, null]);
  });

  it('says what is missing when vh is absent', async () => {
    const runtime = new RuntimeResolver({ appRuntimeDir: dir, resourcesDir: dir, appRoot: dir }, defaultSettings);
    vi.spyOn(runtime, 'resolve').mockReturnValue(null);
    expect(await listVocsHarnessModels(runtime, async () => undefined)).toEqual({ models: [], error: expect.stringMatching(/vh.*was not found/) });
    expect(await runtime.availability('vocs-harness')).toMatchObject({ available: false, detail: 'Vocs Harness (vh) was not found.' });
  });
});
