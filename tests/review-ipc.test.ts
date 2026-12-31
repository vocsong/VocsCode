/** The review channels as they are registered: nothing invalid reaches the service. */
import { expect, it, vi } from 'vitest';
import type { BotService } from '../src/main/bots/service';
import { registerBotHandlers } from '../src/main/handlers/bots';

type Context = Parameters<typeof registerBotHandlers>[0];

it('gives what holds a job for its id alone, and takes nothing else from the window', async () => {
  const bots = { start: vi.fn(async () => undefined), verification: vi.fn(async () => ({ held: 'x' })) };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const ask = handlers.get('bots:verification')!;
  for (const request of [undefined, {}, { id: '../job' }, { id: 'job_1', cwd: 'C:/x' }, { id: 'job_1', files: { plan: 'C:/x' } }, { id: 'job_1', decisions: [] }]) await expect(ask(request)).rejects.toThrow();
  expect(bots.verification).not.toHaveBeenCalled();
  expect(await ask({ id: 'job_1' })).toEqual({ held: 'x' });
  expect(bots.verification).toHaveBeenCalledExactlyOnceWith('job_1');
});

it('lets only a well-formed review request through', async () => {
  const bots = { start: vi.fn(async () => undefined), reviewQuote: vi.fn(async () => ({ held: 'x' })), reviewAction: vi.fn(async () => 'Review started') };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const call = (channel: string, request: unknown) => handlers.get(channel)!(request);
  const good = { id: 'job_1', action: 'start', head: 'a'.repeat(40), agreement: 'b'.repeat(64), repair: true, criteria: ['It is called sum'], more: true };
  for (const request of [undefined, {}, { id: '../job' }, { id: 'job_1', head: 'x' }]) await expect(call('bots:reviewQuote', request)).rejects.toThrow();
  for (const request of [undefined, { ...good, id: '../job' }, { ...good, head: 'HEAD' }, { ...good, head: '--output=x' }, { ...good, agreement: '' }, { ...good, repair: 'yes' }, { ...good, sessionId: 's' }, { ...good, criteria: 'one' }, { ...good, criteria: [''] }, { ...good, criteria: ['x'.repeat(1001)] }, { ...good, criteria: Array.from({ length: 31 }, () => 'x') }, { ...good, more: 1 }, { id: 'job_1', action: 'start' }, { id: 'job_1', action: 'stop', head: good.head }, { id: 'job_1', action: 'merge' }]) {
    await expect(call('bots:review', request)).rejects.toThrow();
  }
  expect(bots.reviewQuote).not.toHaveBeenCalled();
  expect(bots.reviewAction).not.toHaveBeenCalled();
  await call('bots:reviewQuote', { id: 'job_1' });
  expect(await call('bots:review', good)).toEqual({ message: 'Review started' });
  const { id: _id, ...action } = good;
  expect(bots.reviewAction).toHaveBeenCalledExactlyOnceWith('job_1', action);
});
