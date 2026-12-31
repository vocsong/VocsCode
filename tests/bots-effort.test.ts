/** How hard a bot's jobs think: at the bot's own level, and above it only in a turn that answers the user (B-44 to B-46). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatInstructions } from '../src/main/bots/prompts';
import type { BotProfile } from '../src/shared/bots';
import type { EffortLevel } from '../src/shared/types';
import { closeWorlds, eventually, makeWorld, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(async () => { await closeWorlds(); vi.restoreAllMocks(); });

type Answer = { ok: boolean; text: string };
const level = (world: World, title: string, index = 0): EffortLevel | null | undefined => {
  const { activeEffort, config } = world.sessionOf(world.jobOf(title), index);
  return activeEffort ?? config.effort;
};
const idle = (world: World, chat: string) => eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));

/** A job at work, and what its bot calls once in the turn that hears of its report. */
async function onReport(profile: Partial<BotProfile>, act: (call: (tool: string, args?: object) => Promise<Answer>, job: string) => Promise<void>, prepare: (world: World) => void = () => undefined) {
  const world = await makeWorld();
  prepare(world);
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  world.job = async ({ text, say }) => { if (text.startsWith('Brief for')) await finished; say('Done.'); };
  let acted = false;
  world.chat = async ({ text, call }) => {
    if (acted || !text.includes('Updates from Vocs Code')) return;
    acted = true;
    await act(call, world.jobOf('Fix it').id);
  };
  const { chat } = await withJob(world, 'Fix it', profile);
  finish();
  await eventually(() => expect(acted).toBe(true));
  await idle(world, chat);
  return { world, chat };
}

describe('B-44: a job runs at its bot’s own effort', () => {
  it('without a level, for a new job and another session', async () => {
    const { world } = await onReport({ effort: 'low' }, async (call, job) => {
      expect(await call('add_session', { job, brief: 'Review it' })).toMatchObject({ ok: true });
    });
    await eventually(() => expect(world.jobOf('Fix it').sessionIds).toHaveLength(2));
    expect([level(world, 'Fix it'), level(world, 'Fix it', 1)]).toEqual(['low', 'low']);
    expect(world.jobOf('Fix it')).not.toHaveProperty('effort');
  });

  it('follows a changed setting while it is queued, unless it got a level of its own; one that runs is left alone', async () => {
    const world = await makeWorld();
    const waiting: (() => void)[] = [];
    world.job = ({ say }) => new Promise<void>((resolve) => { waiting.push(() => { say('Done.'); resolve(); }); });
    const bot = await world.service.create(world.profile({ effort: 'medium' }));
    world.chat = async ({ text, call }) => {
      if (!text.includes('Do five things')) return;
      for (const n of [1, 2, 3, 4]) await call('start_job', { project: 'repo', title: `Job ${n}`, brief: 'x' });
      await call('start_job', { project: 'repo', title: 'Job 5', brief: 'x', effort: 'high' });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Do five things, the last one on high' });
    await eventually(() => expect(waiting).toHaveLength(3));
    await idle(world, bot.chatSessionId!);
    await world.service.update(bot.id, world.profile({ effort: 'low' }));
    expect([1, 2, 3].map((n) => level(world, `Job ${n}`))).toEqual(['medium', 'medium', 'medium']);
    for (const go of waiting.splice(0)) go();
    await eventually(() => expect(waiting).toHaveLength(2));
    expect([level(world, 'Job 4'), level(world, 'Job 5')]).toEqual(['low', 'high']);
    for (const go of waiting.splice(0)) go();
  });

  it('goes for work from a suggestion too', async () => {
    const world = await makeWorld();
    world.chat = async ({ text, call }) => { if (text.includes('Suggest')) await call('suggest', { project: 'repo', title: 'Tidy', reason: 'x', brief: 'x' }); };
    const bot = await world.service.create(world.profile({ effort: 'low' }));
    await world.manager.send(bot.chatSessionId!, { text: 'Suggest something' });
    await eventually(() => expect(world.service.snapshot().suggestions).toHaveLength(1));
    await world.service.answerSuggestion(world.service.snapshot().suggestions[0]!.id, 'started');
    await eventually(() => expect(world.jobTurns).toHaveLength(1));
    expect(level(world, 'Tidy')).toBe('low');
  });

  it('keeps the level a saved job has, and takes the app’s default for a bot without one', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    world.settings.defaultEffort = 'low';
    const seen: Record<string, unknown> = {};
    world.job = ({ meta, ctx, say }) => { seen[meta.title] = ctx.effort(); say('Done.'); };
    world.chat = async ({ text, call }) => {
      if (!text.includes('Do both')) return;
      await call('start_job', { project: 'repo', title: 'Plain', brief: 'x' });
      await call('start_job', { project: 'repo', title: 'Asked', brief: 'x', effort: 'high' });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Do both, the second on high' });
    await eventually(() => expect(seen).toEqual({ Plain: 'low', Asked: 'high' }));
    await idle(world, bot.chatSessionId!);
    world.settings.defaultEffort = 'max';
    expect([level(world, 'Plain'), level(world, 'Asked')]).toEqual(['low', 'high']);
    const again = await world.restart();
    expect(again.jobOf('Asked').effort).toBe('high');
    expect(level(again, 'Asked')).toBe('high');
  });
});

describe('B-45: a level above the bot’s own', () => {
  it('is taken in a turn that answers the user, and stays when a later message names none', async () => {
    const { world, chat } = await onReport({ effort: 'medium' }, async () => undefined);
    const job = world.jobOf('Fix it').id;
    const answers: Answer[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Think harder')) answers.push(await call('message_job', { job, text: 'Go deeper', effort: 'high' }));
      if (text.endsWith('And then')) answers.push(await call('message_job', { job, text: 'One more thing' }));
    };
    await world.manager.send(chat, { text: 'Think harder' });
    await eventually(() => expect(world.jobTurns.at(-1)).toBe('Go deeper'));
    expect(level(world, 'Fix it')).toBe('high');
    await idle(world, chat);
    await world.manager.send(chat, { text: 'And then' });
    await eventually(() => expect(world.jobTurns.at(-1)).toBe('One more thing'));
    expect(level(world, 'Fix it')).toBe('high');
    // The job can have it before the call that sent it returns.
    await eventually(() => expect(answers.map(({ ok }) => ok)).toEqual([true, true]));
  });

  it('is refused in an update, before anything is sent or opened; the bot’s own level and lower ones are not', async () => {
    const answers: Answer[] = [];
    const { world } = await onReport({ effort: 'medium' }, async (call, job) => {
      answers.push(await call('message_job', { job, text: 'Raised', effort: 'high' }), await call('add_session', { job, brief: 'Raised', effort: 'max' }));
      answers.push(await call('message_job', { job, text: 'Same', effort: 'medium' }), await call('message_job', { job, text: 'Lower', effort: 'low' }));
    });
    expect(answers.map(({ ok }) => ok)).toEqual([false, false, true, true]);
    expect(answers[0]!.text).toMatch(/high is above your own effort, medium.*nothing the user said in this turn names it.*ask with ask_decision/);
    await eventually(() => expect(world.jobTurns.at(-1)).toBe('Lower'));
    expect(world.jobTurns.join('\n')).not.toContain('Raised');
    expect(world.jobOf('Fix it').sessionIds).toHaveLength(1);
    expect(level(world, 'Fix it')).toBe('low');
  });

  it('is refused in a routine, which starts work at the bot’s own level', async () => {
    const world = await makeWorld();
    const answers: Answer[] = [];
    world.chat = async ({ text, call }) => {
      if (text.includes('Every morning')) await call('schedule', { name: 'Morning', at: '09:00', task: 'Look at the open work.' });
      else if (text.includes('Look at the open work')) for (const more of [{ effort: 'high' }, {}]) answers.push(await call('start_job', { project: 'repo', title: `Try ${answers.length}`, brief: 'x', ...more }));
    };
    const bot = await world.service.create(world.profile({ effort: 'low' }));
    const chat = bot.chatSessionId!;
    await world.manager.send(chat, { text: 'Every morning, check' });
    await eventually(() => expect(world.state().schedules).toHaveLength(1));
    await idle(world, chat);
    await world.manager.deliverRoutine(chat, { id: world.state().schedules[0]!, name: 'Morning', prompt: 'Look at the open work.' }, 'now');
    await eventually(() => expect(answers.map(({ ok }) => ok)).toEqual([false, true]));
    await eventually(() => expect(world.jobTurns).toHaveLength(1));
    expect(world.service.snapshot().jobs.map(({ title }) => title)).toEqual(['Try 1']);
    expect(level(world, 'Try 1')).toBe('low');
  });

  it.each([['medium', 'is above your own effort, medium'], [undefined, 'no effort of your own']] as const)('goes by the app’s default (%s) for a bot without a setting', async (defaultEffort, why) => {
    const answers: Answer[] = [];
    await onReport({}, async (call, job) => { answers.push(await call('message_job', { job, text: 'Raised', effort: 'high' })); }, (world) => { world.settings.defaultEffort = defaultEffort; });
    expect(answers).toMatchObject([{ ok: false, text: expect.stringContaining(why) }]);
  });
});

it('B-46: the instructions and every tool say the same about effort', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../resources/mcp/vocs-bots.mjs', import.meta.url), 'utf8');
  const instructions = chatInstructions({ name: 'A', role: '', memory: [] } as never, []);
  for (const text of [instructions, source]) {
    expect(text).not.toMatch(/mechanical changes|hard or risky/);
    expect(text).toMatch(/Leave (it|effort) out/);
    expect(text).toMatch(/higher or lower, for (this|that) job or as a lasting rule/);
    expect(text).toContain('refused unless the user wrote to you or chose it on a card');
  }
  expect(source.match(/effort: effort\('/g)).toHaveLength(3);
});
