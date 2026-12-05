import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { TranscriptItem } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
const id = 's';
let root: string;
let file: string;
let store: SessionStore;
let manager: SessionManager;
let ctx: HarnessContext;
let prompts: string[];

function managerFor(store: SessionStore) {
  return new SessionManager({
    store, settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: {} as ConstructorParameters<typeof SessionManager>[0]['runtime'],
    analytics: { recordUserMessage: vi.fn(), recordUserInputs: vi.fn(), touchSession: vi.fn(), recordTurn: vi.fn(), recordToolCall: vi.fn(), flush: vi.fn(async () => undefined) } as unknown as AnalyticsStore,
    getSecret: async () => undefined, pushEvent: vi.fn(), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-manager-order-'));
  store = new SessionStore(root);
  file = path.join(store.sessionDir(id), 'transcript.jsonl');
  await store.load();
  await store.upsert({ id, title: 'Order', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
    config: { harness: 'native', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage() });
  prompts = [];
  manager = managerFor(store);
  vi.mocked(createAdapter).mockImplementation((_harness, context) => {
    ctx = context;
    return {
      id: 'native', busy: false, start: async () => undefined,
      send: async ({ text }) => { prompts.push(text); }, rewindToUserMessage: async () => true,
      interrupt: async () => undefined, setModel: async () => undefined, setEffort: async () => undefined,
      setPermissionMode: async () => undefined, dispose: async () => undefined,
    };
  });
  await manager.send(id, { text: 'go' });
  await manager.flushPendingPersists();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await manager.stopAll();
  await manager.flushPendingPersists();
  await store.readTranscript(id);
  await fs.rm(root, { recursive: true, force: true });
});

function assistant(id: string, text: string, streaming = true) {
  ctx.emit({ type: 'item.upsert', item: { id, kind: 'assistant', ts: 1, text, streaming } });
}
function note(id: string) {
  ctx.emit({ type: 'item.upsert', item: { id, kind: 'info', ts: 2, text: id, level: 'info' } });
}
async function reopen() {
  const next = new SessionStore(root);
  await next.load();
  return managerFor(next);
}
const labels = (items: TranscriptItem[]) => items.map(row => row.kind === 'user' ? row.text : row.id);

it('writes only one early seed per interleaved stream and coalesces a seed with its first checkpoint', async () => {
  const large = 'x'.repeat(128_000);
  assistant('A', '');
  assistant('B', large);
  for (let n = 0; n < 10; n++) {
    ctx.emit({ type: 'item.delta', id: 'B', textDelta: 'y' });
    note(`N${n}`);
    ctx.emit({ type: 'item.upsert', item: { id: `tool${n}`, kind: 'tool', ts: 2, name: 'read', status: 'running' } });
  }
  const early = await store.readTranscript(id);
  expect(labels(early).slice(0, 5)).toEqual(['go', 'A', 'B', 'N0', 'tool0']);
  await vi.advanceTimersByTimeAsync(2_000);
  const checkpointed = await store.readTranscript(id);
  assistant('C', large);
  ctx.emit({ type: 'item.delta', id: 'C', textDelta: 'checkpoint' });
  expect(await store.readTranscript(id)).toEqual(checkpointed);
  await vi.advanceTimersByTimeAsync(2_000);
  await store.readTranscript(id);
  const rows = (await fs.readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as TranscriptItem);
  expect(rows.filter(row => row.kind === 'assistant').map(row => [row.id, row.text, row.streaming])).toEqual([
    ['A', '', true], ['B', large, true], ['B', large + 'y'.repeat(10), true], ['C', large + 'checkpoint', true],
  ]);
});

it.each([true, false])('preserves Goal completion and prompt count (one token: %s)', async complete => {
  const session = store.get(id);
  if (!session) throw new Error('missing session');
  session.goal = { objective: 'Verify the change', status: 'active', createdAt: 1, updatedAt: 1, iterations: 0, maxIterations: 5, autoContinue: true };
  const published = new Set<string>();
  const unsubscribe = manager.subscribe(({ event }) => {
    if (event.type !== 'item.upsert') return;
    published.add(event.item.id);
    if (event.item.id === 'B' && event.item.kind === 'assistant' && event.item.streaming) note('observer');
    if (event.item.kind === 'info' && event.item.text.startsWith('Goal marked complete')) {
      // The outer turn exists in liveItems but still has no publication sequence.
      ctx.emit({ type: 'status', status: 'idle' });
      note('goal-observer');
    }
  });
  try {
    assistant('A', complete ? 'Audit:' : 'GOAL_', false);
    assistant('B', '');
    assistant('B', complete ? 'GOAL_COMPLETE' : 'COMPLETE', false);
    ctx.emit({ type: 'item.upsert', item: { id: 'turn', kind: 'turn', ts: 2, status: 'completed' } });
    ctx.emit({ type: 'status', status: 'idle' });
    const disk = await store.readTranscript(id);
    expect(disk.slice(1).map(row => row.id)).toEqual([...published]);
    expect(disk.filter(row => row.kind === 'assistant').map(row => row.text)).toEqual(complete ? ['Audit:', 'GOAL_COMPLETE'] : ['GOAL_', 'COMPLETE']);
    expect(disk.some(row => row.kind === 'info' && row.text === 'Goal marked complete after 0 continuations.')).toBe(complete);
    expect(session.goal.status).toBe(complete ? 'complete' : 'active');
    expect(session.goal.iterations).toBe(complete ? 0 : 1);
    await vi.advanceTimersByTimeAsync(1_500);
    await manager.flushPendingPersists();
    expect(prompts).toHaveLength(complete ? 1 : 2);
    if (!complete) expect(prompts[1]).toContain('Goal check-in 1/5.');
  } finally {
    unsubscribe();
  }
});

it('retains failed positions across Stop and replacement without writing from snapshot reads', async () => {
  await store.readTranscript(id);
  const original = ctx;
  const append = fs.appendFile.bind(fs);
  const fail = vi.spyOn(fs, 'appendFile').mockImplementation(async (target, data, options) => {
    if (target === file && String(data).includes('"id":"A"')) throw new Error('disk full');
    await append(target, data, options);
  });
  assistant('A', 'before replacement');
  note('N');
  const snapshot = await manager.transcriptSnapshot(id);
  expect(labels(snapshot.items)).toEqual(['go', 'A', 'N']);
  const attempts = fail.mock.calls.length;
  expect(await manager.transcriptSnapshot(id)).toEqual(snapshot);
  expect(fail).toHaveBeenCalledTimes(attempts);
  await manager.stop(id);
  expect(labels(await store.readTranscript(id))).toEqual(['go']);
  fail.mockRestore();
  await manager.send(id, { text: 'replacement' });
  original.emit({ type: 'item.upsert', item: { id: 'stale', kind: 'info', ts: 2, text: 'stale', level: 'info' } });
  await manager.flushPendingPersists();
  await store.readTranscript(id);
  const replay = await (await reopen()).transcript(id);
  expect(labels(replay)).toEqual(['go', 'A', 'N', 'replacement']);
  expect(replay[1]).toMatchObject({ text: 'before replacement', streaming: false });
});

it.each(['clear', 'edit'])('does not resurrect a discarded seed after %s', async operation => {
  const prompt = (await store.readTranscript(id)).find(row => row.kind === 'user');
  if (!prompt) throw new Error('missing prompt');
  assistant('A', 'discarded');
  ctx.emit({ type: 'status', status: 'idle' });
  if (operation === 'clear') await manager.clearTranscript(id);
  else await manager.editAndResend(id, prompt.id, { text: 'edited' });
  note('N');
  await manager.flushPendingPersists();
  await store.readTranscript(id);
  expect(labels(await (await reopen()).transcript(id))).toEqual(operation === 'clear' ? ['N'] : ['edited', 'N']);
});

it('registers the whole stopped flush before an immediate read and carries the settled order into a fork', async () => {
  assistant('A', 'partial');
  note('N');
  assistant('B', 'also partial');
  ctx.emit({ type: 'status', status: 'stopped' });
  const disk = await store.readTranscript(id);
  expect(labels(disk)).toEqual(['go', 'A', 'N', 'B']);
  expect(disk.filter(row => row.kind === 'assistant').map(row => row.streaming)).toEqual([false, false]);
  const fork = await manager.fork(id);
  if (!fork) throw new Error('fork failed');
  expect(await (await reopen()).transcript(fork.id)).toEqual(disk);
});
