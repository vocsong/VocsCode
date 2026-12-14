import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionManager } from '../src/main/session-manager';
import { SessionStore } from '../src/main/store';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import type { SessionManagerDeps } from '../src/main/session-types';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { RoutineScheduler } from '../src/main/routines/scheduler';
import { RoutineStore } from '../src/main/routines/store';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

let root: string;
let store: SessionStore;
let manager: SessionManager;
let ctx: HarnessContext;
let adapter: HarnessAdapter;
const pushSessions = vi.fn();
const send = vi.fn<HarnessAdapter['send']>(async () => {
  ctx.emit({ type: 'status', status: 'running' });
});
const start = vi.fn<HarnessAdapter['start']>(async () => undefined);
const hooks = { pauseForRetirement: vi.fn(async (_id: string) => undefined), onSessionIdle: vi.fn(async (_id: string) => undefined), removeForSession: vi.fn(async (_id: string) => undefined) };
const routine = { id: 'r_0123456789abcdef', name: 'Review', prompt: 'Summarise progress.' };

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-routines-session-'));
  store = new SessionStore(root);
  await store.load();
  manager = new SessionManager({
    store, settings: { get: defaultSettings, update: async () => defaultSettings() } as unknown as SettingsStore,
    runtime: undefined as unknown as SessionManagerDeps['runtime'],
    analytics: { touchSession: vi.fn(), recordUserInputs: vi.fn(), recordUserMessage: vi.fn(), recordTurn: vi.fn(), flush: vi.fn(async () => undefined) } as unknown as SessionManagerDeps['analytics'],
    getSecret: async () => undefined, pushEvent: vi.fn(), pushSessions, notify: vi.fn(), log: vi.fn(), routines: hooks
  });
  vi.mocked(createAdapter).mockImplementation((id, context) => {
    ctx = context;
    return adapter = { id, busy: false, start, send, interrupt: async () => undefined, dispose: async () => undefined, setModel: async () => undefined, setEffort: async () => undefined, setPermissionMode: async () => undefined };
  });
});

afterEach(async () => {
  await manager.stopAll();
  await manager.flushPendingPersists();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const create = (harness: HarnessAdapter['id'] = 'freehand') => manager.create({ title: 'Routine session', config: { harness, projectRoot: root, permissionMode: 'full-auto', model: { provider: 'local', model: 'test' } } });

async function fireOnce(id: string) {
  let now = 0;
  let wake: (() => Promise<void>) | undefined;
  const scheduler = new RoutineScheduler(new RoutineStore(root, vi.fn()), {
    state: (sessionId) => manager.routineState(sessionId),
    deliver: (sessionId, row, mode, delivery) => manager.deliverRoutine(sessionId, row, mode, delivery)
  }, vi.fn(), {
    now: () => now,
    arm: (_delay, fire) => { wake = fire; return () => { wake = undefined; }; }
  });
  try {
    await scheduler.add(id, { name: routine.name, prompt: routine.prompt, kind: 'every', spec: '1m' });
    now = 60_000;
    if (!wake) throw new Error('Routine timer was not armed');
    await wake();
    const [row] = await scheduler.list(id);
    return row;
  } finally {
    await scheduler.stop();
  }
}

it('cold-starts a stopped routine session and persists provenance without a user receipt', async () => {
  const { id } = await create();
  // On the baseline, drive the existing send boundary to show why an ordinary user send is insufficient.
  await (manager.deliverRoutine?.(id, routine, 'now') ?? manager.send(id, { text: routine.prompt, mode: 'now' }));
  expect(start).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: routine.prompt, mode: 'now' }));
  ctx.emit({ type: 'item.upsert', item: { id: 'reply', kind: 'assistant', text: 'Progress', ts: Date.now(), streaming: true } });
  ctx.emit({ type: 'item.delta', id: 'reply', textDelta: ' saved' });
  ctx.emit({ type: 'item.upsert', item: { id: 'turn', kind: 'turn', ts: Date.now(), status: 'completed' } });
  ctx.emit({ type: 'status', status: 'idle' });
  await manager.stop(id);
  await manager.flushPendingPersists();
  const reloaded = new SessionStore(root);
  await reloaded.load();
  const items = await reloaded.readTranscript(id);
  const users = items.filter((row) => row.kind === 'user');
  expect(users).toMatchObject([{ text: routine.prompt, routine: { id: routine.id, name: routine.name } }]);
  expect(users[0]?.userInput).toBeUndefined();
  expect(hooks.onSessionIdle).toHaveBeenCalledWith(id);
  expect(reloaded.get(id)?.lastUserMessageAt).toBeUndefined();
});

it('skips busy Codex exec without emitting a routine user item', async () => {
  const { id } = await create('codex-exec');
  await manager.send(id, { text: 'Initial turn' });
  expect(await fireOnce(id)).toMatchObject({ runs: 0, lastOutcome: { result: 'skipped-blocked' } });
  expect((await manager.transcript(id)).filter((item) => item.kind === 'user' || item.kind === 'info')).toMatchObject([{ kind: 'user', text: 'Initial turn' }]);
  expect(manager.routineState(id)).toBe('blocked');
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the labelled user item and emits a notice when the adapter rejects a routine fire', async () => {
  const { id } = await create();
  const items: unknown[] = [];
  const unsubscribe = manager.subscribe(({ event }) => {
    if (event.type === 'item.upsert') items.push(event.item);
  });
  send.mockRejectedValueOnce(new Error('adapter refused'));
  try {
    const row = await fireOnce(id);
    expect(row).toMatchObject({ runs: 0, nextRunAt: 120_000, lastOutcome: { at: 60_000, result: 'skipped-blocked', detail: 'Delivery failed.' } });
    const expected = [
      { kind: 'user', text: routine.prompt, routine: { id: row?.id, name: routine.name } },
      { kind: 'info', level: 'warn', text: 'Routine "Review" could not be delivered: adapter refused' }
    ];
    expect(items).toMatchObject(expected);
    expect(await manager.transcript(id)).toMatchObject(expected);
  } finally { unsubscribe(); }
});

it('sequences the routine user item before a turn emitted inside adapter send', async () => {
  const { id } = await create();
  const seqs: number[] = [];
  const unsubscribe = manager.subscribe(({ event, seq }) => {
    if (event.type !== 'item.upsert' || seq === undefined) return;
    if (event.item.kind === 'user' && event.item.routine) seqs[0] = seq;
    if (event.item.id === 'fast-turn') seqs[1] = seq;
  });
  send.mockImplementationOnce(async () => {
    ctx.emit({ type: 'item.upsert', item: { id: 'fast-turn', kind: 'turn', ts: Date.now(), status: 'completed' } });
  });
  try {
    await manager.deliverRoutine(id, routine, 'now');
    expect(seqs).toEqual([expect.any(Number), expect.any(Number)]);
    expect(seqs[0]).toBeLessThan(seqs[1]!);
    await manager.stop(id);
    await manager.flushPendingPersists();
    const reloaded = new SessionStore(root);
    await reloaded.load();
    expect(await reloaded.readTranscript(id)).toMatchObject([
      { kind: 'user', routine: { id: routine.id, name: routine.name } },
      { kind: 'turn', id: 'fast-turn' }
    ]);
  } finally { unsubscribe(); }
});

it('rechecks quit admission after a cold adapter start', async () => {
  const { id } = await create();
  const starting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  start.mockImplementationOnce(() => { entered.resolve(); return starting.promise; });
  const shutdown = new AbortController();
  const handOff = vi.fn();
  const fire = manager.deliverRoutine(id, routine, 'now', { signal: shutdown.signal, handOff });
  await entered.promise;
  shutdown.abort();
  starting.resolve();
  await expect(fire).rejects.toMatchObject({ name: 'AbortError' });
  expect(handOff).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(await manager.transcript(id)).toEqual([]);
});

it('reports idle only after the adapter queue drains, and clears pending on fatal teardown', async () => {
  const { id } = await create();
  expect(manager.routineState(id)).toBe('stopped');
  await manager.send(id, { text: 'Initial turn' });
  expect(manager.routineState(id)).toBe('busy');
  await manager.deliverRoutine(id, routine, 'queue');
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'queue', text: routine.prompt }));
  expect(adapter.busy).toBe(false);
  ctx.updateMeta({ queued: 1 });
  const finish = (turnId: string) => {
    ctx.emit({ type: 'item.upsert', item: { id: turnId, kind: 'turn', ts: Date.now(), status: 'completed' } });
    ctx.emit({ type: 'status', status: 'idle' });
  };
  finish('first');
  expect(hooks.onSessionIdle).not.toHaveBeenCalled();
  ctx.updateMeta({ queued: 0 });
  ctx.emit({ type: 'status', status: 'running' });
  finish('second');
  expect(hooks.onSessionIdle).toHaveBeenCalledExactlyOnceWith(id);
  ctx.emit({ type: 'error', fatal: true, message: 'Runtime disconnected' });
  expect(hooks.onSessionIdle).toHaveBeenCalledTimes(2);
});

it('does not clear Claude routine pending on the preceding turn’s idle', async () => {
  const { id } = await manager.create({ title: 'Claude routine', config: { harness: 'claude', projectRoot: root, permissionMode: 'full-auto' } });
  await manager.send(id, { text: 'Initial turn' });
  await manager.deliverRoutine(id, routine, 'queue');
  ctx.emit({ type: 'item.upsert', item: { id: 'first', kind: 'turn', ts: Date.now(), status: 'completed' } });
  ctx.emit({ type: 'status', status: 'idle' });
  expect(hooks.onSessionIdle).not.toHaveBeenCalled();
  ctx.emit({ type: 'status', status: 'running' });
  ctx.emit({ type: 'item.upsert', item: { id: 'followup', kind: 'turn', ts: Date.now(), status: 'completed' } });
  ctx.emit({ type: 'status', status: 'idle' });
  expect(hooks.onSessionIdle).toHaveBeenCalledExactlyOnceWith(id);
});

it('emits exactly one labelled user item per fire in an already-running idle session', async () => {
  const { id } = await create();
  await manager.send(id, { text: 'Initial turn' });
  ctx.emit({ type: 'item.upsert', item: { id: 'first', kind: 'turn', ts: Date.now(), status: 'completed' } });
  ctx.emit({ type: 'status', status: 'idle' });
  expect(manager.routineState(id)).toBe('idle');
  const labelled: unknown[] = [];
  const unsubscribe = manager.subscribe(({ event }) => {
    if (event.type === 'item.upsert' && event.item.kind === 'user' && event.item.routine) labelled.push(event.item);
  });
  try {
    const row = await fireOnce(id);
    expect(row).toMatchObject({ runs: 1, lastRunAt: 60_000, lastOutcome: { result: 'sent' } });
    expect(labelled).toMatchObject([{ text: routine.prompt, routine: { id: row?.id, name: routine.name } }]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  } finally { unsubscribe(); }
});

it.each(['app Goal', 'pending approval'] as const)('skips and re-arms when there is an %s', async (gate) => {
  const { id } = await manager.create({ title: 'Gated session', config: { harness: 'freehand', projectRoot: root, permissionMode: 'ask' } });
  await manager.send(id, { text: 'Initial turn' });
  if (gate === 'app Goal') {
    await manager.patch(id, { goal: { objective: 'Finish the work', status: 'active', createdAt: 1, updatedAt: 1, iterations: 0, maxIterations: 5, autoContinue: true } });
  } else {
    void ctx.requestApproval({ kind: 'tool', title: 'Scripted operation', options: [{ id: 'deny', label: 'Deny', kind: 'deny' }] });
    expect(manager.get(id)?.status).toBe('awaiting');
    // Even an adapter's early idle cannot make a pending approval safe for a routine.
    ctx.emit({ type: 'status', status: 'idle' });
  }
  expect(await fireOnce(id)).toMatchObject({ runs: 0, nextRunAt: 120_000, lastOutcome: { result: 'skipped-blocked' } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('blocks routine dispatch at approval and Goal boundaries', async () => {
  const { id } = await create();
  await manager.send(id, { text: 'Initial turn' });
  ctx.emit({ type: 'status', status: 'awaiting' });
  expect(manager.routineState(id)).toBe('blocked');
  await expect(manager.deliverRoutine(id, routine, 'queue')).rejects.toThrow('no longer accepts');
  ctx.emit({ type: 'status', status: 'idle' });
  await manager.patch(id, { nativeGoal: 'goal' });
  expect(manager.routineState(id)).toBe('blocked');
  await expect(manager.deliverRoutine(id, routine, 'now')).rejects.toThrow('no longer accepts');
  expect(send).toHaveBeenCalledTimes(1);
});

it('publishes lifecycle changes despite failed routine cleanup', async () => {
  const [deleted, first, second, archived, housekept] = await Promise.all(Array.from({ length: 5 }, () => create()));
  if (!deleted || !first || !second || !archived || !housekept) throw new Error('Missing sessions');
  hooks.removeForSession.mockRejectedValue(new Error('disk full'));
  const expectPush = () => { expect(pushSessions).toHaveBeenCalled(); pushSessions.mockClear(); };
  pushSessions.mockClear();
  try {
    await expect(manager.delete(deleted.id)).resolves.toBeUndefined();
    expect(manager.get(deleted.id)).toBeUndefined();
    expectPush();
    await expect(manager.deleteMany([first.id, second.id])).resolves.toBe(2);
    for (const { id } of [first, second]) expect(manager.get(id)).toBeUndefined();
    expectPush();
    await expect(manager.setArchived(archived.id, true)).resolves.toMatchObject({ archived: true });
    expectPush();
    await expect(manager.setArchived(archived.id, false)).resolves.toMatchObject({ archived: false });
    expectPush();
    await expect(manager.archiveForHousekeep(housekept.id, async () => false)).resolves.toBe(false);
    expect(manager.get(housekept.id)?.archived).toBe(true);
    expectPush();
    expect(hooks.removeForSession.mock.calls.flat()).toEqual([deleted.id, first.id, second.id, archived.id, archived.id, housekept.id]);
  } finally {
    hooks.removeForSession.mockImplementation(async () => undefined);
  }
});

it('removes routines on delete, batch delete and both archive paths, and never starts archived sessions', async () => {
  const deleted = await create();
  const batched = await create();
  const archived = await create();
  const housekept = await create();
  await manager.delete(deleted.id);
  expect(await manager.deleteMany([batched.id])).toBe(1);
  await manager.setArchived(archived.id, true);
  await manager.archiveForHousekeep(housekept.id, async () => false);
  for (const { id } of [archived, housekept]) {
    expect(manager.routineState(id)).toBe('missing');
    await expect(manager.deliverRoutine(id, routine, 'now')).rejects.toThrow('not found or archived');
    expect(await manager.transcript(id)).toEqual([]);
  }
  expect(hooks.removeForSession.mock.calls).toEqual([[deleted.id], [batched.id], [archived.id], [housekept.id]]);
  expect(start).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
