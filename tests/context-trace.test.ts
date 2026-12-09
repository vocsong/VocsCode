import { EventEmitter } from 'node:events';
import { types } from 'node:util';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attributeContext, categoryUsage, CONTEXT_TRACE_MARKER, jsonBytes, parseContextTrace,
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

/** A leading system message as Pi renders it: named sections and the tools it declares. */
const systemMessage = (sections: Record<string, string>, tools: Array<{ name: string; description: string; parameters: unknown }>) =>
  ({ role: 'system', content: '', sections, toolsAdded: tools, timestamp: 1 });
const readTool = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } };

describe('attribution', () => {
  it('splits the system prompt by section and counts declared tools', () => {
    const { bytes, systemSeen } = attributeContext([systemMessage({
      preamble: 'You are Pi.', tools: '<tools>read</tools>', addendum: '<addendum>APP RULES</addendum>',
      project_context: '<project_context>AGENTS rules</project_context>', skills: '<skills>vbugfix</skills>', custom: '<custom>x</custom>',
    }, [readTool])]);
    expect(systemSeen).toBe(true);
    expect(bytes['harness-system']).toEqual({ segments: 2, bytes: 'You are Pi.'.length + '<tools>read</tools>'.length });
    expect(bytes['application-instructions']).toEqual({ segments: 1, bytes: '<addendum>APP RULES</addendum>'.length });
    expect(bytes['project-instructions']).toEqual({ segments: 1, bytes: '<project_context>AGENTS rules</project_context>'.length });
    expect(bytes.skills).toEqual({ segments: 1, bytes: '<skills>vbugfix</skills>'.length });
    expect(bytes.unattributed).toEqual({ segments: 1, bytes: '<custom>x</custom>'.length });
    expect(bytes['tool-schemas']).toEqual({ segments: 1, bytes: JSON.stringify(readTool).length });
  });

  it('replays later system messages: sections replaced or removed, tools added or removed', () => {
    const { bytes } = attributeContext([
      systemMessage({ preamble: 'P', addendum: 'old addendum' }, [readTool, { name: 'write', description: 'w', parameters: {} }]),
      { role: 'user', content: 'hi', timestamp: 2 },
      { role: 'system', content: 'extra', sections: { addendum: 'new', preamble: null }, toolsRemoved: [{ name: 'write' }], timestamp: 3 },
    ]);
    expect(bytes['application-instructions']).toEqual({ segments: 1, bytes: 3 });
    expect(bytes['harness-system']).toBeUndefined();
    expect(bytes.unattributed).toEqual({ segments: 1, bytes: 5 });
    expect(bytes['tool-schemas']?.segments).toBe(1);
  });

  it('keeps a tool that one system message removes and redeclares, as Pi does', () => {
    const { bytes } = attributeContext([
      systemMessage({ preamble: 'P' }, [readTool]),
      { role: 'system', content: '', toolsRemoved: [{ name: 'read' }], toolsAdded: [readTool], timestamp: 2 },
    ]);
    expect(bytes['tool-schemas']?.segments).toBe(1);
  });

  it('counts UTF-8 bytes, roles, tool results, checkpoints and images by category', () => {
    const { bytes, systemSeen } = attributeContext([
      { role: 'user', content: [{ type: 'text', text: 'héllo' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: {} }] },
      { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'file body' }] },
      { role: 'compactionSummary', summary: 'earlier work' },
      { role: 'something-new', anything: 1 },
    ]);
    expect(systemSeen).toBe(false);
    expect(bytes['user-messages']).toEqual({ segments: 1, bytes: 6 });
    expect(bytes.media).toEqual({ segments: 1, bytes: 4 });
    expect(bytes['assistant-messages']?.bytes).toBeGreaterThan(2);
    expect(bytes['tool-results']).toEqual({ segments: 1, bytes: 9 });
    expect(bytes.checkpoints).toEqual({ segments: 1, bytes: 12 });
    expect(bytes.unattributed?.segments).toBe(1);
  });

  it('runs no getter, Proxy trap or toJSON anywhere in what it measures', () => {
    let touched = 0;
    const trap = <T extends object>(target: T) => new Proxy(target, {
      get(o, k, r) { touched++; return Reflect.get(o, k, r); }, ownKeys(o) { touched++; return Reflect.ownKeys(o); },
      getOwnPropertyDescriptor(o, k) { touched++; return Reflect.getOwnPropertyDescriptor(o, k); }, has(o, k) { touched++; return Reflect.has(o, k); },
    });
    const tool = { name: 'live', description: 'd', parameters: trap({ type: 'object' }) };
    const sections = { preamble: 'P', get addendum() { touched++; return 'rendered on access'; } };
    const result = attributeContext([
      { role: 'system', content: '', sections, toolsAdded: [tool], timestamp: 1 },
      trap({ role: 'user', content: 'hidden' }),
      { role: 'user', content: [{ type: 'text', text: 'ok', toJSON() { touched++; return {}; } }] },
    ], { isOpaque: (value) => types.isProxy(value) });
    expect(touched).toBe(0);
    expect(result.opaque).toBeGreaterThanOrEqual(2);
    expect(result.bytes['application-instructions']).toBeUndefined();
    expect(jsonBytes(trap({ a: 1 }), { isOpaque: (value) => types.isProxy(value) })).toBe(0);
    expect(touched).toBe(0);
  });

  it('skips a proxied content array before reading even its length', () => {
    let touched = 0;
    const content = new Proxy([{ type: 'text', text: 'hi' }], {
      get(o, k, r) { touched++; return Reflect.get(o, k, r); }, ownKeys(o) { touched++; return Reflect.ownKeys(o); },
      getOwnPropertyDescriptor(o, k) { touched++; return Reflect.getOwnPropertyDescriptor(o, k); },
    });
    const result = attributeContext([{ role: 'user', content }, { role: 'system', content, sections: {}, toolsAdded: content }], { isOpaque: (value) => types.isProxy(value) });
    expect(touched).toBe(0);
    expect(result.opaque).toBeGreaterThanOrEqual(2);
  });

  it('counts a very long string by length instead of scanning it', () => {
    const long = 'é'.repeat(70_000);
    expect(attributeContext([{ role: 'user', content: long }]).bytes['user-messages']?.bytes).toBe(70_000);
    expect(attributeContext([{ role: 'user', content: 'é'.repeat(10) }]).bytes['user-messages']?.bytes).toBe(20);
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
  schemaVersion: 1, kind: 'inference', sequence: 1, harness: 'pi', runtime: 'sdk',
  timestamp: 1, observationLevel: 'logical', coverage: 'partial',
  categories: [{ category: 'user-messages', segments: 1, bytes: 10, estimatedTokens: 3, quality: 'estimated' }],
  inputBytes: 10, payloadHookCalls: 1, costBasis: 'unknown', status: 'completed', warnings: [], observerErrors: 0,
  ...overrides,
});

describe('parseContextTrace', () => {
  it('keeps only named fields, and never a provider, model, path or prompt', () => {
    const parsed = parseContextTrace(inference({ prompt: SECRET, nested: { secret: SECRET }, provider: 'sk-demo-credential-123',
      modelId: 'profiles/private.json', payloadBytes: 10, inferenceId: 'deadbeef-2468' }));
    expect(parsed).toEqual(inference());
    for (const leak of [SECRET, 'sk-demo', 'private.json', 'payloadBytes', 'deadbeef']) expect(JSON.stringify(parsed)).not.toContain(leak);
  });

  it.each([
    ['a provider-payload claim', { observationLevel: 'provider-payload' }],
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
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const pi: PiObserverHost = {
    on: (name, handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler as unknown as Handler]); },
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
    observeContext(pi, { emit: (_ctx, record) => records.push(record), now: () => clock });
    const system = systemMessage({ preamble: `You are Pi. ${SECRET}`, addendum: SECRET, project_context: '<project_context>/repo/AGENTS.md rules</project_context>' }, [readTool]);
    const first = deepFreeze({ messages: [system, userTurn] });
    const payload = deepFreeze({ model: 'fixture-model', messages: [{ role: 'user', content: SECRET }] });
    const toolTurn = deepFreeze({ messages: [system, userTurn, assistant('toolUse'), { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: SECRET }] }] });
    const results = [
      ...fire('context_with_system', first), ...fire('before_provider_request', { payload }),
      ...fire('message_end', deepFreeze({ message: assistant('toolUse') })),
      ...fire('message_end', deepFreeze({ message: { role: 'toolResult' } })),
      ...fire('context_with_system', toolTurn), ...fire('before_provider_request', { payload }),
    ];
    clock = 1_250;
    results.push(...fire('message_end', deepFreeze({ message: assistant('stop', 200) })));
    expect(results.every((result) => result === undefined)).toBe(true);
    expect(records).toHaveLength(2);
    const [one, two] = records as ContextInferenceTrace[];
    expect(one).toMatchObject({ kind: 'inference', sequence: 1, status: 'completed',
      contextWindow: 65_536, observationLevel: 'logical', coverage: 'partial', payloadHookCalls: 1,
      inputTokens: 120, outputTokens: 7, cacheReadTokens: 30, cacheWriteTokens: 0, costUsd: 0.25, costBasis: 'api-equivalent-estimate',
      warnings: [], observerErrors: 0 });
    expect(two).toMatchObject({ sequence: 2, status: 'completed', inputTokens: 200, latencyMs: 250 });
    // Estimated shares add up to everything the provider counted as prompt (input + cache read).
    expect(one.categories.reduce((sum, entry) => sum + entry.estimatedTokens, 0)).toBeCloseTo(150, -1);
    expect(one.categories.map((entry) => entry.category)).toEqual(expect.arrayContaining(['harness-system', 'application-instructions', 'project-instructions', 'tool-schemas', 'user-messages']));
    expect(one.categories.find((entry) => entry.category === 'tool-schemas')?.segments).toBe(1);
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
    fire('context_with_system', { messages: [userTurn] });
    fire('context_with_system', { messages: [userTurn] });
    fire('message_end', { message: { role: 'assistant', stopReason: 'aborted' } });
    expect(records.map((record) => (record as ContextInferenceTrace).status)).toEqual(['unknown', 'cancelled']);
    expect((records[0] as ContextInferenceTrace).warnings).toEqual(expect.arrayContaining(['superseded-before-completion', 'payload-hook-not-fired', 'usage-missing', 'system-prompt-unobserved']));
  });

  it('keeps the session unaffected when the observer itself fails, and counts the failures', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    let fail = true;
    observeContext(pi, { emit: (_ctx, record) => { if (fail) throw new Error('emit failed'); records.push(record); } });
    expect([...fire('context_with_system', { messages: [userTurn] }), ...fire('message_end', { message: assistant('stop') })]).toEqual([undefined, undefined]);
    fail = false;
    fire('context_with_system', { messages: [userTurn] });
    fire('message_end', { message: assistant('stop') });
    expect(records).toHaveLength(1);
    expect((records[0] as ContextInferenceTrace).observerErrors).toBe(1);
  });

  it('contains a handler that throws and counts it in the next record', () => {
    const { pi, fire, ctx } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record) });
    const model = ctx.model;
    Object.defineProperty(ctx, 'model', { configurable: true, get() { throw new Error('model unavailable'); } });
    expect(fire('context_with_system', { messages: [userTurn] })).toEqual([undefined]);
    Object.defineProperty(ctx, 'model', { configurable: true, value: model });
    fire('context_with_system', { messages: [userTurn] });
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
    fire('context_with_system', { messages: [userTurn] });
    expect(fire('before_provider_request', { payload })).toEqual([undefined]);
    expect(touched).toBe(0);
    expect(target.model).toBe('fixture-model');
  });

  it('reports usage the provider never sent as missing, not as a measured zero', () => {
    const { pi, fire } = fakePi();
    const records: ContextTrace[] = [];
    observeContext(pi, { emit: (_ctx, record) => records.push(record) });
    // Pi's OpenAI-compatible path leaves usage at its zero initial values when none arrives.
    fire('context_with_system', { messages: [userTurn] });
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
    fire('context_with_system', { messages: [userTurn] });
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
    fire('context_with_system', { messages: [userTurn] });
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

  it('cuts a torn last line back when a session reopens its file, before appending', async () => {
    const file = path.join(await tempRoot(), 'context-trace.jsonl');
    await fs.writeFile(file, JSON.stringify(inference({ sequence: 1 })) + '\n' + '{"torn');
    const store = new JsonlContextTraceStore(file);
    store.append(parseContextTrace(inference({ sequence: 2 }))!);
    await store.flush();
    const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
    expect(lines.map((line) => JSON.parse(line).sequence)).toEqual([1, 2]);
  });

  it('stops writing when an existing trace cannot be read, rather than append to a line it cannot see', async () => {
    const file = path.join(await tempRoot(), 'context-trace.jsonl');
    await fs.mkdir(file); // Reading a directory fails like an unreadable file does.
    const log = vi.fn();
    const store = new JsonlContextTraceStore(file, log);
    store.append(parseContextTrace(inference())!);
    await store.flush();
    expect(store.dropped).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not read the existing context trace'));
  });

  it('runs one drain at a time however records arrive', async () => {
    const file = path.join(await tempRoot(), 'context-trace.jsonl');
    let sizes = 0;
    const holder: { store?: JsonlContextTraceStore } = {};
    const io = {
      // Each size check lets one more record arrive, as a busy session would.
      size: async (name: string) => { sizes++; if (sizes < 6) holder.store?.append(parseContextTrace(inference({ sequence: 10 + sizes }))!); return fs.stat(name).then((st) => st.size, () => 0); },
      append: (name: string, text: string) => fs.appendFile(name, text),
      truncate: (name: string, size: number) => fs.truncate(name, size),
    };
    const store = new JsonlContextTraceStore(file, () => {}, undefined, io);
    holder.store = store;
    const drains = vi.spyOn(store as unknown as { drain(): Promise<void> }, 'drain');
    store.append(parseContextTrace(inference({ sequence: 1 }))!);
    await store.flush();
    // The running drain took every record; no further drain was started for them.
    expect(drains).toHaveBeenCalledTimes(1);
    const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
    expect(lines).toHaveLength(6);
    // One size check per batch written, no idle drains on top.
    expect(sizes).toBe(6);
  });
});

describe('launch and adapter', () => {
  it('turns tracing on only for Pi SDK sessions with the explicit developer opt-in', () => {
    expect(piContextTraceMode('sdk', { VOCS_CODE_CONTEXT_TRACE: 'metadata' })).toBe('metadata');
    expect(piContextTraceMode('cli', { VOCS_CODE_CONTEXT_TRACE: 'metadata' })).toBe('off');
    expect(piContextTraceMode('sdk', {})).toBe('off');
    expect(piContextTraceMode('sdk', { VOCS_CODE_CONTEXT_TRACE: '1' })).toBe('off');
  });

  async function host(runtime: 'sdk' | 'cli', options: { observer?: boolean; lateRecord?: unknown; keepRoot?: string } = {}) {
    const root = options.keepRoot ?? await tempRoot();
    if (options.observer !== false) {
      await fs.mkdir(path.join(root, 'resources', 'pi'), { recursive: true });
      await fs.writeFile(path.join(root, 'resources', 'pi', 'vocs-code-context.ts'), 'export default () => {};');
      await fs.writeFile(path.join(root, 'resources', 'pi', 'context-trace.ts'), 'export {};');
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
    await h.notify(inference({ sequence: 2, inputBytes: -1, note: SECRET }));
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

  it('starts the session with tracing off when the observer cannot import its module', async () => {
    vi.stubEnv('VOCS_CODE_CONTEXT_TRACE', 'metadata');
    const h = await host('sdk', { observer: true });
    await h.adapter.dispose();
    await fs.rm(path.join(h.root, 'resources', 'pi', 'context-trace.ts'));
    const again = await host('sdk', { observer: false, keepRoot: h.root });
    expect(JSON.stringify(JSON.parse(again.launch[1].at(-1)).extensionPaths)).not.toContain('vocs-code-context');
    expect(again.launch[2].env.VOCS_CODE_CONTEXT_TRACE).toBe('off');
    await again.adapter.dispose();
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
