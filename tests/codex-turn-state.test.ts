/**
 * Offline tests for the Codex app-server turn lifecycle. A turn that outlives the old five-minute
 * request timeout must stay busy while notifications stream (issue #130), and a late turn/start
 * response must not resurrect a finished turn.
 */
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerAdapter } from '../src/main/harness/codex-app-server';
import { emptyUsage } from '../src/main/models/static-models';
import type { SessionEvent, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

interface PendingRequest {
  method: string;
  params: unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

function fixture() {
  const events: SessionEvent[] = [];
  let queuedCount = 0;
  const ctx = makeTestHarnessContext({
    emit: (e: SessionEvent) => events.push(e),
    session: () => ({ cwd: process.cwd(), usage: emptyUsage() }) as SessionMeta,
    permissionMode: () => 'auto',
    updateMeta: (patch: Partial<SessionMeta>) => { queuedCount = patch.queued ?? queuedCount; },
    updateRef: vi.fn(),
    log: vi.fn(),
    sessionDir: process.cwd()
  });
  const adapter = new CodexAppServerAdapter(ctx);
  const notifications = new Map<string, (params: unknown) => void>();
  const pending: PendingRequest[] = [];
  const rpc = {
    request: vi.fn(
      (method: string, params: unknown) =>
        new Promise((resolve, reject) => {
          pending.push({ method, params, resolve, reject });
        })
    ),
    onNotification: (method: string, handler: (params: unknown) => void) => notifications.set(method, handler),
    onServerRequest: vi.fn()
  };
  (adapter as unknown as { rpc: unknown; threadId: string }).rpc = rpc;
  (adapter as unknown as { threadId: string }).threadId = 'thread-1';
  (adapter as unknown as { wireNotifications: (client: unknown) => void }).wireNotifications(rpc);
  const statuses = () => events.filter((e): e is Extract<SessionEvent, { type: 'status' }> => e.type === 'status').map((e) => e.status);
  const complete = (status: 'completed' | 'interrupted' = 'completed', id = 'turn-1') =>
    notifications.get('turn/completed')!({ threadId: 'thread-1', turn: { id, status, error: null, durationMs: 12 } });
  return { adapter, events, pending, statuses, complete, notifications, queued: () => queuedCount };
}

describe('codex turn/start lifecycle', () => {
  it('keeps the turn running past the old five-minute timeout while notifications stream', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, pending, statuses, complete } = fixture();
      const sending = adapter.send({ text: 'long task' });
      expect(adapter.busy).toBe(true);
      expect(statuses()).toContain('running');

      pending[0]!.resolve({ turn: { id: 'turn-1' } });
      await vi.advanceTimersByTimeAsync(400_000);
      expect(adapter.busy).toBe(true);
      expect(statuses()).not.toContain('idle');

      complete();
      await sending;
      expect(adapter.busy).toBe(false);
      expect(statuses()).toContain('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resurrect a completed turn when turn/start resolves late', async () => {
    const { adapter, pending, complete } = fixture();
    const sending = adapter.send({ text: 'hi' });

    complete();
    expect(adapter.busy).toBe(false);
    pending[0]!.resolve({ turn: { id: 'turn-1' } });
    await sending;

    expect((adapter as unknown as { turnId: string | null }).turnId).toBeNull();
    expect(adapter.busy).toBe(false);
  });

  it('records the turn id from an immediate response', async () => {
    const { adapter, pending } = fixture();
    const sending = adapter.send({ text: 'hi' });
    pending[0]!.resolve({ turn: { id: 'turn-9' } });
    await sending;
    expect((adapter as unknown as { turnId: string | null }).turnId).toBe('turn-9');
    expect(adapter.busy).toBe(true);
  });

  it('interrupts the parent and releases queued input only on parent completion', async () => {
    const { adapter, events, pending, complete, notifications, statuses } = fixture();
    const sending = adapter.send({ text: 'parent task' });
    pending[0]!.resolve({ turn: { id: 'turn-1' } });
    await sending;
    await adapter.send({ text: 'follow-up', mode: 'queue' });

    notifications.get('turn/started')!({ threadId: 'child', turn: { id: 'child-turn' } });
    const interrupting = adapter.interrupt();
    expect(pending[1]).toMatchObject({ method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-1' } });
    pending[1]!.resolve({});
    await interrupting;

    notifications.get('turn/completed')!({ threadId: 'child', turn: { id: 'child-turn', status: 'interrupted', error: null, durationMs: 5 } });
    expect(statuses()).toEqual(['running']);
    expect(pending.map((r) => r.method)).toEqual(['turn/start', 'turn/interrupt']);

    complete('interrupted');
    expect(pending.map((r) => r.method)).toEqual(['turn/start', 'turn/interrupt', 'turn/start']);
    pending[2]!.resolve({ turn: { id: 'turn-2' } });
    await Promise.resolve();
    complete('completed', 'turn-2');
    expect(adapter.busy).toBe(false);
    expect(statuses()).toEqual(['running', 'idle', 'running', 'idle']);
    expect(events.flatMap((e) => e.type === 'item.upsert' && e.item.kind === 'turn' ? [e.item.status] : [])).toEqual(['interrupted', 'completed']);
  });

  it.each(['notification', 'reply'])('steers a starting turn once its ID arrives by %s', async (source) => {
    const { adapter, pending, complete, notifications, queued } = fixture();
    const sending = adapter.send({ text: 'first' });
    await adapter.send({ text: 'redirect', mode: 'steer' });
    await adapter.send({ text: 'later', mode: 'queue' });
    expect(pending).toHaveLength(1);
    expect(queued()).toBe(2);

    const started = () => notifications.get('turn/started')!({ threadId: 'thread-1', turn: { id: 'turn-1' } });
    if (source === 'notification') {
      started();
      expect(pending).toHaveLength(2);
    }
    pending[0]!.resolve({ turn: { id: 'turn-1' } });
    await sending;
    if (source === 'reply') started();
    expect(pending).toHaveLength(2);
    expect(pending[1]).toMatchObject({ method: 'turn/steer', params: { expectedTurnId: 'turn-1', input: [{ text: 'redirect' }] } });
    pending[1]!.resolve({});
    expect(queued()).toBe(1);
    complete();
    expect(pending[2]).toMatchObject({ method: 'turn/start', params: { input: [{ text: 'later' }] } });
    pending[2]!.resolve({ turn: { id: 'turn-2' } });
    complete('completed', 'turn-2');
    expect(queued()).toBe(0);
  });

  it('does not steer the next turn with a late reply for the completed turn', async () => {
    const { adapter, pending, complete } = fixture();
    const first = adapter.send({ text: 'first' });
    await adapter.send({ text: 'next', mode: 'queue' });
    complete();
    await adapter.send({ text: 'redirect next', mode: 'steer' });
    pending[0]!.resolve({ turn: { id: 'turn-1' } });
    await first;
    expect(pending.map(({ method }) => method)).toEqual(['turn/start', 'turn/start']);
    pending[1]!.resolve({ turn: { id: 'turn-2' } });
    await Promise.resolve();
    expect(pending[2]).toMatchObject({ method: 'turn/steer', params: { expectedTurnId: 'turn-2' } });
    pending[2]!.resolve({});
    complete('completed', 'turn-2');
  });

  it.each(['rejection', 'completion'])('delivers queued and steering inputs after %s before the ID', async (end) => {
    const { adapter, pending, complete, queued } = fixture();
    const first = adapter.send({ text: 'first' });
    await adapter.send({ text: 'second', mode: 'queue' });
    await adapter.send({ text: 'third', mode: 'steer' });
    expect(queued()).toBe(2);
    if (end === 'rejection') {
      pending[0]!.reject(new Error('start refused'));
      await expect(first).rejects.toThrow('start refused');
    } else {
      complete();
      pending[0]!.resolve({ turn: { id: 'turn-1' } });
      await first;
    }
    expect(pending[1]).toMatchObject({ method: 'turn/start', params: { input: [{ text: 'second' }] } });
    expect(queued()).toBe(1);
    pending[1]!.resolve({ turn: { id: 'turn-2' } });
    await Promise.resolve();
    expect(pending).toHaveLength(2); // 'third' must not steer the replacement turn.
    complete('completed', 'turn-2');
    expect(pending[2]).toMatchObject({ method: 'turn/start', params: { input: [{ text: 'third' }] } });
    expect(queued()).toBe(0);
    pending[2]!.resolve({ turn: { id: 'turn-3' } });
    complete('completed', 'turn-3');
  });

  it('clears busy and reports idle when turn/start itself fails', async () => {
    const { adapter, pending, statuses } = fixture();
    const err = new Error('transport closed');
    const sending = adapter.send({ text: 'hi' });
    pending[0]!.reject(err);
    await expect(sending).rejects.toThrow('transport closed');
    expect(adapter.busy).toBe(false);
    expect(statuses().filter((s) => s === 'idle')).toHaveLength(1);
  });
});

describe('codex token usage accounting', () => {
  it('stores input tokens excluding the cached subset codex counts inside them', () => {
    const { events, notifications } = fixture();
    notifications.get('thread/tokenUsage/updated')!({
      threadId: 'thread-1',
      tokenUsage: {
        total: { inputTokens: 1_000_000, cachedInputTokens: 900_000, cacheWriteInputTokens: 0, outputTokens: 5_000, reasoningOutputTokens: 1_000, totalTokens: 905_000 },
        last: { totalTokens: 905_000 },
        modelContextWindow: 272_000
      }
    });
    const usage = [...events].reverse().find((e): e is Extract<SessionEvent, { type: 'usage' }> => e.type === 'usage');
    // Cached tokens are a subset of the input count: 100k uncached + 900k cache reads, not 1.9M prompt tokens.
    expect(usage?.totals).toMatchObject({ inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 900_000, cacheWriteTokens: 0, reasoningTokens: 1_000 });
  });

  it('prices each sample at the rate of the model that produced it', async () => {
    const { adapter, events, notifications } = fixture();
    const notify = (inputTokens: number, outputTokens: number) =>
      notifications.get('thread/tokenUsage/updated')!({
        threadId: 'thread-1',
        tokenUsage: {
          total: { inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0, totalTokens: inputTokens + outputTokens },
          last: { totalTokens: inputTokens + outputTokens },
          modelContextWindow: null
        }
      });
    const spend = () => [...events].reverse().find((e): e is Extract<SessionEvent, { type: 'usage' }> => e.type === 'usage')?.totals.costUsd;

    await adapter.setModel({ provider: 'openai', model: 'gpt-5.6-luna' });
    notify(100, 100);
    expect(spend()).toBeCloseTo((100 * 0.2 + 100 * 1.2) / 1_000_000, 10);

    // Sol's rates are 25× Luna's on both counters. The 200 tokens already billed at Luna's rates
    // must keep their price when the model changes mid-session; only the new 200 are Sol's.
    await adapter.setModel({ provider: 'openai', model: 'gpt-5.6-sol' });
    notify(300, 300);
    expect(spend()).toBeCloseTo((100 * 0.2 + 100 * 1.2 + 200 * 5 + 200 * 30) / 1_000_000, 10);
  });

  it('falls back to catalog contextWindow when modelContextWindow is null, ignores zero last.totalTokens, and updates on setModel', async () => {
    const { adapter, events, notifications } = fixture();
    const lastTotals = () => [...events].reverse().find((e): e is Extract<SessionEvent, { type: 'usage' }> => e.type === 'usage')?.totals;

    await adapter.setModel({ provider: 'openai', model: 'gpt-5.4' });
    notifications.get('thread/tokenUsage/updated')!({
      threadId: 'thread-1',
      tokenUsage: {
        total: { inputTokens: 80_000, cachedInputTokens: 60_000, cacheWriteInputTokens: 0, outputTokens: 2_000, reasoningOutputTokens: 0, totalTokens: 82_000 },
        last: { totalTokens: 68_000 },
        modelContextWindow: null
      }
    });
    expect(lastTotals()).toMatchObject({ contextTokens: 68_000, contextWindow: 272_000 });

    // A zero last.totalTokens update must not erase the known context occupancy.
    notifications.get('thread/tokenUsage/updated')!({
      threadId: 'thread-1',
      tokenUsage: {
        total: { inputTokens: 80_000, cachedInputTokens: 60_000, cacheWriteInputTokens: 0, outputTokens: 2_000, reasoningOutputTokens: 0, totalTokens: 82_000 },
        last: { totalTokens: 0 },
        modelContextWindow: 0
      }
    });
    expect(lastTotals()).toMatchObject({ contextTokens: 68_000, contextWindow: 272_000 });

    // Switching models refreshes contextWindow immediately for the active context reading.
    await adapter.setModel({ provider: 'openai', model: 'gpt-5.3-codex-spark' });
    expect(lastTotals()).toMatchObject({ contextTokens: 68_000, contextWindow: 128_000 });
  });
});
