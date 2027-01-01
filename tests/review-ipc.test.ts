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

it('looks into a finding only for its id and what the user was shown', async () => {
  const bots = { start: vi.fn(async () => undefined), investigationQuote: vi.fn(async () => ({ held: 'x' })), reviewAction: vi.fn(async () => 'ok') };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const call = (channel: string, request: unknown) => handlers.get(channel)!(request);
  const good = { id: 'job_1', action: 'investigate', finding: 'find_1', agreement: 'b'.repeat(64) };
  for (const request of [{ id: 'job_1' }, { id: 'job_1', finding: '../x' }, { id: 'job_1', finding: 'find_1', question: 'Fix it' }]) await expect(call('bots:investigateQuote', request)).rejects.toThrow();
  for (const request of [{ ...good, agreement: 'yes' }, { ...good, finding: undefined }, { ...good, more: 1 }, { ...good, question: 'Fix it' }]) await expect(call('bots:review', request)).rejects.toThrow();
  expect([bots.investigationQuote.mock.calls, bots.reviewAction.mock.calls]).toEqual([[], []]);
  await call('bots:investigateQuote', { id: 'job_1', finding: 'find_1' });
  await call('bots:review', good);
  expect(bots.investigationQuote).toHaveBeenCalledExactlyOnceWith('job_1', 'find_1');
  expect(bots.reviewAction).toHaveBeenCalledExactlyOnceWith('job_1', { action: 'investigate', finding: 'find_1', agreement: good.agreement });
});

it('lets only a well-formed request for a review of one’s own through', async () => {
  const own = { quote: vi.fn(async () => ({ held: 'x' })), request: vi.fn(async () => 'Review started'), stop: vi.fn(async () => 'Review stopped'), hide: vi.fn(async () => undefined), recheck: vi.fn(async () => undefined) };
  const bots = { start: vi.fn(async () => undefined), own };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const call = (channel: string, request: unknown) => handlers.get(channel)!(request);
  const good = { sessionId: 's_1', what: { kind: 'files', files: ['a.js'] }, on: { kind: 'session' }, agreement: 'b'.repeat(64), task: '', criteria: [] };
  for (const request of [undefined, {}, { sessionId: '../s' }, { sessionId: 's_1', what: { kind: 'commit', sha: '--output=x' } }, { sessionId: 's_1', what: { kind: 'all' } }, { sessionId: 's_1', cwd: 'C:/x' }]) await expect(call('bots:ownReviewQuote', request)).rejects.toThrow();
  for (const request of [undefined, { ...good, on: undefined }, { ...good, agreement: '' }, { ...good, on: { kind: 'bot' } }, { ...good, root: 'C:/x' }, { ...good, what: { kind: 'files', files: 'a' } }, { ...good, criteria: [''] }]) await expect(call('bots:ownReview', request)).rejects.toThrow();
  for (const request of [undefined, { id: '../x', action: 'stop' }, { id: 'scope_1', action: 'start' }]) await expect(call('bots:ownReviewAction', request)).rejects.toThrow();
  for (const spy of Object.values(own)) expect(spy).not.toHaveBeenCalled();
  expect(await call('bots:ownReview', good)).toEqual({ message: 'Review started' });
  expect(own.request).toHaveBeenCalledExactlyOnceWith(good);
});

it('sets a switch only for a well-formed change, and gives a bot’s no agreement of its own', async () => {
  const bots = { start: vi.fn(async () => undefined), autoReviewQuote: vi.fn(async () => ({ held: 'x' })), setAutoReview: vi.fn(async () => 'ok') };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const call = (channel: string, request: unknown) => handlers.get(channel)!(request);
  const good = { scope: 'job', key: 'job_1', mode: 'repair', agreement: 'b'.repeat(64), criteria: ['It adds'] };
  for (const request of [undefined, {}, { scope: 'bot', key: 'dev' }, { scope: 'job', key: '../job' }, { scope: 'job', key: 'job_1', mode: 'review' }]) await expect(call('bots:autoQuote', request)).rejects.toThrow();
  for (const request of [undefined, { ...good, mode: 'always' }, { ...good, scope: 'team' }, { ...good, agreement: 'yes' }, { ...good, key: '../job' }, { ...good, sessions: 20 }, { ...good, criteria: [''] }, { ...good, scope: 'project' }, { scope: 'bot', key: 'dev', mode: 'review', agreement: good.agreement }]) await expect(call('bots:auto', request)).rejects.toThrow();
  expect(bots.autoReviewQuote).not.toHaveBeenCalled();
  expect(bots.setAutoReview).not.toHaveBeenCalled();
  expect(await call('bots:auto', good)).toEqual({ message: 'ok' });
  expect(bots.setAutoReview).toHaveBeenCalledExactlyOnceWith(good);
});

it('switches the merge queue with a plain yes or no, and nothing else', async () => {
  const bots = { start: vi.fn(async () => undefined), setMergeQueue: vi.fn(async () => 'ok') };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const ask = handlers.get('bots:mergeQueue')!;
  for (const request of [undefined, {}, { on: 'yes' }, { on: true, jobId: 'job_1' }]) await expect(ask(request)).rejects.toThrow();
  expect(bots.setMergeQueue).not.toHaveBeenCalled();
  expect(await ask({ on: true })).toEqual({ message: 'ok' });
  expect(bots.setMergeQueue).toHaveBeenCalledExactlyOnceWith(true);
});

it('takes only the two switches and one of the user’s folders, and nothing beside them', async () => {
  const bots = { start: vi.fn(async () => undefined), setTuning: vi.fn(async () => 'Saved'), projectCosts: vi.fn(async () => ({ at: 1 })) };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Context);
  const [tuning, costs] = [handlers.get('bots:tuning')!, handlers.get('bots:projectCosts')!];
  for (const request of [undefined, { reuse: 'yes' }, { limits: 1 }, { reuse: true, merge: true }]) await expect(tuning(request)).rejects.toThrow();
  for (const request of [undefined, {}, { root: 7 }, { root: 'C:/p', file: 'x' }]) await expect(costs(request)).rejects.toThrow();
  expect(bots.setTuning).not.toHaveBeenCalled();
  expect(bots.projectCosts).not.toHaveBeenCalled();
  expect(await tuning({ limits: true })).toEqual({ message: 'Saved' });
  expect(bots.setTuning).toHaveBeenCalledExactlyOnceWith({ limits: true });
  expect(await costs({ root: 'C:/p' })).toEqual({ at: 1 });
});
