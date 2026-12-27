import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoutineScheduler, type RoutineClock, type RoutineSessionState } from '../src/main/routines/scheduler';
import { RoutineStore } from '../src/main/routines/store';

let root: string;
let store: RoutineStore;
let scheduler: RoutineScheduler;
let now: number;
let timer: { at: number; wake: () => Promise<void> } | undefined;
const states = new Map<string, RoutineSessionState>();
const state = (id: string) => states.get(id) ?? 'idle';
// Optional at the test seam so these regressions can replay on the old three-argument host.
const deliver = vi.fn(async (_id: string, _routine: unknown, _mode: string, delivery?: { handOff: () => void; signal: AbortSignal }) => { delivery?.handOff(); });
const log = vi.fn();
const clock: RoutineClock = {
  now: () => now,
  arm: (delay, wake) => {
    expect(timer).toBeUndefined();
    const slot = timer = { at: now + delay, wake };
    return () => { if (timer === slot) timer = undefined; };
  }
};
const make = () => new RoutineScheduler(new RoutineStore(root, log), { state, deliver }, log, clock);
const input = { name: 'Review', prompt: 'Review progress.', kind: 'every', spec: '1m' };
async function advance(time: number) {
  now = time;
  if (timer && timer.at <= now) {
    const { wake } = timer;
    timer = undefined;
    await wake();
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-routines-scheduler-'));
  store = new RoutineStore(root, log);
  now = 0;
  states.clear();
  deliver.mockReset();
  log.mockClear();
  scheduler = make();
  await scheduler.start();
});
afterEach(async () => {
  await scheduler.stop();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('fires idle and stopped sessions now, skips blocked and unsupported sessions, and removes missing sessions', async () => {
  for (const status of ['idle', 'stopped', 'blocked', 'unsupported', 'missing'] as const) {
    await scheduler.add(status, input);
    states.set(status, status);
  }
  await advance(192_000);
  expect(deliver.mock.calls.map(([id, , mode]) => [id, mode])).toEqual([['idle', 'now'], ['stopped', 'now']]);
  const rows = await scheduler.listAll();
  expect(rows.map((r) => [r.sessionId, r.nextRunAt, r.runs, r.lastOutcome?.result])).toEqual([
    ['idle', 240_000, 1, 'sent'], ['stopped', 240_000, 1, 'sent'],
    ['blocked', 240_000, 0, 'skipped-blocked'], ['unsupported', 240_000, 0, 'skipped-unsupported']
  ]);
  expect(rows.find((r) => r.sessionId === 'idle')?.lastRunAt).toBe(192_000);
});

it('persists a retirement pause and drops pending fires without pausing unrelated sessions', async () => {
  states.set('legacy', 'busy');
  await scheduler.add('legacy', input);
  await advance(60_000);
  expect(await scheduler.list('legacy')).toMatchObject([{ pending: true, runs: 1 }]);
  await scheduler.add('other', input);
  await scheduler.pauseForRetirement('legacy');
  await scheduler.stop();
  states.set('legacy', 'idle');
  states.set('other', 'idle');
  scheduler = make();
  await scheduler.start();
  await advance(120_000);
  expect(await scheduler.list('legacy')).toMatchObject([{ paused: true, pending: false, runs: 1 }]);
  expect(deliver.mock.calls.map(([id]) => id)).toEqual(['legacy', 'other']);
});

it('queues at most one fire per routine until idle is reported', async () => {
  states.set('s', 'busy');
  await scheduler.add('s', input);
  await advance(60_000);
  await advance(120_000);
  expect(deliver).toHaveBeenCalledExactlyOnceWith('s', expect.objectContaining({ prompt: input.prompt }), 'queue', expect.anything());
  expect(await scheduler.list('s')).toMatchObject([{ pending: true, runs: 1, lastOutcome: { result: 'skipped-pending' } }]);
  await scheduler.onSessionIdle('s');
  expect(await scheduler.list('s')).toMatchObject([{ pending: false }]);
  await advance(180_000);
  expect(deliver).toHaveBeenCalledTimes(2);
});

it('ignores startup idle before the queued fire reaches the adapter', async () => {
  const starting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  states.set('s', 'busy');
  await scheduler.add('s', input);
  deliver.mockImplementationOnce(async (_id, _routine, _mode, delivery) => {
    entered.resolve();
    await starting.promise;
    delivery?.handOff();
  });
  const firing = advance(60_000);
  await entered.promise;
  try { await scheduler.onSessionIdle('s'); }
  finally { starting.resolve(); await firing; }
  await advance(120_000);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await scheduler.list('s')).toMatchObject([{ pending: true, lastOutcome: { result: 'skipped-pending' } }]);
});

it('aborts a fire waiting for startup as soon as stop begins', async () => {
  const starting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const accepted = vi.fn();
  await scheduler.add('s', input);
  deliver.mockImplementationOnce(async (_id, _routine, _mode, delivery) => {
    entered.resolve();
    await starting.promise;
    delivery?.signal.throwIfAborted();
    accepted();
  });
  const firing = advance(60_000);
  await entered.promise;
  const stopping = scheduler.stop();
  starting.resolve();
  await Promise.all([firing, stopping]);
  expect(accepted).not.toHaveBeenCalled();
  expect(timer).toBeUndefined();
  expect(await scheduler.list('s')).toMatchObject([{ runs: 0 }]);
});

it('does not restore adapter pending input or catch up on app startup', async () => {
  states.set('s', 'busy');
  await scheduler.add('s', input);
  await advance(60_000);
  const one = await scheduler.add('s', { ...input, kind: 'in', spec: '20s' });
  await scheduler.stop();
  now = 121_000;
  scheduler = make();
  await scheduler.start();
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await scheduler.list('s')).toMatchObject([{ nextRunAt: 181_000, pending: false, runs: 1 }]);
  expect(log).toHaveBeenCalledExactlyOnceWith('info', expect.stringContaining(`${one.id} dropped-expired`));
  await scheduler.stop();
  scheduler = make();
  await scheduler.start();
  expect(log).toHaveBeenCalledTimes(1);
});

it('re-arms overdue routines despite persistent startup ENOSPC', async () => {
  const row = await scheduler.add('s', input);
  const one = await scheduler.add('s', { ...input, kind: 'in', spec: '20s' });
  await scheduler.stop();
  now = 61_000;
  scheduler = make();
  const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await expect(scheduler.start()).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('disk full'));
  expect(log).toHaveBeenCalledWith('info', expect.stringContaining(`${one.id} dropped-expired`));
  expect(await scheduler.list('s')).toMatchObject([{ id: row.id, nextRunAt: 121_000, runs: 0 }]);
  expect(timer?.at).toBe(121_000);
  await advance(120_999);
  expect(deliver).not.toHaveBeenCalled();
  await advance(121_000);
  expect(deliver).toHaveBeenCalledExactlyOnceWith('s', expect.objectContaining({ id: row.id }), 'now', expect.anything());
  expect(await store.list()).toMatchObject([{ id: row.id, nextRunAt: 60_000 }, { id: one.id }]);

  rename.mockRestore();
  await expect(scheduler.pause('s', row.id)).resolves.toMatchObject({ paused: true });
  expect(await new RoutineStore(root, log).list()).toMatchObject([{ id: row.id, nextRunAt: 121_000, paused: true }]);
  await advance(122_000);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await new RoutineStore(root, log).list()).toMatchObject([{ id: row.id, nextRunAt: 181_000, paused: true, runs: 1 }]);
});

it('removes delivered one-shots and isolates a failed deliver', async () => {
  const one = { ...input, kind: 'in', spec: '1s' };
  await scheduler.add('failed', one);
  await scheduler.add('ok', one);
  deliver.mockRejectedValueOnce(new Error('adapter refused'));
  await advance(1000);
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(await scheduler.list('ok')).toEqual([]);
  expect(await store.list()).toMatchObject([{ sessionId: 'failed', nextRunAt: 2000, runs: 0, lastOutcome: { result: 'skipped-blocked', detail: 'Delivery failed.' } }]);
  expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('delivery failed'));
});

it('publishes removal and never ticks a deleted interval, including after restart', async () => {
  const row = await scheduler.add('chat', { ...input, spec: '15m' });
  const changed = vi.fn();
  scheduler.subscribe(changed);
  expect(timer?.at).toBe(900_000);
  await scheduler.remove('chat', row.id);
  expect(changed).toHaveBeenCalledWith([]);
  expect(timer).toBeUndefined();
  await advance(900_000);
  await scheduler.stop();
  scheduler = make();
  await scheduler.start();
  await advance(3_600_000);
  expect(timer).toBeUndefined();
  expect(deliver).not.toHaveBeenCalled();
});

it('re-arms a clamped timer without firing early', async () => {
  await scheduler.add('s', { ...input, kind: 'in', spec: '1000h' });
  expect(timer?.at).toBe(2_147_483_647);
  await advance(2_147_483_647);
  expect(deliver).not.toHaveBeenCalled();
  expect(timer?.at).toBe(3_600_000_000);
  await advance(3_600_000_000);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(timer).toBeUndefined();
});

it('retries a failed fire receipt without resending and respects idle before the retry', async () => {
  states.set('s', 'busy');
  await scheduler.add('s', input);
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await advance(60_000);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await scheduler.list('s')).toMatchObject([{ runs: 0 }]);
  await scheduler.onSessionIdle('s');
  await advance(61_000);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await scheduler.list('s')).toMatchObject([{ runs: 1, pending: false, nextRunAt: 120_000 }]);
});

it('enforces the cap under concurrent adds and scopes pause, resume and removal', async () => {
  const changed = vi.fn();
  const unsubscribe = scheduler.subscribe(changed);
  const results = await Promise.allSettled(Array.from({ length: 21 }, () => scheduler.add('s', input)));
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(20);
  const [first] = await scheduler.list('s');
  if (!first) throw new Error('Missing first routine');
  for (const action of ['pause', 'resume', 'remove'] as const) await expect(scheduler[action]('other', first.id)).rejects.toThrow('Routine not found');
  await scheduler.pause('s', first.id);
  now = 2000;
  expect(await scheduler.resume('s', first.id)).toMatchObject({ paused: false, nextRunAt: 62_000 });
  expect(changed).toHaveBeenCalledTimes(22);
  expect(changed.mock.lastCall?.[0]).not.toContainEqual(expect.objectContaining({ prompt: input.prompt }));
  unsubscribe();
  await scheduler.remove('s', first.id);
  await scheduler.removeForSession('s');
  expect(await scheduler.listAll()).toEqual([]);
  expect(timer).toBeUndefined();
});
