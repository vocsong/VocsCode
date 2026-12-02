import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { sessionFixture } from './support/performance-fixture';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

it.each(['request', 'response', 'Stop', 'ordinary Stop', 'Interrupt'] as const)('orders queued usage at %s', async (phase) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-approval-order-'));
  const store = new SessionStore(dir);
  const [session] = sessionFixture(50);
  session.cwd = dir;
  session.config = { ...session.config, projectRoot: dir, harness: 'native' };
  let ctx!: HarnessContext;
  vi.mocked(createAdapter).mockImplementation((_id, context) => {
    ctx = context;
    return { id: 'native', busy: phase !== 'Interrupt', start: async () => {}, dispose: async () => {}, send: async () => {}, interrupt: async () => {}, setEffort: async () => {}, setModel: async () => {}, setPermissionMode: async () => {} };
  });
  const trace: string[] = [];
  let requestId = '';
  const manager = new SessionManager({
    store, settings: { get: () => defaultSettings() } as never, runtime: undefined as never,
    analytics: { touchSession() {}, recordUserMessage() {}, recordUsage() {}, recordTurn() {}, recordUserInputs() {}, async flush() {} } as never,
    getSecret: async () => undefined, log() {}, notify() {},
    pushEvent: ({ event }) => {
      if (event.type === 'usage') trace.push(`usage:${event.totals.outputTokens}`);
      if (event.type === 'item.upsert' && event.item.kind === 'approval') trace.push(event.item.decision ? 'decision card' : 'request card');
      if (event.type === 'approval.request') { requestId = event.request.id; trace.push('request'); }
      if (event.type === 'approval.resolved') trace.push(`resolved:${event.decision.optionId}`);
    },
    pushSessionIndex: ({ rows }) => {
      for (const { session: row } of rows) trace.push(`row:${row.status}:${row.statusDetail ?? '-'}:${row.usage.outputTokens}`);
    },
  });
  try {
    await store.load();
    await store.upsert(session);
    await manager.send(session.id, { text: 'synthetic turn' });
    if (phase === 'Interrupt') {
      ctx.emit({ type: 'item.upsert', item: { id: 'finished-turn', kind: 'turn', ts: Date.now(), status: 'interrupted' } });
    }
    vi.useFakeTimers();
    ctx.emit({ type: 'status', status: 'running', detail: 'Prior detail' });
    const usage = (outputTokens: number) => ctx.emit({ type: 'usage', totals: { ...session.usage, outputTokens } });
    usage(1);
    trace.length = 0;
    usage(2);
    expect(trace, 'second usage is queued').toEqual([]);
    if (phase === 'ordinary Stop') {
      await manager.stop(session.id);
      const expected = ['row:running:Prior detail:2', 'usage:2', 'row:idle:-:2'];
      expect(trace, 'ordinary Stop publishes final usage under the previous status').toEqual(expected);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(trace, 'no repeated tail after Stop').toEqual(expected);
      return;
    }
    const answer = ctx.requestApproval({
      kind: 'command', title: 'Synthetic approval',
      options: [{ id: 'allow', label: 'Allow', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }]
    });
    if (phase === 'request') {
      await vi.advanceTimersByTimeAsync(1_001);
      expect([...trace], 'usage row keeps prior metadata until approval request').toEqual([
        'row:running:Prior detail:2', 'usage:2', 'request card', 'request', 'row:awaiting:Synthetic approval:2'
      ]);
      return;
    }
    trace.length = 0;
    usage(3);
    expect(trace, 'approval usage tail is queued').toEqual([]);
    if (phase === 'response') {
      await manager.respondApproval(session.id, requestId, { optionId: 'allow' });
    } else if (phase === 'Interrupt') {
      await manager.interrupt(session.id);
    } else {
      await manager.stop(session.id);
    }
    const optionId = phase === 'response' ? 'allow' : 'deny';
    expect(await answer).toMatchObject({ optionId });
    await vi.advanceTimersByTimeAsync(1_001);
    expect(trace.slice(0, 3), 'usage tail precedes the decision card').toEqual([
      'row:awaiting:Synthetic approval:3', 'usage:3', 'decision card'
    ]);
    expect(trace.filter((entry) => !entry.startsWith('row:'))).toEqual(['usage:3', 'decision card', `resolved:${optionId}`]);
    if (phase === 'Interrupt') {
      expect(trace, 'interrupt publishes queued usage and denial before the idle row').toEqual([
        'row:awaiting:Synthetic approval:3', 'usage:3', 'decision card', 'resolved:deny', 'row:idle:-:3'
      ]);
      expect(manager.get(session.id)?.status).toBe('idle');
    }
    if (phase === 'Stop') {
      const retired = ctx;
      await manager.send(session.id, { text: 'replacement turn' });
      trace.length = 0;
      retired.emit({ type: 'usage', totals: { ...session.usage, outputTokens: 999 } });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(trace, 'superseded adapter cannot publish stale usage').toEqual([]);
    }
  } finally {
    vi.useRealTimers();
    await manager.stopAll();
    await manager.flushPendingPersists();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
