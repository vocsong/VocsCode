/** B-54: how large a bot's chat and its jobs may grow, checked by the app between turns. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
import { BotStore } from '../src/main/bots/store';
import { emptyUsage } from '../src/main/models/static-models';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import type { BotProfile } from '../src/shared/bots';
import { closeWorlds, eventually, makeWorld, withJob, type World } from './support/bots';
import { changeWithOldApp } from './support/bots-store-4da92f6d';

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

const aWhile = () => new Promise((resolve) => setTimeout(resolve, 120));
const measure = (ctx: HarnessContext, contextTokens: number, contextWindow = 1_000_000) => ctx.emit({ type: 'usage', totals: { ...emptyUsage(), contextTokens, contextWindow } });

/** Everything the harness of a bot's session was asked for, in order: `chat: hello`, `chat: compact`. */
async function watched(compacts: (ctx: HarnessContext) => void | Promise<void> = (ctx) => measure(ctx, 20_000)): Promise<{ world: World; asked: string[] }> {
  const world = await makeWorld();
  const asked: string[] = [];
  const make = vi.mocked(createAdapter).getMockImplementation()!;
  vi.mocked(createAdapter).mockImplementation((id, ctx) => {
    const adapter = make(id, ctx);
    const role = ctx.session().bot!.role;
    const { send } = adapter;
    adapter.send = (input) => { asked.push(`${role}: ${input.text.split('\n').at(-1)}`); return send(input); };
    adapter.compact = async (options) => {
      expect(options).toEqual({ quiet: true });
      expect(adapter.busy, 'in the middle of a turn').toBe(false);
      asked.push(`${role}: compact`);
      await compacts(ctx);
    };
    return adapter;
  });
  return { world, asked };
}
async function chatting(world: World, sizes: number[], profile: Partial<BotProfile> = {}, window?: number) {
  const bot = await world.service.create(world.profile(profile));
  const chat = bot.chatSessionId!;
  world.chat = ({ ctx, say }) => { measure(ctx, sizes.shift() ?? 30_000, window); say('Fine.'); };
  return { bot, chat, write: async (text: string) => { await world.manager.send(chat, { text }); await aWhile(); } };
}

describe('between turns', () => {
  it('compacts a chat at 250k and a job at 300k when nothing was chosen, and no sooner', async () => {
    const { world, asked } = await watched();
    const { write } = await chatting(world, [249_999, 250_000]);
    await write('one');
    expect(asked).toEqual(['chat: one']);
    await write('two');
    expect(asked).toEqual(['chat: one', 'chat: two', 'chat: compact']);

    const sizes = [299_999, 300_000];
    world.job = ({ ctx, say }) => { measure(ctx, sizes.shift() ?? 1); say('Done.'); };
    const { job } = await withJob(world);
    await aWhile();
    expect(asked).not.toContain('job: compact');
    await world.manager.send(job.sessionIds[0]!, { text: 'more' });
    await eventually(() => expect(asked.at(-1)).toBe('job: compact'));
  });

  it('goes by the bot’s own choice, by the app’s setting if that is the choice, and stays below a smaller window', async () => {
    const { world, asked } = await watched();
    world.settings.autoCompactionThreshold = '100k';
    await (await chatting(world, [120_000], { contextLimit: '150k' })).write('own');
    await (await chatting(world, [120_000], { contextLimit: 'app' })).write('app');
    await (await chatting(world, [159_999], {}, 200_000)).write('small');
    expect(asked).toEqual(['chat: own', 'chat: app', 'chat: compact', 'chat: small']);
    await (await chatting(world, [160_000], {}, 200_000)).write('full');
    expect(asked.slice(4)).toEqual(['chat: full', 'chat: compact']);
  });

  it('compacts before what waits behind a turn, and loses none of it', async () => {
    let release = () => {};
    const { world, asked } = await watched((ctx) => new Promise<void>((resolve) => { release = () => { measure(ctx, 20_000); resolve(); }; }));
    const { chat } = await chatting(world, []);
    let end = () => {};
    world.chat = async ({ ctx, text }) => { measure(ctx, text.endsWith('first') ? 400_000 : 30_000); if (text.endsWith('first')) await new Promise<void>((resolve) => { end = resolve; }); };
    await world.manager.send(chat, { text: 'first' });
    await world.manager.send(chat, { text: 'second' });
    await world.manager.send(chat, { text: 'third', mode: 'steer' }).catch(() => undefined);
    end();
    await eventually(() => expect(asked).toEqual(['chat: first', 'chat: compact']));
    await world.manager.send(chat, { text: 'fourth' });
    await aWhile();
    expect(asked, 'nothing goes out while it compacts').toEqual(['chat: first', 'chat: compact']);
    release();
    await eventually(() => expect(asked).toHaveLength(5));
    expect(asked.slice(2)).toEqual(['chat: third', 'chat: second', 'chat: fourth']);
  });

  it('keeps a follow-up to a job and an update for the bot until the compaction is over', async () => {
    let release = () => {};
    const { world, asked } = await watched((ctx) => new Promise<void>((resolve) => { release = () => { measure(ctx, 20_000); resolve(); }; }));
    world.job = ({ ctx, say, text }) => { measure(ctx, text.includes('Brief') ? 400_000 : 30_000); say('Half done.'); };
    world.chat = async ({ text, call }) => { if (text.includes('Half done.') && world.jobTurns.length < 2) await call('message_job', { job: world.jobOf('Fix the flicker').id, text: 'carry on' }); };
    await withJob(world);
    await eventually(() => expect(asked).toContain('job: compact'));
    // The bot hears of the turn that ended meanwhile, once, and not of the compaction.
    await eventually(() => expect(world.chatTurns.filter((text) => text.includes('Half done.'))).toHaveLength(1));
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
    release();
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    expect(asked.filter((what) => what.startsWith('job'))).toEqual(['job: Brief for Fix the flicker', 'job: compact', 'job: carry on']);
  });

  it('leaves a job its brief, and an added session the one it was opened with', async () => {
    const told = new Map<string, () => Promise<string | undefined>>();
    const { world, asked } = await watched();
    world.job = ({ ctx, meta, say }) => { told.set(meta.id, async () => ctx.appInstructions?.()); measure(ctx, 400_000); say('Done.'); };
    world.chat = async ({ text, call }) => { if (text.endsWith('Get a second look')) await call('add_session', { job: world.jobOf('Fix the flicker').id, brief: 'Only look at the colours' }); };
    const { chat } = await withJob(world);
    await world.manager.send(chat, { text: 'Get a second look' });
    await eventually(() => expect(asked.filter((what) => what === 'job: compact')).toHaveLength(2));
    const [first, second] = world.jobOf('Fix the flicker').sessionIds;
    await eventually(() => expect(world.jobOf('Fix the flicker').briefs, 'both have been delivered').toEqual({}));
    expect(await told.get(first!)!()).toMatch(/# The original brief of this job\n\n.*they win\.\n\nBrief for Fix the flicker$/);
    expect(await told.get(second!)!()).toMatch(/they win\.\n\nOnly look at the colours$/);
    // The message that starts it is the brief alone, as before.
    expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Only look at the colours']);
  });

  it('gives an Antigravity job its brief once in the first message, and again with each follow-up', async () => {
    const { world } = await watched();
    world.chat = async ({ text, call }) => { if (text.endsWith('Go on')) await call('message_job', { job: world.jobOf('Delegate').id, text: 'carry on' }); };
    const { chat } = await withJob(world, 'Delegate', { jobHarness: 'antigravity' });
    await world.manager.send(chat, { text: 'Go on' });
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    expect(world.jobTurns.map((text) => text.split('Brief for Delegate').length - 1)).toEqual([1, 1]);
    expect(world.jobTurns[1]).toMatch(/Brief for Delegate\n\ncarry on$/);
  });

  it('says once that it is still over, and tries again only once it has grown', async () => {
    const { world, asked } = await watched(() => undefined);
    const { chat, write } = await chatting(world, [260_000, 270_000, 280_000, 319_000, 320_000]);
    for (const text of ['one', 'two', 'three', 'four']) await write(text);
    expect(asked.filter((what) => what.endsWith('compact'))).toHaveLength(1);
    const notes = (await world.items(chat)).filter((item) => item.kind === 'info' && item.text.includes('still over its limit'));
    expect(notes).toHaveLength(1);
    await write('five');
    expect(asked.slice(-2)).toEqual(['chat: five', 'chat: compact']);
  });

  it('waits for an open question, and does not start after a stop until the next message', async () => {
    const { world, asked } = await watched();
    const { chat } = await chatting(world, []);
    world.chat = async ({ ctx, text }) => {
      measure(ctx, 30_000);
      if (!text.endsWith('later')) measure(ctx, 400_000);
      if (text.endsWith('ask')) await ctx.requestApproval({ kind: 'command', title: 'Go on?', options: [{ id: 'deny', label: 'No', kind: 'deny' }] });
      if (text.endsWith('long')) await new Promise(() => undefined);
    };
    await world.manager.send(chat, { text: 'ask' });
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('awaiting'));
    await aWhile();
    expect(asked).toEqual(['chat: ask']);
    const card = (await world.items(chat)).findLast((item) => item.kind === 'approval')!;
    await world.manager.respondApproval(chat, (card as { requestId?: string }).requestId ?? card.id, { optionId: 'deny' });
    await eventually(() => expect(asked).toEqual(['chat: ask', 'chat: compact']));

    await world.manager.send(chat, { text: 'long' });
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('running'));
    await world.manager.interrupt(chat);
    await aWhile();
    expect(asked.slice(2)).toEqual(['chat: long']);
    await world.manager.send(chat, { text: 'later' });
    await eventually(() => expect(asked.slice(2)).toEqual(['chat: long', 'chat: compact', 'chat: later']));
  });

  it('takes a change to a running chat before its next message, in the same runtime', async () => {
    const { world, asked } = await watched();
    const { bot, write } = await chatting(world, [200_000]);
    await write('one');
    await world.service.update(bot.id, world.profile({ contextLimit: '100k' }));
    await write('two');
    expect(asked).toEqual(['chat: one', 'chat: compact', 'chat: two']);
    expect(world.chatStarts).toHaveLength(1);
  });
});

it('keeps the limits where an earlier version can still read the file, which then drops them', async () => {
  const world = await makeWorld();
  const { id } = await world.service.create(world.profile({ contextLimit: '100k', jobContextLimit: 'app' }));
  const plain = await world.service.create(world.profile({ name: 'Plain' }));
  await world.close();
  const userData = path.join(world.dir, 'data');
  const read = async () => { const store = new BotStore(userData); await store.load(); expect(store.problem).toBeUndefined(); return store.current.bots; };
  expect((await read()).find((bot) => bot.id === id)).toMatchObject({ contextLimit: '100k', jobContextLimit: 'app' });
  expect((await read()).find((bot) => bot.id === plain.id)).not.toHaveProperty('contextLimit');
  const file = path.join(userData, 'bots.json');
  // The field it does not know would make it refuse all of it. Its schema predates some others that these bots do not have.
  await changeWithOldApp(file, (state) => { expect(state.bots).toHaveLength(2); });
  expect(await fs.readFile(file, 'utf8')).not.toContain('contextLimit');
  expect(await read()).toHaveLength(2);
});
