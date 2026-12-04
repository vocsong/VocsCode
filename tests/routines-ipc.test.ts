import { expect, it, vi } from 'vitest';
import { registerRoutineHandlers, type RoutineIpc } from '../src/main/handlers/routines';
import { ROUTINES_CHANGED, ROUTINES_CHANNEL, type RoutineSummary } from '../src/shared/routines';

it('binds owner-only routine operations, rejects invalid arguments and pushes committed summaries', async () => {
  const summary: RoutineSummary = { id: 'r_0123456789abcdef', sessionId: 's1', name: 'Review', kind: 'in', spec: '1m', createdAt: 0, nextRunAt: 60_000, runs: 0, paused: false, pending: false };
  const stop = vi.fn();
  const push = vi.fn();
  let listener: ((rows: RoutineSummary[]) => void) | undefined;
  const service = {
    list: vi.fn(async (_sessionId: string) => [summary]), listAll: vi.fn(async () => [summary]),
    pause: vi.fn(async (_sessionId: string, _id: string) => summary), resume: vi.fn(async (_sessionId: string, _id: string) => summary),
    remove: vi.fn(async (_sessionId: string, _id: string) => undefined),
    subscribe: vi.fn((callback: (rows: RoutineSummary[]) => void) => { listener = callback; return stop; })
  };
  const owner = {};
  let invoke: Parameters<RoutineIpc['handle']>[1] | undefined;
  const ipc = { handle: vi.fn((_channel: string, handler: NonNullable<typeof invoke>) => { invoke = handler; }), removeHandler: vi.fn() };
  const cleanup = registerRoutineHandlers(ipc, service, (event) => event === owner, push);
  expect(ipc.handle).toHaveBeenCalledWith(ROUTINES_CHANNEL, expect.any(Function));
  if (!invoke) throw new Error('Handler not registered');
  const call = invoke;
  await expect(call({}, { action: 'list', sessionId: 's1' })).rejects.toThrow('owner');
  for (const request of [null, { action: 'list', sessionId: '../s1' }, { action: 'pause', sessionId: 's1', id: 'bad' }, { action: 'remove', sessionId: 's1', id: summary.id, extra: true }, { action: 'add', sessionId: 's1' }]) {
    await expect(call(owner, request)).rejects.toThrow('Invalid routine request');
  }
  for (const op of [service.list, service.pause, service.resume, service.remove, service.listAll]) expect(op).not.toHaveBeenCalled();
  expect(await call(owner, { action: 'list', sessionId: 's1' })).toEqual([summary]);
  expect(await call(owner, { action: 'listAll' })).toEqual([summary]);
  for (const action of ['pause', 'resume', 'remove'] as const) {
    await call(owner, { action, sessionId: 's1', id: summary.id });
    expect(service[action]).toHaveBeenCalledExactlyOnceWith('s1', summary.id);
  }
  listener?.([summary]);
  expect(push).toHaveBeenCalledExactlyOnceWith(ROUTINES_CHANGED, [summary]);
  cleanup();
  expect(ipc.removeHandler).toHaveBeenCalledExactlyOnceWith(ROUTINES_CHANNEL);
  expect(stop).toHaveBeenCalledTimes(1);
});
