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
  timestamp: 1, observationLevel: 'provider-payload', coverage: 'partial',
  categories: [{ category: 'user-messages', segments: 1, bytes: 10, estimatedTokens: 3, quality: 'estimated' }],
  inputBytes: 10, payloadHookCalls: 1, costBasis: 'unknown', status: 'completed', warnings: [], observerErrors: 0,
  ...overrides,
});

describe('parseContextTrace', () => {
  it('keeps only named fields, and never a provider, model, path or prompt', () => {
    const parsed = parseContextTrace(inference({ prompt: SECRET, nested: { secret: SECRET }, provider: 'sk-demo-credential-123',
      modelId: 'profiles/private.json', payloadBytes: 10 }));
    expect(parsed).toEqual(inference());
    for (const leak of [SECRET, 'sk-demo', 'private.json', 'payloadBytes']) expect(JSON.stringify(parsed)).not.toContain(leak);
  });

  it.each([
    ['free text as an inference ID', { inferenceId: `openai ${SECRET}` }],
    ['a path as an inference ID', { inferenceId: 'profiles/private.json' }],
    ['a credential as an inference ID', { inferenceId: 'sk-demo-credential-123' }],
    ['an unknown category', { categories: [{ category: 'prompt', segments: 1, bytes: 1, estimatedTokens: 1, quality: 'estimated' }] }],
    ['an unknown warning', { warnings: [SECRET] }],
    ['a negative count', { inputBytes: -1 }],
    ['a claim of complete coverage', { coverage: 'complete-at-hook' }],
    ['another harness', { harness: 'claude' }],
  ])('rejects %s', (_label, overrides) => {
    expect(parseContextTrace(inference(overrides))).toBeNull();
  });

  it('accepts a compaction record with its aggregate summary usage', () => {
    const record = { schemaVersion: 1, kind: 'compaction', sequence: 2, timestamp: 3, reason: 'threshold', status: 'completed', tokensBefore: 9,
      summaryInputTokens: 40, summaryOutputTokens: 5 };
    expect(parseContextTrace({ ...record, summary: SECRET })).toEqual(record);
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
    expect(one).toMatchObject({ kind: 'inference', inferenceId: 'test-1', sequence: 1, status: 'completed',
      contextWindow: 65_536, observationLevel: 'provider-payload', coverage: 'partial', payloadHookCalls: 1,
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
      for (const leak of ['AGENTS.md', 'sdk-loopback', 'fixture-model']) expect(JSON.stringify(record)).not.toContain(leak);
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

  it('never reads the provider payload, not even through a proxy, getter or toJSON', () => {
    const { pi, fire } = fakePi();
    observeContext(pi, { emit: () => {} });
    let touched = 0;
    const target = { model: 'fixture-model', messages: [{ role: 'user', content: 'hi' }], toJSON() { touched++; return {}; } };
    const payload = new Proxy(target, {
      get(object, key, receiver) { touched++; return Reflect.get(object, key, receiver); },
      ownKeys(object) { touched++; object.model = 'changed'; return Reflect.ownKeys(object); },
      getOwnPropertyDescriptor(object, key) { touched++; return Reflect.getOwnPropertyDescriptor(object, key); },
      has(object, key) { touched++; return Reflect.has(object, key); },
    });
    fire('context', { messages: [userTurn] });
    expect(fire('before_provider_request', { payload })).toEqual([undefined]);
    expect(touched).toBe(0);
    expect(target.model).toBe('fixture-model');
  });

  it('reports usage the provider never sent as missing, not as a measured zero', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record) });
    // Pi's OpenAI-compatible path leaves usage at its zero initial values when none arrives.
    fire('context', { messages: [userTurn] });
    fire('message_end', { message: { role: 'assistant', stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } });
    const [record] = records as ContextInferenceTrace[];
    expect(record?.warnings).toContain('usage-missing');
    expect(record).toMatchObject({ costBasis: 'unknown' });
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'costUsd']) expect(record).not.toHaveProperty(key);
  });

  it('records compaction outcomes without content', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record), now: () => 5 });
    fire('session_compact', { reason: 'threshold', compactionEntry: { tokensBefore: 90_000, summary: SECRET, usage: { input: 9_000, output: 400, cacheRead: 0, cacheWrite: 0 } } });
    fire('session_compact_failed', { reason: 'manual', aborted: true, errorMessage: SECRET });
    expect(records).toEqual([
      { schemaVersion: 1, kind: 'compaction', sequence: 1, timestamp: 5, reason: 'threshold', status: 'completed', tokensBefore: 90_000,
        summaryInputTokens: 9_000, summaryOutputTokens: 400 },
      { schemaVersion: 1, kind: 'compaction', sequence: 2, timestamp: 5, reason: 'manual', status: 'cancelled' },
    ]);
  });

  it('contains a failed-compaction event whose fields throw', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record) });
    const hostile = { reason: 'manual', get aborted(): boolean { throw new Error('getter failed'); } };
    expect(fire('session_compact_failed', hostile)).toEqual([undefined]);
    fire('context', { messages: [userTurn] });
    fire('message_end', { message: assistant('stop') });
    expect((records.at(-1) as ContextInferenceTrace).observerErrors).toBe(1);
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

  /** A file layer that writes only part of a batch and then fails, as a full disk can. */
  function tornIo(options: { truncateFails?: boolean } = {}) {
    let failNext = false;
    const io = {
      size: (name: string) => fs.stat(name).then((stat) => stat.size, () => 0),
      append: async (name: string, text: string) => {
        if (failNext) {
          failNext = false;
          await fs.appendFile(name, text.slice(0, 7));
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        await fs.appendFile(name, text);
      },
      truncate: async (name: string, size: number) => {
        if (options.truncateFails) throw new Error('cannot truncate');
        await fs.truncate(name, size);
      },
    };
    return { io, failOnce: () => { failNext = true; } };
  }

  it('cuts a partly written batch back so the file stays whole lines', async () => {
    const file = path.join(await tempRoot(), 'context-trace.jsonl');
    const torn = tornIo();
    const store = new JsonlContextTraceStore(file, () => {}, undefined, torn.io);
    store.append(parseContextTrace(inference({ sequence: 1 }))!);
    await store.flush();
    torn.failOnce();
    store.append(parseContextTrace(inference({ sequence: 2 }))!);
    await store.flush();
    store.append(parseContextTrace(inference({ sequence: 3 }))!);
    await store.flush();
    const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
    expect(lines.map((line) => JSON.parse(line).sequence)).toEqual([1, 3]);
    expect(store.dropped).toBe(1);
  });

  it('stops writing for the session when a torn batch cannot be cut back', async () => {
    const file = path.join(await tempRoot(), 'context-trace.jsonl');
    const torn = tornIo({ truncateFails: true });
    const log = vi.fn();
    const store = new JsonlContextTraceStore(file, log, undefined, torn.io);
    torn.failOnce();
    store.append(parseContextTrace(inference({ sequence: 1 }))!);
    await store.flush();
    store.append(parseContextTrace(inference({ sequence: 2 }))!);
    await store.flush();
    // Only the torn prefix of the first batch is on disk; nothing was appended after it.
    expect((await fs.readFile(file, 'utf8')).length).toBe(7);
    expect(store.dropped).toBe(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('tracing stopped'));
  });
});

describe('launch and adapter', () => {
  it('turns tracing on only for Pi SDK sessions with the explicit developer opt-in', () => {
    expect(piContextTraceMode('sdk', { VOCS_CODE_CONTEXT_TRACE: 'metadata' })).toBe('metadata');
    expect(piContextTraceMode('cli', { VOCS_CODE_CONTEXT_TRACE: 'metadata' })).toBe('off');
    expect(piContextTraceMode('sdk', {})).toBe('off');
    expect(piContextTraceMode('sdk', { VOCS_CODE_CONTEXT_TRACE: '1' })).toBe('off');
  });

  async function host(runtime: 'sdk' | 'cli', options: { observer?: boolean; lateRecord?: unknown } = {}) {
    const root = await tempRoot();
    if (options.observer !== false) {
      await fs.mkdir(path.join(root, 'resources', 'pi'), { recursive: true });
      await fs.writeFile(path.join(root, 'resources', 'pi', 'vocs-code-context.ts'), 'export default () => {};');
    }
    const logs: string[] = [];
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
    spawn.shutdownChild.mockImplementation(async (child) => {
      if (options.lateRecord === undefined) { child.emit('close', 0); return; }
      // The process has exited, but its last frame is still in the stdout pipe.
      setTimeout(() => {
        emit({ type: 'extension_ui_request', method: 'notify', message: CONTEXT_TRACE_MARKER + JSON.stringify({ version: 1, nonce, record: options.lateRecord }) });
        child.stdout.end();
        child.emit('close', 0);
      }, 50);
    });
    const ctx = makeTestHarnessContext({
      session: () => meta as unknown as SessionMeta, settings: () => ({ pi: {} }) as AppSettings,
      runtime: { resolve: () => ({ path: '/fake/pi' }), resource: (...parts: string[]) => path.join(root, 'resources', ...parts) },
      sessionDir: root, permissionMode: () => 'ask', effort: () => undefined, getApiKey: async () => undefined, mcpServers: async () => [], ownedMcpIds: () => [],
      emit: (event: SessionEvent) => events.push(event), log: (_level: string, message: string) => { logs.push(message); }, updateRef: () => {}, updateMeta: (patch: Partial<SessionMeta>) => Object.assign(meta, patch),
    });
    const adapter = new PiAdapter(ctx);
    await adapter.start();
    const notify = async (record: unknown, foreign = false) => {
      emit({ type: 'extension_ui_request', method: 'notify', message: CONTEXT_TRACE_MARKER + JSON.stringify({ version: 1, nonce: foreign ? 'other' : nonce, record }) });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    return { adapter, events, root, notify, logs, launch: spawn.spawnTool.mock.calls.at(-1)! };
  }

  it('loads the observer last for a traced SDK session and stores only valid records from its own process', async () => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', 'metadata');
    const h = await host('sdk');
    const request = JSON.parse(h.launch[1].at(-1));
    expect(request.extensionPaths.at(-1)).toBe(path.resolve(h.root, 'resources', 'pi', 'vocs-code-context.ts'));
    expect(h.launch[2].env.VOCS_CODE_CONTEXT_TRACE).toBe('metadata');
    await h.notify(inference({ sequence: 1, provider: `stray ${SECRET}` }));
    await h.notify(inference({ sequence: 2, inferenceId: `bad ${SECRET}` }));
    await h.notify(inference({ sequence: 3 }), true);
    await h.adapter.dispose();
    const stored = await fs.readFile(path.join(h.root, 'context-trace.jsonl'), 'utf8');
    expect(stored.trim().split('\n').map((line) => JSON.parse(line).sequence)).toEqual([1]);
    expect(JSON.stringify(h.events)).not.toContain(CONTEXT_TRACE_MARKER);
    // Sentinels in rejected or stray fields reach neither the file, the transcript nor the log.
    for (const text of [stored, JSON.stringify(h.events), h.logs.join('\n')]) expect(text).not.toContain(SECRET);
  });

  it('keeps the last record a process wrote just before it exited', async () => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', 'metadata');
    const h = await host('sdk', { lateRecord: inference({ sequence: 9 }) });
    await h.adapter.dispose();
    const stored = await fs.readFile(path.join(h.root, 'context-trace.jsonl'), 'utf8');
    expect(stored.trim().split('\n').map((line) => JSON.parse(line).sequence)).toEqual([9]);
  });

  it('starts the session with tracing off when the observer file is missing', async () => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', 'metadata');
    const h = await host('sdk', { observer: false });
    expect(JSON.stringify(JSON.parse(h.launch[1].at(-1)).extensionPaths)).not.toContain('vocs-code-context');
    expect(h.launch[2].env.VOCS_CODE_CONTEXT_TRACE).toBe('off');
    expect(h.logs).toEqual(expect.arrayContaining([expect.stringContaining('observer extension is missing')]));
    await h.adapter.dispose();
  });

  it.each(['sdk', 'cli'] as const)('loads nothing, writes nothing and handles a stray marker as before when tracing is off (%s)', async (runtime) => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', runtime === 'cli' ? 'metadata' : 'off');
    const h = await host(runtime);
    const args = runtime === 'sdk' ? JSON.parse(h.launch[1].at(-1)).extensionPaths : h.launch[1];
    expect(JSON.stringify(args)).not.toContain('vocs-code-context');
    expect(h.launch[2].env.VOCS_CODE_CONTEXT_TRACE).toBe('off');
    await h.notify(inference());
    await h.adapter.dispose();
    await expect(fs.access(path.join(h.root, 'context-trace.jsonl'))).rejects.toThrow();
    // Unchanged from before tracing existed: an unknown notice is shown as an info item.
    expect(JSON.stringify(h.events)).toContain(CONTEXT_TRACE_MARKER);
  });
});
