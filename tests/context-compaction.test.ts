import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_COMPACTION_PRESETS,
  autoCompactionTokenThreshold,
  contextWindowUsage,
  hasReachedAutoCompactionThreshold,
  sanitizePersistedContextUsage,
} from '../src/shared/compaction';
import type { AppSettings, ProviderConfig, SessionEvent, SessionMeta, UsageTotals } from '../src/shared/types';
import { defaultSettings, normalizeSettings } from '../src/main/settings';
import { fetchProviderModels } from '../src/main/models/providers';
import { enrichModelsFromProviders } from '../src/main/models/static-models';
import { SessionManager } from '../src/main/session-manager';
import { ClaudeAdapter } from '../src/main/harness/claude';
import { claudeModelToInfo } from '../src/main/models/claude-catalog';
import { CodexAppServerAdapter } from '../src/main/harness/codex-app-server';
import type { HarnessAdapter } from '../src/main/harness/types';
import { makeTestHarnessContext } from './support/harness-context';
import type { AnalyticsStore } from '../src/main/analytics';
import type { RuntimeResolver } from '../src/main/runtime';
import type { SettingsStore } from '../src/main/settings';
import type { SessionStore } from '../src/main/store';

const usage = (contextTokens: number, contextWindow?: number): UsageTotals => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
  turns: 1,
  contextTokens,
  contextWindow,
});

const settleMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

/** A configured window is pushed through an awaited adapter call, so it needs a full task turn. */
const settleAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('automatic compaction thresholds', () => {
  it('normalizes every preset and rejects malformed persisted values', () => {
    for (const preset of AUTO_COMPACTION_PRESETS) {
      expect(normalizeSettings({ autoCompactionThreshold: preset.value }).autoCompactionThreshold).toBe(preset.value);
    }
    expect(defaultSettings().autoCompactionThreshold).toBeUndefined();
    expect(normalizeSettings({ autoCompactionThreshold: '95%' as never }).autoCompactionThreshold).toBeUndefined();
  });

  it('supports model-relative percentages and absolute token thresholds', () => {
    expect(autoCompactionTokenThreshold('50%', usage(0, 200_000))).toBe(100_000);
    expect(hasReachedAutoCompactionThreshold('75%', usage(149_999, 200_000))).toBe(false);
    expect(hasReachedAutoCompactionThreshold('75%', usage(150_000, 200_000))).toBe(true);
    expect(hasReachedAutoCompactionThreshold('50%', usage(900_000))).toBe(false);
    expect(hasReachedAutoCompactionThreshold('500k', usage(500_000))).toBe(true);
  });

  it('computes shared context window usage with clamping and rejects invalid readings', () => {
    expect(contextWindowUsage(usage(64_000, 200_000))).toEqual({
      used: 64_000,
      limit: 200_000,
      ratio: 0.32,
      clampedRatio: 0.32,
      percent: 32,
    });
    expect(contextWindowUsage(usage(5_580_000, 1_000_000))).toEqual({
      used: 5_580_000,
      limit: 1_000_000,
      ratio: 5.58,
      clampedRatio: 1,
      percent: 100,
    });
    expect(contextWindowUsage(usage(0, 200_000))).toBeNull();
    expect(contextWindowUsage(usage(10_000, 0))).toBeNull();
    expect(contextWindowUsage(usage(10_000))).toBeNull();
    expect(contextWindowUsage(undefined)).toBeNull();
  });

  it('sanitizes impossible persisted Claude contextTokens > contextWindow while leaving valid and other-harness usage untouched', () => {
    const corrupted = { ...usage(5_580_000, 1_000_000), inputTokens: 80_000, cacheReadTokens: 5_500_000 };
    expect(sanitizePersistedContextUsage('claude', corrupted)).toBe(true);
    expect(corrupted.contextTokens).toBeUndefined();
    expect(corrupted.contextWindow).toBe(1_000_000);
    expect(corrupted.inputTokens).toBe(80_000);
    expect(corrupted.cacheReadTokens).toBe(5_500_000);

    const validClaude = usage(420_000, 1_000_000);
    expect(sanitizePersistedContextUsage('claude', validClaude)).toBe(false);
    expect(validClaude.contextTokens).toBe(420_000);

    const otherHarness = usage(300_000, 272_000);
    expect(sanitizePersistedContextUsage('codex', otherHarness)).toBe(false);
    expect(otherHarness.contextTokens).toBe(300_000);
  });

  it('requests compaction once per crossing and re-arms below the threshold', async () => {
    const fixture = compactionFixture('50%');

    fixture.emit({ type: 'usage', totals: usage(100_000, 200_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);
    expect(fixture.transcript.map((item) => (item.kind === 'info' ? item.text : '')).join('\n')).toContain('50% of context window');

    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);

    fixture.emit({ type: 'status', status: 'running' });
    fixture.emit({ type: 'usage', totals: usage(90_000, 200_000) });
    fixture.emit({ type: 'usage', totals: usage(120_000, 200_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(2);
  });

  it('waits for queued follow-ups before requesting compaction', async () => {
    const fixture = compactionFixture('100k');
    fixture.session.queued = 1;
    fixture.emit({ type: 'usage', totals: usage(125_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).not.toHaveBeenCalled();

    fixture.session.queued = 0;
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);
  });

  it('holds a new turn until asynchronous compaction settles', async () => {
    let finish: () => void = () => undefined;
    const operation = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const fixture = compactionFixture('100k', () => operation);
    fixture.emit({ type: 'usage', totals: usage(125_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();

    const sending = fixture.manager.send(fixture.session.id, { text: 'next turn' });
    await settleMicrotasks();
    expect(fixture.send).not.toHaveBeenCalled();
    finish();
    await sending;
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'next turn' }));
  });

  it('retries a no-op compaction after more history is available', async () => {
    const fixture = compactionFixture('100k', async () => false);
    fixture.emit({ type: 'usage', totals: usage(125_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);

    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);
    if (fixture.active.autoCompactionRetryTimer) clearTimeout(fixture.active.autoCompactionRetryTimer);
    fixture.active.autoCompactionRetryTimer = null;
    fixture.active.autoCompactionRetryAt = 0;
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(2);
  });

  it('reevaluates automatically when a no-op backoff expires', async () => {
    vi.useFakeTimers();
    const results: Array<boolean | undefined> = [false, undefined];
    const fixture = compactionFixture('100k', async () => results.shift());
    try {
      fixture.emit({ type: 'usage', totals: usage(125_000) });
      fixture.emit({ type: 'status', status: 'idle' });
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.compact).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(fixture.compact).toHaveBeenCalledTimes(2);
    } finally {
      if (fixture.active.autoCompactionRetryTimer) clearTimeout(fixture.active.autoCompactionRetryTimer);
      vi.useRealTimers();
    }
  });

  it('reports a failed automatic request and backs off instead of looping', async () => {
    const fixture = compactionFixture('100k', async () => {
      throw new Error('quota exceeded');
    });
    fixture.emit({ type: 'usage', totals: usage(125_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);
    expect(fixture.active.autoCompactionLatched).toBe(false);
    expect(fixture.active.autoCompactionRetryAt).toBeGreaterThan(Date.now());
    expect(fixture.active.autoCompactionRetryTimer).not.toBeNull();
    expect(fixture.transcript.some((item) => item.kind === 'info' && item.text.includes('quota exceeded'))).toBe(true);

    fixture.emit({ type: 'status', status: 'idle' });
    await settleMicrotasks();
    expect(fixture.compact).toHaveBeenCalledTimes(1);
  });
});

describe('engines that compact themselves', () => {
  const nativeEngine = () => ({ setAutoCompactionWindow: vi.fn(async () => undefined) });

  it('hands over the window for inside a turn, and still asks for compaction between turns', async () => {
    const engine = nativeEngine();
    const fixture = compactionFixture('75%', async () => undefined, engine);

    fixture.emit({ type: 'usage', totals: usage(800_000, 1_000_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();

    expect(engine.setAutoCompactionWindow).toHaveBeenCalledWith(750_000);
    expect(fixture.compact).toHaveBeenCalledTimes(1);
  });

  it('waits for a reported context window before handing over a percentage', async () => {
    const engine = nativeEngine();
    const fixture = compactionFixture('75%', async () => undefined, engine);

    fixture.emit({ type: 'usage', totals: usage(0) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();
    expect(engine.setAutoCompactionWindow).not.toHaveBeenCalled();

    fixture.emit({ type: 'usage', totals: usage(10, 200_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();
    expect(engine.setAutoCompactionWindow).toHaveBeenCalledWith(150_000);
  });

  it('does not repeat the window the engine already has', async () => {
    const engine = nativeEngine();
    const fixture = compactionFixture('100k', async () => undefined, engine);

    fixture.emit({ type: 'usage', totals: usage(120_000, 200_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();

    expect(engine.setAutoCompactionWindow).toHaveBeenCalledTimes(1);
  });

  it('tries again when the engine rejects the window', async () => {
    const engine = {
      setAutoCompactionWindow: vi.fn(async (): Promise<void> => {
        throw new Error('unsupported');
      }),
    };
    const fixture = compactionFixture('100k', async () => undefined, engine);

    fixture.emit({ type: 'usage', totals: usage(120_000, 200_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();
    expect(engine.setAutoCompactionWindow).toHaveBeenCalledTimes(1);
    expect(fixture.active.autoCompactionWindow).toBeUndefined();

    engine.setAutoCompactionWindow.mockResolvedValueOnce(undefined);
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();
    expect(engine.setAutoCompactionWindow).toHaveBeenCalledTimes(2);
    expect(fixture.active.autoCompactionWindow).toBe(100_000);
  });

  it('gives the engine back its own default when the threshold is cleared', async () => {
    const engine = nativeEngine();
    const fixture = compactionFixture('100k', async () => undefined, engine);

    fixture.emit({ type: 'usage', totals: usage(120_000, 200_000) });
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();
    expect(engine.setAutoCompactionWindow).toHaveBeenCalledWith(100_000);

    fixture.settings.autoCompactionThreshold = undefined;
    fixture.emit({ type: 'status', status: 'idle' });
    await settleAsync();
    expect(engine.setAutoCompactionWindow).toHaveBeenLastCalledWith(undefined);
  });
});

describe('adapter compaction coordination', () => {
  it('does not resolve until Claude reports that manual compaction finished', async () => {
    const adapter = new ClaudeAdapter(makeTestHarnessContext({ emit: vi.fn(), session: () => ({ usage: usage(0) }) as SessionMeta }));
    (adapter as unknown as { q: object }).q = {};
    let settled = false;
    const compacting = adapter.compact().then(() => {
      settled = true;
    });
    await settleMicrotasks();
    expect(settled).toBe(false);

    (adapter as unknown as { handle: (message: unknown, query: unknown) => void }).handle(
      { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 150_000, post_tokens: 30_000 } },
      {},
    );
    await compacting;
    expect(settled).toBe(true);
  });

  it.each([
    ['succeeds', true, 'completed'], ['fails', false, 'failed'], ['is stopped', false, 'interrupted']
  ] as const)('settles with the turn that Codex compacts in, when it %s', async (_how, compacts, status) => {
    const notifications = new Map<string, (params: unknown) => void>();
    const notify = (method: string, params: object) => notifications.get(method)?.({ threadId: 'thread-1', ...params });
    const adapter = new CodexAppServerAdapter(makeTestHarnessContext({ emit: vi.fn(), updateMeta: vi.fn(), session: () => ({ usage: usage(0), config: {} }) as SessionMeta }));
    const rpc = { request: vi.fn(async () => ({})), onNotification: (method: string, handler: (params: unknown) => void) => notifications.set(method, handler) };
    Object.assign(adapter, { rpc, threadId: 'thread-1' });
    (adapter as unknown as { wireNotifications: (client: object) => void }).wireNotifications(rpc);
    const started = () => rpc.request.mock.calls.filter((call: unknown[]) => call[0] === 'turn/start').length;
    let outcome: string | undefined;
    const compacting = adapter.compact().then(() => { outcome = 'done'; }, (error: Error) => { outcome = error.message; });
    await settleMicrotasks();
    // One sent just before starts late and is interrupted for it. That says nothing about the compaction.
    notify('turn/started', { turn: { id: 'before' } });
    await adapter.send({ text: 'afterwards', mode: 'queue' });
    notify('turn/completed', { turn: { id: 'before', status: 'interrupted', error: null, durationMs: 1 } });
    notify('turn/started', { turn: { id: 'own' } });
    notify('item/started', { turnId: 'own', item: { id: 'k', type: 'contextCompaction' } });
    if (compacts) notify('item/completed', { turnId: 'own', item: { id: 'k', type: 'contextCompaction' } });
    await settleAsync();
    expect(outcome).toBeUndefined();
    expect(started(), 'Codex would refuse it').toBe(0);
    notify('turn/completed', { turn: { id: 'own', status, error: status === 'failed' ? { message: 'no quota' } : null, durationMs: 1 } });
    await settleAsync();
    expect(started()).toBe(1);
    expect(outcome).toBe(compacts ? 'done' : status === 'failed' ? 'no quota' : 'Codex ended context compaction without compacting.');
    await compacting;
  });

  it('does not resolve until Codex emits thread/compacted', async () => {
    const adapter = new CodexAppServerAdapter(makeTestHarnessContext({
      emit: vi.fn(),
      session: () => ({ usage: usage(0) }) as SessionMeta,
    }));
    const notifications = new Map<string, (params: unknown) => void>();
    const request = vi.fn(async () => ({}));
    const rpc = {
      request,
      onNotification: (method: string, handler: (params: unknown) => void) => notifications.set(method, handler),
    };
    (adapter as unknown as { rpc: object; threadId: string }).rpc = rpc;
    (adapter as unknown as { threadId: string }).threadId = 'thread-1';
    (adapter as unknown as { wireNotifications: (client: object) => void }).wireNotifications(rpc);

    let settled = false;
    const compacting = adapter.compact().then(() => {
      settled = true;
    });
    await settleMicrotasks();
    expect(request).toHaveBeenCalledWith('thread/compact/start', { threadId: 'thread-1' });
    expect(settled).toBe(false);
    notifications.get('thread/compacted')?.({ threadId: 'thread-1' });
    await compacting;
    expect(settled).toBe(true);
  });
});

describe('model context metadata', () => {
  it('uses Claude canonical model ids to enrich selectable aliases', () => {
    const model = claudeModelToInfo({ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet 5' });
    expect(model.id).toBe('claude-sonnet-5');
    expect(model.contextWindow).toBe(1_000_000);
  });

  it('preserves reported limits, fills known snapshots, and leaves unknown catalogs honest', () => {
    const providers = defaultSettings().providers;
    const models = enrichModelsFromProviders(
      [
        { id: 'claude-opus-5-20260101', provider: 'anthropic', displayName: 'Claude snapshot' },
        { id: 'gpt-5.4-2026-01-01', provider: 'openai', displayName: 'GPT snapshot' },
        { id: 'gpt-5.4-128k', provider: 'openai', displayName: 'Different context variant' },
        { id: 'custom', provider: 'openai', displayName: 'Custom', contextWindow: 64_000 },
        { id: 'auto', provider: 'cursor', displayName: 'Auto' },
      ],
      providers,
    );
    expect(models[0].contextWindow).toBe(1_000_000);
    expect(models[1].contextWindow).toBe(272_000);
    expect(models[2].contextWindow).toBeUndefined();
    expect(models[3].contextWindow).toBe(64_000);
    expect(models[4].contextWindow).toBeUndefined();
  });

  it('reads common context fields from OpenAI-compatible model catalogs', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [
        { id: 'local-chat', object: 'model', created: 0, owned_by: 'local', context_length: 131_072 },
        { id: 'vllm-chat', object: 'model', created: 0, owned_by: 'local', max_model_len: 32_768 },
      ] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const models = await fetchProviderModels(
        { id: 'local', kind: 'openai-compatible', name: 'Local', baseUrl: `http://127.0.0.1:${port}/v1`, hasApiKey: false, models: [], enabled: true },
        undefined,
      );
      expect(models).toHaveLength(2);
      expect(models[0].contextWindow).toBe(131_072);
      expect(models[1].contextWindow).toBe(32_768);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it('takes OpenRouter reasoning levels from the provider catalog over a harness map', () => {
    const providers: ProviderConfig[] = [
      {
        id: 'openrouter',
        kind: 'openrouter',
        name: 'OpenRouter',
        hasApiKey: true,
        enabled: true,
        models: [
          { id: 'deepseek/deepseek-v4.1-flash', provider: 'openrouter', displayName: 'DeepSeek: DeepSeek V4.1 Flash', supportedEfforts: ['max', 'high', 'low'], defaultEffort: 'high' }
        ]
      }
    ];
    const enriched = enrichModelsFromProviders(
      [{ id: 'deepseek/deepseek-v4.1-flash', provider: 'openrouter', displayName: 'DeepSeek: DeepSeek V4.1 Flash', supportedEfforts: ['high', 'xhigh'] }],
      providers,
    );
    expect(enriched[0].supportedEfforts).toEqual(['max', 'high', 'low']);
    expect(enriched[0].defaultEffort).toBe('high');
    // Only OpenRouter models defer to the provider catalog; other harnesses keep their own levels.
    const other = enrichModelsFromProviders([{ id: 'claude-opus-5', provider: 'anthropic', displayName: 'Claude Opus 5', supportedEfforts: ['high'] }], providers);
    expect(other[0].supportedEfforts).toEqual(['high']);
  });
});

describe('what the window hears of a compaction', () => {
  const deferred = () => {
    let resolve: (value?: boolean) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const promise = new Promise<boolean | void>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };
  const over = (fixture: ReturnType<typeof compactionFixture>) => {
    fixture.emit({ type: 'usage', totals: usage(125_000) });
    fixture.emit({ type: 'status', status: 'idle' });
  };

  it.each([
    ['succeeds', 'auto'], ['fails', 'auto'], ['is skipped', 'auto'],
    ['succeeds', 'manual'], ['fails', 'manual'], ['is skipped', 'manual']
  ] as const)('is told when one begins, and when it %s (%s)', async (how, asked) => {
    const run = deferred();
    const fixture = compactionFixture(asked === 'auto' ? '100k' : undefined, () => run.promise);
    over(fixture);
    const manual = asked === 'manual' ? fixture.manager.compact(fixture.session.id).catch(() => undefined) : undefined;
    await settleAsync();
    expect(fixture.pushed.at(-1)).toEqual({});
    // A window that opens now asks for the list.
    expect(fixture.manager.list()[0]?.compacting).toEqual({});

    if (how === 'fails') run.reject(new Error('boom'));
    else run.resolve(how === 'succeeds');
    await manual;
    await settleAsync();
    expect(fixture.pushed.at(-1)).toBeUndefined();
    expect(fixture.session.compacting).toBeUndefined();
    if (how === 'fails' && asked === 'auto') expect(JSON.stringify(fixture.transcript)).toContain('Automatic context compaction failed: boom');
    if (fixture.active.autoCompactionRetryTimer) clearTimeout(fixture.active.autoCompactionRetryTimer);
  });

  it('is told at once when the session is stopped, though the harness takes its time', async () => {
    const run = deferred();
    const disposal = deferred();
    const fixture = compactionFixture('100k', () => run.promise, { dispose: () => disposal.promise as Promise<void> });
    over(fixture);
    await settleAsync();
    expect(fixture.pushed.at(-1)).toEqual({});
    const stopping = fixture.manager.stop(fixture.session.id);
    await settleAsync();
    expect(fixture.pushed.at(-1)).toBeUndefined();
    disposal.resolve();
    run.reject(new Error('stopped'));
    await stopping;
    await settleAsync();
    expect(fixture.pushed.at(-1)).toBeUndefined();
  });

  it('says that a message waits, records it once and hands it over once', async () => {
    const run = deferred();
    const fixture = compactionFixture('100k', () => run.promise);
    over(fixture);
    await settleAsync();
    const sending = fixture.manager.send(fixture.session.id, { text: 'next turn' });
    await settleAsync();
    expect(fixture.pushed.at(-1)).toEqual({ waiting: true });
    expect(fixture.send).not.toHaveBeenCalled();
    run.resolve();
    await sending;
    await settleAsync();
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.published.filter((event) => event.type === 'item.upsert' && event.item.kind === 'user')).toHaveLength(1);
    expect(fixture.pushed.at(-1)).toBeUndefined();
  });

  it('says that the message waits which set the compaction off', async () => {
    const run = deferred();
    const fixture = compactionFixture('100k', () => run.promise);
    fixture.session.status = 'idle';
    fixture.session.usage = usage(125_000);
    const sending = fixture.manager.send(fixture.session.id, { text: 'next turn' });
    await settleAsync();
    expect(fixture.pushed.at(-1)).toEqual({ waiting: true });
    run.resolve();
    await sending;
    expect(fixture.send).toHaveBeenCalledTimes(1);
  });

  it('follows a harness that compacts inside a turn, and lets go when the turn ends without a word', () => {
    const fixture = compactionFixture(undefined);
    fixture.emit({ type: 'compaction', active: true });
    expect(fixture.pushed.at(-1)).toEqual({});
    fixture.emit({ type: 'compaction', active: false });
    expect(fixture.pushed.at(-1)).toBeUndefined();
    fixture.emit({ type: 'compaction', active: true });
    fixture.emit({ type: 'status', status: 'running' });
    expect(fixture.pushed.at(-1)).toEqual({});
    fixture.emit({ type: 'status', status: 'idle' });
    expect(fixture.pushed.at(-1)).toBeUndefined();
    expect(fixture.published.some((event) => event.type === 'compaction')).toBe(false);
  });
});

function compactionFixture(
  threshold: AppSettings['autoCompactionThreshold'],
  compactImpl: () => Promise<boolean | void> = async () => undefined,
  adapterOverrides: Partial<HarnessAdapter> = {},
) {
  const settings = { ...defaultSettings(), autoCompactionThreshold: threshold };
  const session: SessionMeta = {
    id: 'compact-session',
    title: 'Compact session',
    createdAt: 1,
    updatedAt: 1,
    config: { harness: 'pi', projectRoot: 'G:/project', permissionMode: 'ask' },
    cwd: 'G:/project',
    status: 'running',
    harnessRef: {},
    usage: usage(0),
    queued: 0,
  };
  const transcript: Extract<SessionEvent, { type: 'item.upsert' }>['item'][] = [];
  const compact = vi.fn(compactImpl);
  const send = vi.fn(async () => undefined);
  const adapter: HarnessAdapter = {
    id: 'pi',
    busy: false,
    start: vi.fn(async () => undefined),
    send,
    interrupt: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    setEffort: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    compact,
    dispose: vi.fn(async () => undefined),
    ...adapterOverrides,
  };
  const store = {
    list: () => [session],
    get: (id: string) => (id === session.id ? session : undefined),
    upsert: vi.fn(async () => undefined),
    appendTranscript: vi.fn(async (_id: string, item: (typeof transcript)[number]) => {
      transcript.push(item);
    }),
  } as unknown as SessionStore;
  /** What each push said of the compaction. */
  const pushed: SessionMeta['compacting'][] = [];
  const published: SessionEvent[] = [];
  const manager = new SessionManager({
    store,
    settings: { get: () => settings } as unknown as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { recordUsage: vi.fn(), recordTurn: vi.fn(), touchSession: vi.fn(), recordToolCall: vi.fn(), recordUserMessage: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined,
    pushEvent: (envelope) => { published.push(envelope.event); },
    pushSessions: ([meta]) => { pushed.push(meta?.compacting && { ...meta.compacting }); },
    notify: vi.fn(),
    log: vi.fn(),
  });
  const active = {
    adapter,
    approvals: new Map(),
    liveItems: new Map(),
    dirty: new Set<string>(),
    lastAssistantText: '',
    starting: null,
    models: null,
    autoCompactionThreshold: undefined,
    autoCompactionLatched: false,
    autoCompactionRetryAt: 0,
    autoCompactionRetryTimer: null,
    compactionInFlight: null,
    autoCompactionWindow: undefined,
    goalContinuationTimer: null,
  };
  (manager as unknown as { active: Map<string, typeof active> }).active.set(session.id, active);
  const emit = (event: SessionEvent) => (manager as unknown as { emit: (id: string, value: SessionEvent) => void }).emit(session.id, event);
  return { active, compact, emit, manager, published, pushed, send, session, settings, transcript };
}
