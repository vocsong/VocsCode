import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attributeMessages, attributeSystemPrompt, attributeTools, categoryUsage, CONTEXT_TRACE_MARKER, parseContextTrace,
  type ContextInferenceTrace, type ContextTrace,
} from '../resources/pi/context-trace';
import vocsCodeContext, { observeContext, type PiObserverHost } from '../resources/pi/vocs-code-context';
import { JsonlContextTraceStore } from '../src/main/context-engine/trace-store';
import { piContextTraceMode } from '../src/main/harness/pi-launch';
import { PiAdapter } from '../src/main/harness/pi';
import type { AppSettings, SessionEvent, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

const spawn = vi.hoisted(() => ({ spawnTool: vi.fn(), shutdownChild: vi.fn(), usesWindowsCommandShim: () => false }));
vi.mock('../src/main/harness/spawn', () => spawn);
vi.mock('../src/main/pi-agents', () => ({ installPiAgentOverrides: async () => {} }));
// SDK mode resolves the installed SDK; the child is faked below, so only its command line is needed.
vi.mock('../src/main/pi/sdk-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/pi/sdk-runtime')>()),
  resolvePiSdkLaunch: (_runtime: unknown, request: unknown) => ({ command: '/fake/node', args: ['/fake/sdk-worker.mjs', JSON.stringify(request)] }),
}));

const SECRET = 'sk-context-sentinel-0123456789';
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
const tempRoot = async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vocs-context-trace-'));
  roots.push(root);
  return root;
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe('attribution', () => {
  it('splits the rendered system prompt into app, project, skill and harness bytes', () => {
    const append = 'APP RULES';
    const file = 'PROJECT RULES FROM AGENTS.md';
    const skill = { name: 'vbugfix', description: 'fix a bug' };
    const harness = 'You are Pi.';
    const bytes = attributeSystemPrompt({
      systemPrompt: `${harness}${append}${file}${JSON.stringify(skill)}`,
      appendSystemPrompt: append, contextFiles: [{ content: file }], skills: [skill],
    });
    expect(bytes).toEqual({
      'application-instructions': { segments: 1, bytes: append.length },
      'project-instructions': { segments: 1, bytes: file.length },
      skills: { segments: 1, bytes: JSON.stringify(skill).length },
      'harness-system': { segments: 1, bytes: harness.length },
    });
  });

  it('counts UTF-8 bytes, roles, tool results, checkpoints and images by category', () => {
    const bytes = attributeMessages([
      { role: 'user', content: [{ type: 'text', text: 'héllo' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] },
      { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'file body' }] },
      { role: 'compactionSummary', summary: 'earlier work' },
      { role: 'something-new', anything: 1 },
    ]);
    expect(bytes['user-messages']).toEqual({ segments: 1, bytes: 6 });
    expect(bytes.media).toEqual({ segments: 1, bytes: 4 });
    expect(bytes['assistant-messages']?.bytes).toBeGreaterThan(2);
    expect(bytes['tool-results']).toEqual({ segments: 1, bytes: 9 });
    expect(bytes.checkpoints).toEqual({ segments: 1, bytes: 12 });
    expect(bytes.unattributed?.segments).toBe(1);
    expect(attributeTools([{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }])['tool-schemas']?.segments).toBe(1);
  });

  it('scales byte shares to the measured input and labels every number an estimate', () => {
    const usage = categoryUsage({ 'user-messages': { segments: 1, bytes: 300 }, 'tool-schemas': { segments: 2, bytes: 100 } }, 1_000);
    expect(usage).toEqual([
      { category: 'tool-schemas', segments: 2, bytes: 100, estimatedTokens: 250, quality: 'estimated' },
      { category: 'user-messages', segments: 1, bytes: 300, estimatedTokens: 750, quality: 'estimated' },
    ]);
    expect(categoryUsage({ 'user-messages': { segments: 1, bytes: 400 } })[0]?.estimatedTokens).toBe(100);
  });
});

const inference = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1, kind: 'inference', inferenceId: 'abc-1', sequence: 1, harness: 'pi', runtime: 'sdk',
  provider: 'sdk-loopback', modelId: 'fixture-model', timestamp: 1, observationLevel: 'provider-payload', coverage: 'partial',
  categories: [{ category: 'user-messages', segments: 1, bytes: 10, estimatedTokens: 3, quality: 'estimated' }],
  inputBytes: 10, payloadRequests: 1, costBasis: 'unknown', status: 'completed', warnings: [], observerErrors: 0,
  ...overrides,
});

describe('parseContextTrace', () => {
  it('keeps only named fields', () => {
    const parsed = parseContextTrace(inference({ prompt: SECRET, nested: { secret: SECRET } }));
    expect(parsed).toEqual(inference());
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });

  it.each([
    ['free text in a label', { provider: `openai ${SECRET}` }],
    ['a path in a label', { modelId: 'C:\\Users\\owner\\secret' }],
    ['an unknown category', { categories: [{ category: 'prompt', segments: 1, bytes: 1, estimatedTokens: 1, quality: 'estimated' }] }],
    ['an unknown warning', { warnings: [SECRET] }],
    ['a negative count', { inputBytes: -1 }],
    ['a claim of complete coverage', { coverage: 'complete-at-hook' }],
    ['another harness', { harness: 'claude' }],
    ['a credential-shaped provider', { provider: 'sk-demo-credential-123' }],
    ['a drive path as a model', { modelId: 'C:/Users/owner/private/key' }],
    ['a relative path as a model', { modelId: 'Users/owner/private/key' }],
    ['a long token as a model', { modelId: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN' }],
  ])('rejects %s', (_label, overrides) => {
    expect(parseContextTrace(inference(overrides))).toBeNull();
  });

  it('accepts real provider and model identifiers', () => {
    for (const [provider, modelId] of [['anthropic', 'claude-opus-5-5'], ['openrouter', 'anthropic/claude-opus:beta'], ['google', 'gemini-4-neon']]) {
      expect(parseContextTrace(inference({ provider, modelId }))).toMatchObject({ provider, modelId });
    }
  });

  it('accepts a compaction record', () => {
    expect(parseContextTrace({ schemaVersion: 1, kind: 'compaction', sequence: 2, timestamp: 3, reason: 'threshold', status: 'completed', tokensBefore: 9 }))
      .toEqual({ schemaVersion: 1, kind: 'compaction', sequence: 2, timestamp: 3, reason: 'threshold', status: 'completed', tokensBefore: 9 });
  });
});

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
function fakePi(tools = [{ name: 'read', description: 'Read', parameters: { type: 'object' } }, { name: 'hidden', description: 'x', parameters: {} }]) {
  const handlers = new Map<string, Handler[]>();
  const pi: PiObserverHost = {
    on: (name, handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler as unknown as Handler]); },
    getAllTools: () => tools,
    getActiveTools: () => ['read'],
  };
  const ctx = { model: { provider: 'sdk-loopback', id: 'fixture-model', contextWindow: 65_536 }, ui: { notify: vi.fn() } };
  const fire = (name: string, event: Record<string, unknown>) => (handlers.get(name) ?? []).map((handler) => handler(event, ctx));
  return { pi, ctx, fire, handlers };
}

const userTurn = { role: 'user', content: [{ type: 'text', text: `write a.txt ${SECRET}` }], timestamp: 1 };
const assistant = (stopReason: string, input = 120) => ({ role: 'assistant', stopReason, content: [{ type: 'text', text: SECRET }],
  usage: { input, output: 7, cacheRead: 30, cacheWrite: 0, cost: { total: 0.25 } } });

describe('observeContext', () => {
  it('records each inference of a tool loop once, without returning or changing anything', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    let clock = 1_000;
    observeContext(pi, { emit: (_ctx, record) => records.push(record), now: () => clock, tag: 'test' });
    const start = deepFreeze({ systemPrompt: `You are Pi. ${SECRET}`, systemPromptOptions: { appendSystemPrompt: SECRET, contextFiles: [{ path: '/repo/AGENTS.md', content: 'rules' }], skills: [] } });
    const first = deepFreeze({ messages: [userTurn] });
    const payload = deepFreeze({ model: 'fixture-model', messages: [{ role: 'user', content: SECRET }] });
    const toolTurn = deepFreeze({ messages: [userTurn, assistant('toolUse'), { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: SECRET }] }] });
    const results = [
      ...fire('before_agent_start', start), ...fire('context', first), ...fire('before_provider_request', { payload }),
      ...fire('message_end', deepFreeze({ message: assistant('toolUse') })),
      ...fire('message_end', deepFreeze({ message: { role: 'toolResult' } })),
      ...fire('context', toolTurn), ...fire('before_provider_request', { payload }),
    ];
    clock = 1_250;
    results.push(...fire('message_end', deepFreeze({ message: assistant('stop', 200) })));
    expect(results.every((result) => result === undefined)).toBe(true);
    expect(records).toHaveLength(2);
    const [one, two] = records as ContextInferenceTrace[];
    expect(one).toMatchObject({ kind: 'inference', inferenceId: 'test-1', sequence: 1, status: 'completed', provider: 'sdk-loopback',
      modelId: 'fixture-model', contextWindow: 65_536, observationLevel: 'provider-payload', coverage: 'partial', payloadRequests: 1,
      inputTokens: 120, outputTokens: 7, cacheReadTokens: 30, cacheWriteTokens: 0, costUsd: 0.25, costBasis: 'api-equivalent-estimate',
      warnings: [], observerErrors: 0 });
    expect(two).toMatchObject({ inferenceId: 'test-2', sequence: 2, status: 'completed', inputTokens: 200, latencyMs: 250 });
    // Estimated shares add up to everything the provider counted as prompt (input + cache read).
    expect(one.categories.reduce((sum, entry) => sum + entry.estimatedTokens, 0)).toBeCloseTo(150, -1);
    expect(one.categories.map((entry) => entry.category)).toEqual(expect.arrayContaining(['harness-system', 'application-instructions', 'project-instructions', 'tool-schemas', 'user-messages']));
    expect(one.categories.find((entry) => entry.category === 'tool-schemas')?.segments).toBe(1); // Only the active tool.
    expect(two.categories.map((entry) => entry.category)).toEqual(expect.arrayContaining(['assistant-messages', 'tool-results']));
    for (const record of records) {
      expect(parseContextTrace(record)).toEqual(record);
      expect(JSON.stringify(record)).not.toContain(SECRET);
      expect(JSON.stringify(record)).not.toContain('AGENTS.md');
    }
  });

  it('marks a model call replaced before it finished as unknown and reports missing usage and payload', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record) });
    fire('context', { messages: [userTurn] });
    fire('context', { messages: [userTurn] });
    fire('message_end', { message: { role: 'assistant', stopReason: 'aborted' } });
    expect(records.map((record) => (record as ContextInferenceTrace).status)).toEqual(['unknown', 'cancelled']);
    expect((records[0] as ContextInferenceTrace).warnings).toEqual(expect.arrayContaining(['superseded-before-completion', 'no-provider-payload', 'usage-missing', 'system-prompt-unobserved']));
  });

  it('keeps the session unaffected when the observer itself fails, and counts the failures', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    let fail = true;
    observeContext(pi, { emit: (_ctx, record) => { if (fail) throw new Error('emit failed'); records.push(record); } });
    expect([...fire('context', { messages: [userTurn] }), ...fire('message_end', { message: assistant('stop') })]).toEqual([undefined, undefined]);
    fail = false;
    fire('context', { messages: [userTurn] });
    fire('message_end', { message: assistant('stop') });
    expect(records).toHaveLength(1);
    expect((records[0] as ContextInferenceTrace).observerErrors).toBe(1);
  });

  it('contains a handler that throws and counts it in the next record', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record) });
    const tools = pi.getAllTools;
    pi.getAllTools = () => { throw new Error('tool registry failed'); };
    expect(fire('context', { messages: [userTurn] })).toEqual([undefined]);
    pi.getAllTools = tools;
    fire('context', { messages: [userTurn] });
    fire('message_end', { message: assistant('stop') });
    expect(records.map((record) => (record as ContextInferenceTrace).observerErrors)).toEqual([1]);
  });

  it('measures a payload without running its getters or toJSON', () => {
    const { pi, fire } = fakePi();
    observeContext(pi, { emit: () => {} });
    let calls = 0;
    const payload = {
      model: 'fixture-model', messages: [{ role: 'user', content: 'hi' }],
      get computed() { calls++; return 'x'; },
      toJSON() { calls++; (this as Record<string, unknown>).model = 'changed'; return {}; },
    };
    fire('context', { messages: [userTurn] });
    expect(fire('before_provider_request', { payload })).toEqual([undefined]);
    expect(calls).toBe(0);
    expect(payload.model).toBe('fixture-model');
  });

  it('records compaction outcomes without content', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record), now: () => 5 });
    fire('session_compact', { reason: 'threshold', compactionEntry: { tokensBefore: 90_000, summary: SECRET } });
    fire('session_compact_failed', { reason: 'manual', aborted: true, errorMessage: SECRET });
    expect(records).toEqual([
      { schemaVersion: 1, kind: 'compaction', sequence: 1, timestamp: 5, reason: 'threshold', status: 'completed', tokensBefore: 90_000 },
      { schemaVersion: 1, kind: 'compaction', sequence: 2, timestamp: 5, reason: 'manual', status: 'cancelled' },
    ]);
  });

  it('registers nothing unless the host turned metadata tracing on', () => {
    for (const [trace, nonce] of [[undefined, 'n'], ['off', 'n'], ['metadata', undefined], ['full', 'n']] as const) {
      vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', trace);
      vi.stubEnv('VOCS_CODE_PI_NONCE', nonce);
      const { pi, handlers } = fakePi();
      vocsCodeContext(pi);
      expect(handlers.size).toBe(0);
    }
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', 'metadata');
    vi.stubEnv('VOCS_CODE_PI_NONCE', 'nonce-1');
    const { pi, ctx, fire } = fakePi();
    vocsCodeContext(pi);
    fire('context', { messages: [userTurn] });
    fire('message_end', { message: assistant('stop') });
    const message = ctx.ui.notify.mock.calls[0]?.[0] as string;
    expect(message.startsWith(CONTEXT_TRACE_MARKER)).toBe(true);
    expect(JSON.parse(message.slice(CONTEXT_TRACE_MARKER.length))).toMatchObject({ version: 1, nonce: 'nonce-1', record: { kind: 'inference' } });
  });
});

describe('JsonlContextTraceStore', () => {
  it('appends metadata lines and drops records past its limits without failing', async () => {
    const root = await tempRoot();
    const file = path.join(root, 'context-trace.jsonl');
    const store = new JsonlContextTraceStore(file, () => {}, { records: 2, bytes: 1_000_000, queued: 10 });
    for (const sequence of [1, 2, 3]) store.append(parseContextTrace(inference({ sequence }))!);
    await store.flush();
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.map((line) => line.sequence)).toEqual([1, 2]);
    expect(store.dropped).toBe(1);
    // A resumed session counts what its file already holds.
    const resumed = new JsonlContextTraceStore(file, () => {}, { records: 2, bytes: 1_000_000, queued: 10 });
    resumed.append(parseContextTrace(inference({ sequence: 4 }))!);
    await resumed.flush();
    expect(resumed.dropped).toBe(1);
  });

  it('counts a failed write as dropped instead of throwing', async () => {
    const root = await tempRoot();
    const blocker = path.join(root, 'not-a-dir');
    await fs.writeFile(blocker, 'x');
    const log = vi.fn();
    const store = new JsonlContextTraceStore(path.join(blocker, 'context-trace.jsonl'), log);
    store.append(parseContextTrace(inference())!);
    await expect(store.flush()).resolves.toBeUndefined();
    expect(store.dropped).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('launch and adapter', () => {
  it('turns tracing on only for Pi SDK sessions with the explicit developer opt-in', () => {
    expect(piContextTraceMode('sdk', { VOCS_CODE_CONTEXT_TRACE: 'metadata' })).toBe('metadata');
    expect(piContextTraceMode('cli', { VOCS_CODE_CONTEXT_TRACE: 'metadata' })).toBe('off');
    expect(piContextTraceMode('sdk', {})).toBe('off');
    expect(piContextTraceMode('sdk', { VOCS_CODE_CONTEXT_TRACE: '1' })).toBe('off');
  });

  async function host(runtime: 'sdk' | 'cli') {
    const root = await tempRoot();
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'pi-agent'));
    const events: SessionEvent[] = [];
    const meta = { cwd: root, usage: {}, harnessRef: {}, config: { harness: 'pi', projectRoot: root, permissionMode: 'ask', piRuntime: runtime } };
    let emit: (event: Record<string, unknown>) => void = () => {};
    let nonce = '';
    spawn.spawnTool.mockImplementation((_bin, _args, options) => {
      const child = new EventEmitter();
      const stdout = new PassThrough();
      nonce = options.env.VOCS_CODE_PI_NONCE;
      emit = (event) => stdout.write(JSON.stringify(event) + '\n');
      const stdin = new Writable({ write(chunk, _encoding, done) {
        const command = JSON.parse(chunk.toString());
        queueMicrotask(() => {
          if (command.type === 'get_state') {
            for (const capability of ['approvals', 'tools', 'subagents']) {
              emit({ type: 'extension_ui_request', method: 'notify', message: 'VCODE_PI_READY::' + JSON.stringify({ version: 1, nonce, capability }) });
            }
          }
          emit({ type: 'response', id: command.id, command: command.type, success: true, data: command.type === 'get_available_models' ? { models: [] } : {} });
        });
        done();
      } });
      Object.assign(child, { stdout, stderr: new PassThrough(), stdin });
      return child;
    });
    spawn.shutdownChild.mockImplementation(async (child) => { child.emit('close', 0); });
    const ctx = makeTestHarnessContext({
      session: () => meta as unknown as SessionMeta, settings: () => ({ pi: {} }) as AppSettings,
      runtime: { resolve: () => ({ path: '/fake/pi' }), resource: (...parts: string[]) => path.join(root, 'resources', ...parts) },
      sessionDir: root, permissionMode: () => 'ask', effort: () => undefined, getApiKey: async () => undefined, mcpServers: async () => [], ownedMcpIds: () => [],
      emit: (event: SessionEvent) => events.push(event), log: () => {}, updateRef: () => {}, updateMeta: (patch: Partial<SessionMeta>) => Object.assign(meta, patch),
    });
    const adapter = new PiAdapter(ctx);
    await adapter.start();
    const notify = async (record: unknown, foreign = false) => {
      emit({ type: 'extension_ui_request', method: 'notify', message: CONTEXT_TRACE_MARKER + JSON.stringify({ version: 1, nonce: foreign ? 'other' : nonce, record }) });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    return { adapter, events, root, notify, launch: spawn.spawnTool.mock.calls.at(-1)! };
  }

  it('loads the observer last for a traced SDK session and stores only valid records from its own process', async () => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', 'metadata');
    const h = await host('sdk');
    const request = JSON.parse(h.launch[1].at(-1));
    expect(request.extensionPaths.at(-1)).toBe(path.resolve(h.root, 'resources', 'pi', 'vocs-code-context.ts'));
    expect(h.launch[2].env.VOCS_CODE_CONTEXT_TRACE).toBe('metadata');
    await h.notify(inference({ sequence: 1 }));
    await h.notify({ ...inference({ sequence: 2 }), provider: `bad ${SECRET}` });
    await h.notify(inference({ sequence: 3 }), true);
    await h.adapter.dispose();
    const lines = (await fs.readFile(path.join(h.root, 'context-trace.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.map((line) => line.sequence)).toEqual([1]);
    expect(JSON.stringify(h.events)).not.toContain(CONTEXT_TRACE_MARKER);
  });

  it.each(['sdk', 'cli'] as const)('loads nothing, writes nothing and keeps markers out of the transcript when tracing is off (%s)', async (runtime) => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', runtime === 'cli' ? 'metadata' : 'off');
    const h = await host(runtime);
    const args = runtime === 'sdk' ? JSON.parse(h.launch[1].at(-1)).extensionPaths : h.launch[1];
    expect(JSON.stringify(args)).not.toContain('vocs-code-context');
    expect(h.launch[2].env.VOCS_CODE_CONTEXT_TRACE).toBe('off');
    await h.notify(inference());
    await h.adapter.dispose();
    await expect(fs.access(path.join(h.root, 'context-trace.jsonl'))).rejects.toThrow();
    expect(JSON.stringify(h.events)).not.toContain(CONTEXT_TRACE_MARKER);
  });
});
