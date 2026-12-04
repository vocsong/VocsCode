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

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

let root: string;
let store: SessionStore;
let manager: SessionManager;
let ctx: HarnessContext;
let adapter: HarnessAdapter;
const send = vi.fn<HarnessAdapter['send']>(async () => {
  ctx.emit({ type: 'status', status: 'running' });
});
const start = vi.fn<HarnessAdapter['start']>(async () => undefined);
const hooks = { onSessionIdle: vi.fn(async (_id: string) => undefined), removeForSession: vi.fn(async (_id: string) => undefined) };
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
    getSecret: async () => undefined, pushEvent: vi.fn(), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(), routines: hooks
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

const create = () => manager.create({ title: 'Routine session', config: { harness: 'native', projectRoot: root, permissionMode: 'full-auto', model: { provider: 'local', model: 'test' } } });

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
  const item = items.find((row) => row.kind === 'user');
  expect(item).toMatchObject({ text: routine.prompt, routine: { id: routine.id, name: routine.name } });
  expect(item?.userInput).toBeUndefined();
  expect(hooks.onSessionIdle).toHaveBeenCalledWith(id);
  expect(reloaded.get(id)?.lastUserMessageAt).toBeUndefined();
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
