/** What bots and jobs do when a model's usage limit is reached, with the clock in the test's hands. */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
import { LIMIT_GAP, LIMIT_MARGIN, LIMIT_RETRIES } from '../src/shared/bot-limits';
import { isPaused, jobDetail, jobStatus, type BotJob } from '../src/shared/bots';
import type { BotState } from '../src/main/bots/store';
import { closeWorlds, eventually, holdSaves, makeWorld, withJob, type World } from './support/bots';

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Long enough for everything that could go wrong to go wrong: the clock is looked at every 10 ms here. */
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 250));

/** What Claude Code says when a limit resets this long from now. It names whole minutes. */
function limit(world: World, away: number, what = '5-hour limit'): Error {
  const at = new Date(world.clock.now + away);
  const year = (date: Date) => date.toLocaleDateString('en-US', { timeZone: 'Asia/Singapore', year: 'numeric' });
  const time = at.toLocaleTimeString('en-US', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).replace(/\s/g, '').toLowerCase();
  const day = away > 24 * HOUR ? `${at.toLocaleDateString('en-US', { timeZone: 'Asia/Singapore', month: 'short', day: 'numeric', ...(year(at) === year(new Date(world.clock.now)) ? {} : { year: 'numeric' }) })}, ` : '';
  return new Error(`success: You've hit your ${what} · resets ${day}${time} (Asia/Singapore) · out of usage credits`);
}
const UNKNOWN = () => new Error('success: You\'ve hit your limit');

const shown = (world: World, title: string): BotJob => world.jobOf(title);
const status = (world: World, title: string) => jobStatus(shown(world, title), shown(world, title).sessionIds.map((id) => world.manager.get(id)!));
const paused = (world: World, title: string) => eventually(() => expect(status(world, title)).toBe('paused'));
/** Past a reset this long away, and whatever is added to it. */
const past = (world: World, away: number) => { world.clock.now += away + LIMIT_MARGIN[1] + MINUTE; };
/** The same, while the clock goes on: what waited on one account goes one after the other. */
const later = (world: World, check: () => void) => eventually(() => { world.clock.now += 1000; check(); });
/** Lets everything on an account take its turn. */
async function takeTurns(world: World, times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    world.clock.now += LIMIT_GAP[1];
  }
}

describe('a job at a usage limit', () => {
  it('holds an Antigravity job for the user after a limit reset', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Delegate', { jobHarness: 'antigravity' });
    await paused(world, 'Delegate');
    expect(shown(world, 'Delegate').paused?.off).toBe(true);
    past(world, HOUR);
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
  });

  it('waits for the reset, then goes on in its own session, and its bot hears of it once', async () => {
    const world = await makeWorld();
    world.job = ({ ran, say }) => {
      if (world.jobTurns.length > 1) { say('All finished.'); return; }
      ran('npm test');
      say('Half of it is done.');
      throw limit(world, 3 * HOUR);
    };
    const { chat } = await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const job = shown(world, 'Fix it');
    expect(isPaused(job)).toBe(true);
    expect(jobDetail(job, 'paused')).toMatch(/^Paused: usage limit · continues at \d/);
    await aWhile();
    // Neither an error nor news.
    expect(world.chatTurns).toHaveLength(1);
    expect(job).toMatchObject({ autoTurns: 0, checkFailures: 0 });
    expect(job.attention).toBeUndefined();
    expect(world.sessionOf(job).unseenFailed).toBeUndefined();

    world.clock.now += 3 * HOUR - 2 * MINUTE;
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);

    world.clock.now += 2 * MINUTE + LIMIT_MARGIN[1];
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    expect(world.jobTurns[1]).toMatch(/usage limit was reached[^]*check what is already done[^]*repeat nothing/);
    await later(world, () => expect(world.chatTurns).toHaveLength(2));
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(2);
    expect(world.chatTurns[1]).toContain('All finished.');
    // What it said before the limit is not lost, and the refusal is not passed on as an answer.
    expect(world.chatTurns[1]).toContain('Half of it is done.');
    expect(world.chatTurns[1]).not.toContain('You\'ve hit your');
    expect(shown(world, 'Fix it')).toMatchObject({ sessionIds: job.sessionIds, autoTurns: 0 });
    expect(shown(world, 'Fix it').paused).toBeUndefined();
    expect(world.state().pauses).toEqual([]);
    expect(world.notify.mock.calls.filter(([, , , sound]) => sound === 'turnFailed')).toEqual([]);
    expect(world.manager.get(chat)?.unseenFailed).toBeUndefined();
  });

  it('goes on within moments when the PC slept through the reset', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { if (world.jobTurns.length === 1) throw limit(world, 3 * HOUR); say('Done.'); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    // Nothing ran meanwhile, and the clock is hours further all at once.
    world.clock.now += 11 * HOUR;
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    await later(world, () => expect(world.chatTurns).toHaveLength(2));
  });

  it('knows a weekly limit, days ahead', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { if (world.jobTurns.length === 1) throw limit(world, 3 * 24 * HOUR, 'weekly limit'); say('Done.'); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    world.clock.now += 3 * 24 * HOUR - 2 * MINUTE;
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
    past(world, 2 * MINUTE);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
  });

  it('tries again slowly when nobody says when it resets, and says so', async () => {
    const world = await makeWorld();
    world.job = () => { throw UNKNOWN(); };
    await withJob(world, 'Fix it');
    let turns = 1;
    for (const wait of [...LIMIT_RETRIES, LIMIT_RETRIES.at(-1)!]) {
      await eventually(() => expect(world.state().pauses[0]?.nextAt).toBeGreaterThan(world.clock.now));
      await paused(world, 'Fix it');
      expect(jobDetail(shown(world, 'Fix it'), 'paused', [], false)).toMatch(/reset time unknown, tries again at \d/);
      world.clock.now += wait - MINUTE;
      await aWhile();
      expect(world.jobTurns).toHaveLength(turns);
      world.clock.now += 2 * MINUTE;
      turns++;
      await eventually(() => expect(world.jobTurns).toHaveLength(turns));
    }
    expect(world.chatTurns).toHaveLength(1);
  });

  it('gives up on an unknown reset after a week, and then it is the user’s move', async () => {
    const world = await makeWorld();
    world.job = () => { throw UNKNOWN(); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    for (let day = 1; day <= 9; day++) {
      world.clock.now += 23 * HOUR;
      await eventually(() => expect(world.jobTurns).toHaveLength(day + 1));
      await eventually(() => expect(world.state().pauses[0]?.at).toBe(world.clock.now));
      await aWhile();
    }
    await eventually(() => expect(status(world, 'Fix it')).toBe('needs-you'));
    const turns = world.jobTurns.length;
    world.clock.now += 9 * 24 * HOUR;
    await aWhile();
    expect(world.jobTurns).toHaveLength(turns);
    world.job = ({ say }) => say('Done.');
    await world.service.jobAction(shown(world, 'Fix it').id, 'continue');
    await eventually(() => expect(world.jobTurns).toHaveLength(turns + 1));
  });

  it('counts the week from the new limit when the last one had a reset', async () => {
    const world = await makeWorld();
    world.job = () => { throw world.jobTurns.length === 1 ? limit(world, 9 * 24 * HOUR, 'weekly limit') : UNKNOWN(); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    past(world, 9 * 24 * HOUR);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    await paused(world, 'Fix it');
    await eventually(() => expect(world.state().pauses[0]).toMatchObject({ tries: 0, nextAt: expect.any(Number) as number }));
    expect(world.state().pauses[0]!.nextAt! - world.clock.now).toBeLessThanOrEqual(LIMIT_RETRIES[0]! + LIMIT_GAP[1]);
  });

  it('may need the user when paid credits ran out and nothing says when they come back', async () => {
    const world = await makeWorld();
    world.job = () => { throw new Error('success: You\'re out of usage credits. /model to switch models.'); };
    await withJob(world, 'Fix it');
    await eventually(() => expect(status(world, 'Fix it')).toBe('needs-you'));
    expect(jobDetail(shown(world, 'Fix it'), 'needs-you')).toMatch(/^Out of paid usage\. Add credits, raise the limit or switch account/);
    expect(isPaused(shown(world, 'Fix it'))).toBe(true);
  });

  it('tells its bot in the end what it said before the limit, also when the refusal came as a message of its own', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => {
      if (world.jobTurns.length > 1) { say('All finished.'); return; }
      say('Half of it is done.');
      const refusal = limit(world, HOUR);
      say(refusal.message.replace('success: ', ''));
      throw refusal;
    };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    past(world, HOUR);
    await later(world, () => expect(world.chatTurns).toHaveLength(2));
    expect(world.chatTurns[1]).toContain('Half of it is done.');
    expect(world.chatTurns[1]).toContain('All finished.');
    expect(world.chatTurns[1]).not.toContain('hit your');
  });

  it('keeps the two apart when the user carries it on before that turn is told', async () => {
    const world = await makeWorld();
    const review = { id: 'subagent:1', kind: 'subagent' as const, label: 'Review the diff', startedAt: Date.now() };
    world.job = ({ ctx, say }) => {
      if (world.jobTurns.length > 1) { ctx.emit({ type: 'ongoing', source: 'tasks', items: [] }); say('All finished.'); return; }
      ctx.emit({ type: 'ongoing', source: 'tasks', items: [review] });
      say('Half of it is done.');
      const refusal = limit(world, HOUR);
      say(refusal.message.replace('success: ', ''));
      throw refusal;
    };
    const { job } = await withJob(world, 'Fix it');
    await eventually(() => expect(isPaused(shown(world, 'Fix it'))).toBe(true));
    // Its helper still runs, so nothing of that turn is on file yet.
    expect(world.jobOf('Fix it').seenTurns).toEqual({});
    await world.service.jobAction(job.id, 'continue');
    await later(world, () => expect(world.chatTurns).toHaveLength(2));
    expect(world.jobTurns).toHaveLength(2);
    expect(world.chatTurns[1]).toContain('Half of it is done.');
    expect(world.chatTurns[1]).toContain('All finished.');
    expect(world.chatTurns[1]).not.toContain('hit your');
  });

  it('is still tried at once when its session was busy for a moment and a message waits', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    const [session = ''] = job.sessionIds;
    world.job = () => { throw limit(world, 5 * HOUR); };
    await world.manager.send(session, { text: 'Go on.' });
    await paused(world, 'Fix it');
    const { jobs } = world.service as unknown as { jobs: { message(id: string, text: string, by: { byUser: boolean }): Promise<string> } };
    await jobs.message(job.id, 'One more thing', { byUser: true });
    expect(world.jobOf('Fix it').outbox).toHaveLength(1);
    world.job = ({ say }) => { say('Done.'); };
    const state = vi.spyOn(world.manager, 'routineState').mockImplementationOnce(() => 'busy');
    await world.service.jobAction(job.id, 'continue');
    await eventually(() => expect(world.jobTurns.at(-1)).toContain('One more thing'));
    state.mockRestore();
  });

  it('is still paused when saving that failed once', async () => {
    const world = await makeWorld();
    const { ctx } = world.service as unknown as { ctx: { deps: { store: { update(): Promise<unknown> } } } };
    world.job = async ({ say }) => {
      if (world.jobTurns.length > 1) { say('Done.'); return; }
      await aWhile();
      vi.spyOn(ctx.deps.store, 'update').mockRejectedValueOnce(new Error('EBUSY'));
      throw limit(world, HOUR);
    };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    past(world, HOUR);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
  });

  it('is not tried later because the user tried in between', async () => {
    const world = await makeWorld();
    world.job = () => { throw UNKNOWN(); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const [{ nextAt } = {}] = world.state().pauses;
    for (let turn = 2; turn < 5; turn++) {
      world.clock.now += MINUTE;
      await world.manager.send(shown(world, 'Fix it').sessionIds[0]!, { text: 'Try again.' });
      await eventually(() => expect(world.jobTurns).toHaveLength(turn));
      await paused(world, 'Fix it');
    }
    await aWhile();
    expect(world.state().pauses).toMatchObject([{ nextAt, tries: 0 }]);
  });

  it('waits for the new time when it is refused again right away, and that counts for nothing', async () => {
    const world = await makeWorld();
    let refusals = 0;
    world.job = ({ say }) => { if (refusals++ < 3) throw limit(world, 2 * HOUR); say('Done.'); };
    await withJob(world, 'Fix it');
    for (let turn = 1; turn < 4; turn++) {
      await eventually(() => expect(world.jobTurns).toHaveLength(turn));
      await paused(world, 'Fix it');
      await eventually(() => expect(world.state().pauses[0]?.nextAt).toBeGreaterThan(world.clock.now));
      await aWhile();
      expect(world.jobTurns).toHaveLength(turn);
      expect(shown(world, 'Fix it')).toMatchObject({ autoTurns: 0, checkFailures: 0 });
      past(world, 2 * HOUR);
    }
    await eventually(() => expect(world.jobTurns).toHaveLength(4));
    await later(world, () => expect(world.chatTurns).toHaveLength(2));
  });

  it('does not take a reset that had passed before the refusal for a new one', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, -3 * MINUTE); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    world.clock.now += 10 * MINUTE;
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
  });

  it.each(['overloaded_error: Overloaded', 'Invalid API key · Please run /login', 'Your credit balance is too low to access the Anthropic API.'])('leaves any other error to its bot: %s', async (message) => {
    const world = await makeWorld();
    world.job = () => { throw new Error(message); };
    await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    expect(world.chatTurns[1]).toContain('stopped with an error');
    expect(world.state().pauses).toEqual([]);
    expect(shown(world, 'Fix it').paused).toBeUndefined();
  });
});

describe('a restart', () => {
  it.each([['before', false], ['after', true]])('%s the reset keeps the pause and goes on by itself', async (_when, after) => {
    let world = await makeWorld();
    world.job = () => { throw limit(world, 3 * HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    await eventually(() => expect(Object.keys(world.state().jobs[0]!.seenTurns)).toHaveLength(1));
    if (after) past(world, 3 * HOUR);
    world = await world.restart();
    if (!after) {
      await aWhile();
      expect(world.jobTurns).toEqual([]);
      expect(status(world, 'Fix it')).toBe('paused');
      past(world, 3 * HOUR);
    }
    await eventually(() => expect(world.jobTurns).toHaveLength(1));
    expect(world.jobTurns[0]).toContain('usage limit was reached');
    await later(world, () => expect(world.chatTurns).toHaveLength(1));
    expect(world.chatTurns[0]).toContain('Done.');
  });

  it('finds a refusal that was not saved any more', async () => {
    let world = await makeWorld();
    world.job = () => { throw limit(world, 3 * HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    await world.service.close();
    await world.manager.flushPendingPersists();
    const { BotStore } = await import('../src/main/bots/store');
    const { default: path } = await import('node:path');
    const store = new BotStore(path.join(world.dir, 'data'));
    await store.update((draft) => { draft.pauses = []; delete draft.jobs[0]!.paused; draft.jobs[0]!.seenTurns = {}; draft.events = []; });
    world = await world.restart();
    await paused(world, 'Fix it');
    expect(world.jobTurns).toEqual([]);
    past(world, 3 * HOUR);
    await eventually(() => expect(world.jobTurns).toHaveLength(1));
  });
});

describe('an account at its limit', () => {
  it('holds back every bot and queued job on it, then lets them go one after the other', async () => {
    const world = await makeWorld();
    const over = { yet: false };
    world.job = ({ say }) => { if (!over.yet) throw limit(world, 3 * HOUR); say('Done.'); };
    const { botId } = await withJob(world, 'One');
    await paused(world, 'One');
    // Three of one bot were at work and a fourth was in line; another bot has one of its own.
    const jobs = (world.service as unknown as { jobs: { start(botId: string, input: object): Promise<BotJob> } }).jobs;
    const other = await world.service.create(world.profile({ name: 'Second' }));
    await jobs.start(botId, { projectRoot: world.repo, title: 'Two', brief: 'b' });
    await jobs.start(other.id, { projectRoot: world.repo, title: 'Three', brief: 'b' });
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
    expect(status(world, 'Two')).toBe('queued');
    expect(jobDetail(shown(world, 'Two'), 'queued')).toMatch(/^Queued · usage limit · starts at \d/);

    over.yet = true;
    past(world, 3 * HOUR);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    // The one that was interrupted goes first, and the rest not at the same moment.
    expect(world.jobTurns[1]).toContain('usage limit was reached');
    await aWhile();
    expect(world.jobTurns).toHaveLength(2);
    await eventually(() => { world.clock.now += LIMIT_GAP[1] / 5; expect(world.jobTurns).toHaveLength(4); });
  });

  it('keeps the rest waiting when the first to try is refused again', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, 2 * HOUR); };
    await withJob(world, 'One');
    await paused(world, 'One');
    const second = await makeSecond(world);
    await paused(world, 'Second job');
    expect(world.jobTurns).toHaveLength(2);
    past(world, 2 * HOUR);
    await eventually(() => expect(world.jobTurns).toHaveLength(3));
    await eventually(() => expect(world.state().pauses[0]?.nextAt).toBeGreaterThan(world.clock.now));
    await takeTurns(world, 4);
    expect(world.jobTurns).toHaveLength(3);
    expect(second).toBeTruthy();
  });

  it('is no matter to a bot on another provider', async () => {
    const world = await makeWorld();
    world.job = ({ meta, say }) => { if (meta.config.harness === 'claude') throw limit(world, 3 * HOUR); say('Done.'); };
    await withJob(world, 'One');
    await paused(world, 'One');
    await withJob(world, 'Elsewhere', { name: 'Pi bot', harness: 'pi', model: { provider: 'openai-codex', model: 'gpt-6' } });
    await eventually(() => expect(world.chatTurns.some((text) => text.includes('Done.'))).toBe(true));
    expect(status(world, 'One')).toBe('paused');
    expect(world.state().pauses).toMatchObject([{ account: expect.stringMatching(/^claude:/) as string }]);
  });

  it('lets jobs go one after the other also when they could only go long after the reset', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'One');
    await paused(world, 'One');
    const { jobs } = world.service as unknown as { jobs: { start(botId: string, input: object): Promise<BotJob> } };
    const { id } = await jobs.start(shown(world, 'One').botId, { projectRoot: world.repo, title: 'Two', brief: 'b' });
    await world.service.jobAction(id, 'continue');
    await paused(world, 'Two');
    const sessions = ['One', 'Two'].map((title) => world.sessionOf(shown(world, title)));
    for (const session of sessions) session.status = 'awaiting';
    past(world, 3 * HOUR);
    await eventually(() => expect(world.state().pauses).toEqual([]));
    world.job = ({ say }) => say('Done.');
    for (const session of sessions) session.status = 'idle';
    await eventually(() => expect(world.jobTurns).toHaveLength(3));
    await aWhile();
    expect(world.jobTurns).toHaveLength(3);
    await later(world, () => expect(world.jobTurns).toHaveLength(4));
  });

  it('knows whose limit it is when a session runs on the default model', async () => {
    const world = await makeWorld();
    const { ctx, limits } = world.service as unknown as {
      ctx: { deps: { settings(): { defaultModelByHarness: Record<string, object> } } }; limits: { hit(meta: object, limit: object, also: () => void): Promise<void> };
    };
    ctx.deps.settings().defaultModelByHarness = { pi: { provider: 'openai', model: 'some-model' } };
    await limits.hit({ id: 's_default', config: { harness: 'pi' } }, { resetsAt: world.clock.now + HOUR }, () => undefined);
    expect(world.state().pauses).toMatchObject([{ account: 'pi:openai' }]);
  });

  it('stops only one model when the limit is for that model', async () => {
    const world = await makeWorld();
    world.job = ({ meta, say }) => { if (meta.config.model?.model.includes('opus')) throw limit(world, 3 * HOUR, 'Opus limit'); say('Done.'); };
    await withJob(world, 'One', { model: { provider: 'anthropic', model: 'claude-opus-5-6' } });
    await paused(world, 'One');
    expect(world.state().pauses).toMatchObject([{ model: 'opus' }]);
    await withJob(world, 'Two', { name: 'Sonnet bot', model: { provider: 'anthropic', model: 'claude-sonnet-5-6' } });
    await eventually(() => expect(world.chatTurns.some((text) => text.includes('Done.'))).toBe(true));
    await aWhile();
    expect(status(world, 'One')).toBe('paused');
  });
});

/** Another bot that was already at work on the same account when the limit came. */
async function makeSecond(world: World): Promise<string> {
  const bot = await world.service.create(world.profile({ name: 'Second' }));
  const jobs = (world.service as unknown as { jobs: { start(botId: string, input: object): Promise<BotJob>; hurried: Set<string> } }).jobs;
  const job = await jobs.start(bot.id, { projectRoot: world.repo, title: 'Second job', brief: 'b' });
  await world.service.jobAction(job.id, 'continue');
  return bot.id;
}

describe('the user during a pause', () => {
  it('is always tried, and if that works everything goes on', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { if (world.jobTurns.length === 1) throw limit(world, 3 * HOUR); say('Done.'); };
    const { chat } = await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    await world.manager.send(chat, { text: 'I bought more. Go on.' });
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    expect(world.chatTurns[1]).toMatch(/Fix it[^\n]*Paused: usage limit/);
    await eventually(() => expect(world.state().pauses).toEqual([]));
    await takeTurns(world);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
  });

  it('gets an answer after the reset to what was refused, once, together with the rest of the news', async () => {
    const world = await makeWorld();
    const gone = { yet: false };
    world.job = ({ say }) => say('Finished meanwhile.');
    const { chat } = await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    world.chat = () => { if (!gone.yet) throw limit(world, HOUR); };
    await world.manager.send(chat, { text: 'How is it going?' });
    await eventually(() => expect(world.state().pauses).toHaveLength(1));
    await world.manager.send(chat, { text: 'Hello?' });
    await eventually(() => expect(world.chatTurns).toHaveLength(4));
    // And one of its jobs reports while it can't hear.
    await world.manager.send(world.sessionOf(shown(world, 'Fix it')).id, { text: 'Look once more.' });
    await eventually(() => expect(world.state().events.filter((event) => !event.quiet)).toHaveLength(3));
    await aWhile();
    expect(world.chatTurns).toHaveLength(4);
    expect(world.service.snapshot().bots[0]?.limit?.resetsAt).toBeGreaterThan(world.clock.now);
    expect(world.notify.mock.calls.filter(([, , , sound]) => sound === 'turnFailed')).toEqual([]);

    gone.yet = true;
    past(world, HOUR);
    await takeTurns(world);
    await eventually(() => expect(world.chatTurns).toHaveLength(5));
    const told = world.chatTurns[4]!;
    for (const part of ['How is it going?', 'Hello?', 'Finished meanwhile.']) expect(told.split(part)).toHaveLength(2);
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(5);
    expect(world.state().events).toEqual([]);
    expect(world.service.snapshot().bots[0]?.limit).toBeUndefined();
  });

  it('hears of its job together with what the user asked: the job goes first', async () => {
    let world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    const { chat } = await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    world.chat = () => { throw limit(world, HOUR); };
    await world.manager.send(chat, { text: 'How is it going?' });
    await eventually(() => expect(world.state().events.some(({ owed }) => owed)).toBe(true));
    past(world, HOUR);
    world = await world.restart();
    await later(world, () => expect(world.jobTurns).toHaveLength(1));
    // The clock stands still until its report is on file: here a second passes in 15 ms, and saving takes longer than that.
    await eventually(() => expect(world.state().events.some(({ text }) => text.includes('Done.'))).toBe(true));
    await later(world, () => expect(world.chatTurns).toHaveLength(1));
    expect(world.jobTurns).toHaveLength(1);
    for (const part of ['How is it going?', 'Done.']) expect(world.chatTurns[0]!.split(part)).toHaveLength(2);
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(1);
  });

  it('may start nothing through what is told again after the reset', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    world.chat = () => { throw limit(world, HOUR); };
    await world.manager.send(bot.chatSessionId!, { text: 'Please fix the header.' });
    await eventually(() => expect(world.state().events).toHaveLength(1));
    let answer: { ok: boolean; text: string } | undefined;
    world.chat = async ({ call }) => { answer = await call('start_job', { project: 'repo', title: 'Header', brief: 'b' }); };
    past(world, HOUR);
    await eventually(() => expect(answer).toMatchObject({ ok: false }));
    expect(world.service.snapshot().jobs).toEqual([]);
  });

  it('“Continue now” tries at once, and “Don’t continue” keeps it paused after the reset', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { if (world.jobTurns.length < 3) throw limit(world, 3 * HOUR); say('Done.'); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const { id } = shown(world, 'Fix it');
    expect(await world.service.jobAction(id, 'hold')).toContain('stays paused');
    expect(jobDetail(shown(world, 'Fix it'), 'paused')).toBe('Paused: usage limit · won’t continue by itself');
    past(world, 3 * HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
    expect(status(world, 'Fix it')).toBe('paused');
    // Tried, and refused: it waits again, by itself this time.
    expect(await world.service.jobAction(id, 'continue')).toBe('Continuing');
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    // Until the second refusal is saved, it still looks paused by the first, and then for a moment not at all.
    await eventually(() => expect(world.state().pauses[0]?.nextAt).toBeGreaterThan(world.clock.now));
    await paused(world, 'Fix it');
    expect(shown(world, 'Fix it').limit?.off).toBeUndefined();
    await aWhile();
    expect(world.jobTurns).toHaveLength(2);
    await world.service.jobAction(id, 'continue');
    await eventually(() => expect(world.jobTurns).toHaveLength(3));
    await eventually(() => expect(world.state().pauses).toEqual([]));
    await expect(world.service.jobAction(id, 'hold')).rejects.toThrow('not waiting');
  });

  it('“Don’t continue” also counts for its bot: that merges nothing, ends nothing and starts nothing there', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world, 'Fix it', { merge: 'auto' });
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    const job = shown(world, 'Fix it');
    await world.commit(job.worktree!.path, 'a.txt', 'a');
    world.openPr(job);
    world.job = () => { throw limit(world, HOUR); };
    await world.manager.send(job.sessionIds[0]!, { text: 'One more thing.' });
    await paused(world, 'Fix it');
    await world.service.jobAction(job.id, 'hold');
    past(world, HOUR);
    await takeTurns(world);
    const answers: { ok: boolean; text: string }[] = [];
    world.chat = async ({ call }) => {
      for (const tool of ['request_merge', 'request_merge', 'finish_job']) answers.push(await call(tool, { job: job.id, summary: 's', ...(tool === 'finish_job' ? { outcome: 'done' } : {}) }));
    };
    await world.manager.send(chat, { text: 'Status?' });
    await eventually(() => expect(answers).toHaveLength(3));
    for (const answer of answers) expect(answer).toMatchObject({ ok: false, text: expect.stringContaining('usage limit stopped it partway') as string });
    const { jobs } = world.service as unknown as { jobs: { addSession(id: string, brief: string, by: { byUser: boolean }): Promise<void> } };
    await expect(jobs.addSession(job.id, 'Review it.', { byUser: false })).rejects.toThrow('the user said it should not continue');
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.jobTurns).toHaveLength(2);
    expect(status(world, 'Fix it')).toBe('paused');
  });

  it('is not proof of anything when they only used a command that asks no model', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    world.chat = () => { throw limit(world, HOUR); };
    await world.manager.send(chat, { text: 'Hello?' });
    await eventually(() => expect(world.state().pauses).toHaveLength(1));
    world.chat = ({ ctx }) => {
      ctx.emit({ type: 'item.upsert', item: { id: 't_context', kind: 'turn', ts: Date.now(), status: 'completed', usage: { inputTokens: 0, outputTokens: 0 } } });
      return new Promise(() => undefined);
    };
    await world.manager.send(chat, { text: '/context' });
    await eventually(() => expect(world.chatTurns).toHaveLength(4));
    await aWhile();
    expect(world.state().pauses).toHaveLength(1);
  });

  it('holds the bot’s own news back until they write', async () => {
    const world = await makeWorld();
    const { botId, chat } = await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    world.chat = () => { throw limit(world, HOUR); };
    await world.manager.send(chat, { text: 'Hello?' });
    await eventually(() => expect(world.state().events).toMatchObject([{ key: expect.stringMatching(/^limited:/) as string }]));
    await world.service.limitAction(botId, 'hold');
    world.chat = () => undefined;
    past(world, HOUR);
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(3);
    expect(world.service.snapshot().bots[0]?.limit?.off).toBe(true);
    // A routine is one of the things that wait.
    expect(await world.service.keepRoutine(chat, { id: 'rt_aaaaaaaaaaaaaaa', name: 'Morning look', prompt: 'Look around.' })).toBe(true);
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(3);
    await world.manager.send(chat, { text: 'Now then.' });
    await eventually(() => expect(world.chatTurns).toHaveLength(4));
    expect(world.chatTurns[3]).toContain('Hello?');
    await eventually(() => expect(world.service.snapshot().bots[0]?.limit).toBeUndefined());
  });
});

describe('what never goes on by itself', () => {
  it('a job the user stopped or dropped', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Stopped');
    await paused(world, 'Stopped');
    const jobs = (world.service as unknown as { jobs: { start(botId: string, input: object): Promise<BotJob> } }).jobs;
    const { id } = await jobs.start(shown(world, 'Stopped').botId, { projectRoot: world.repo, title: 'Dropped', brief: 'b' });
    await world.service.jobAction(id, 'continue');
    await paused(world, 'Dropped');
    await world.service.jobAction(shown(world, 'Stopped').id, 'stop');
    await world.service.jobAction(id, 'drop');
    expect(shown(world, 'Stopped').paused).toBeUndefined();
    past(world, HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(2);
  });

  it('a job whose session was stopped by hand', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    await world.manager.stop(shown(world, 'Fix it').sessionIds[0]!);
    past(world, HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
  });

  it('a job whose session was stopped by hand, also before that is saved, until the user writes', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    await eventually(() => expect(Object.keys(shown(world, 'Fix it').seenTurns)).toHaveLength(1));
    const [session = ''] = shown(world, 'Fix it').sessionIds;
    const save = holdSaves(world, (draft) => !!draft.jobs[0]?.stopped);
    await world.manager.stop(session);
    await save.reached;
    past(world, HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
    save.release();
    await eventually(() => expect(world.state().jobs[0]).toMatchObject({ stopped: true }));
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
    world.job = ({ say }) => say('Done.');
    await world.manager.send(session, { text: 'Go on.' });
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
  });

  it.each(['its session', 'the job'])('a job where saving that you stopped %s failed, and you are told', async (what) => {
    const world = await makeWorld({ waits: { retryMs: 1500 } });
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const { id, sessionIds: [session = ''] } = shown(world, 'Fix it');
    const { store } = world.service['deps'];
    vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('EBUSY'));
    if (what === 'the job') await expect(world.service.jobAction(id, 'stop')).rejects.toThrow(/stopped, but that could not be saved: EBUSY/);
    else {
      await world.manager.stop(session);
      await vi.waitFor(async () => expect(JSON.stringify(await world.items(session))).toContain('could not be saved: EBUSY'));
    }
    past(world, HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
    // It is tried again by itself.
    await eventually(() => { expect(world.state().jobs[0]).toMatchObject({ stopped: true }); expect(world.state().jobs[0]?.paused).toBeUndefined(); });
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
  });

  it('a job stopped after it was refused or as it is carried on, which asks for nothing', async () => {
    const world = await makeWorld();
    world.job = async ({ say }) => { say('Half of it is done.'); throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    // Its bot reads this much later, so it must not say anything the user can still change.
    await eventually(() => expect(world.state().events).toHaveLength(1));
    await world.service.jobAction(shown(world, 'Fix it').id, 'stop');
    expect(world.state().events[0]?.text).toContain('usage limit stopped it partway');
    expect(world.state().events[0]?.text).not.toMatch(/the app continues it|put it on hold/);
    // And while it is being told to carry on.
    const { jobs } = world.service as unknown as { jobs: { send(): Promise<void> } };
    world.job = () => { throw limit(world, HOUR); };
    await world.manager.send(shown(world, 'Fix it').sessionIds[0]!, { text: 'Go on.' });
    await paused(world, 'Fix it');
    vi.spyOn(jobs, 'send').mockImplementation(async () => {
      await world.service.jobAction(shown(world, 'Fix it').id, 'stop');
      throw new Error('Session stopped before the message could be sent.');
    });
    past(world, HOUR);
    await eventually(() => expect(jobs.send).toHaveBeenCalled());
    await takeTurns(world);
    expect(shown(world, 'Fix it').attention).toBeUndefined();
    expect(world.jobTurns).toHaveLength(2);
  });

  describe('a job with two sessions', () => {
    type Inner = { jobs: { addSession(id: string, brief: string, by: { byUser: boolean }): Promise<void>; send(...args: unknown[]): Promise<void> } };
    /** Its second session is in the middle of a turn, and its first was just refused. */
    async function halfRefused(world: World) {
      const { jobs } = world.service as unknown as Inner;
      await withJob(world, 'Fix it');
      await eventually(() => expect(world.chatTurns).toHaveLength(2));
      const { id } = shown(world, 'Fix it');
      const second = Promise.withResolvers<void>();
      world.job = async ({ text }) => { if (text === 'Review it.') await second.promise; throw limit(world, HOUR); };
      await jobs.addSession(id, 'Review it.', { byUser: true });
      await eventually(() => expect(world.jobTurns).toHaveLength(2));
      await world.manager.send(shown(world, 'Fix it').sessionIds[0]!, { text: 'Go on.' });
      await eventually(() => expect(world.state().jobs[0]?.paused?.sessions).toHaveLength(1));
      const refuseSecond = async () => {
        second.resolve();
        await eventually(() => expect(world.state().jobs[0]?.paused?.sessions).toHaveLength(2));
        await paused(world, 'Fix it');
      };
      return { id, jobs, refuseSecond };
    }

    it('stays on hold when the other one is refused after that', async () => {
      const world = await makeWorld();
      const { id, refuseSecond } = await halfRefused(world);
      await world.service.jobAction(id, 'hold');
      await refuseSecond();
      past(world, HOUR);
      await takeTurns(world);
      expect(world.jobTurns).toHaveLength(3);
      expect(shown(world, 'Fix it').limit?.off).toBe(true);
    });

    it('does not carry on the second when the user holds it while the first is told', async () => {
      const world = await makeWorld();
      const { id, jobs, refuseSecond } = await halfRefused(world);
      await refuseSecond();
      const send = jobs.send.bind(jobs);
      vi.spyOn(jobs, 'send').mockImplementationOnce(async (...args) => { await world.service.jobAction(id, 'hold'); await send(...args); });
      world.job = ({ say }) => say('Done.');
      past(world, HOUR);
      await eventually(() => expect(world.jobTurns).toHaveLength(4));
      await takeTurns(world);
      expect(world.jobTurns).toHaveLength(4);
    });

    it('goes on when the first was stopped by hand and the second then hit the limit', async () => {
      const world = await makeWorld();
      const { jobs } = world.service as unknown as Inner;
      await withJob(world, 'Fix it');
      await eventually(() => expect(world.chatTurns).toHaveLength(2));
      const { id } = shown(world, 'Fix it');
      const second = Promise.withResolvers<void>();
      world.job = async ({ text }) => { if (text === 'Review it.') { await second.promise; throw limit(world, HOUR); } await new Promise(() => undefined); };
      await jobs.addSession(id, 'Review it.', { byUser: true });
      await eventually(() => expect(world.jobTurns).toHaveLength(2));
      const [first] = shown(world, 'Fix it').sessionIds;
      await world.manager.send(first!, { text: 'Go on.' });
      await eventually(() => expect(world.jobTurns).toHaveLength(3));
      await world.manager.stop(first!);
      // The stop is saved, and then on file. What happens after that is news of its own. `halted` can come and go
      // between two looks; `stopped` is saved with it and stays.
      await eventually(() => {
        expect(world.state().jobs[0]?.stopped).toBe(true);
        expect(world.state().jobs[0]?.halted).toBeUndefined();
      });
      second.resolve();
      await paused(world, 'Fix it');
      world.job = ({ say }) => say('Done.');
      past(world, HOUR);
      await eventually(() => expect(world.jobTurns).toHaveLength(4));
      await eventually(() => expect(shown(world, 'Fix it').paused).toBeUndefined());
    });

    it('carries on only the one whose own limit is over', async () => {
      const world = await makeWorld();
      const { refuseSecond } = await halfRefused(world);
      await refuseSecond();
      const [first, second] = [0, 1].map((index) => world.sessionOf(shown(world, 'Fix it'), index));
      second!.config.model = { provider: '', model: 'claude-opus' };
      const { limits } = world.service as unknown as { limits: { hit(meta: unknown, limit: object, also: () => void): Promise<void> } };
      await limits.hit(second, { model: 'opus', resetsAt: world.clock.now + 5 * HOUR }, () => undefined);
      world.job = ({ say }) => say('Done.');
      past(world, HOUR);
      await eventually(() => expect(world.jobTurns).toHaveLength(4));
      await takeTurns(world);
      expect(world.jobTurns).toHaveLength(4);
      expect(world.state().jobs[0]?.paused?.sessions).toEqual([second!.id]);
      expect(first!.id).not.toBe(second!.id);
      past(world, 5 * HOUR);
      await eventually(() => expect(world.jobTurns).toHaveLength(5));
    });
  });

  it('a job on hold that its bot stops first, to get around that', async () => {
    const world = await makeWorld();
    await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    world.job = () => { throw limit(world, HOUR); };
    const { id, sessionIds } = shown(world, 'Fix it');
    await world.manager.send(sessionIds[0]!, { text: 'Go on.' });
    await paused(world, 'Fix it');
    await world.service.jobAction(id, 'hold');
    past(world, HOUR);
    await takeTurns(world);
    const { jobs } = world.service as unknown as { jobs: { stop(id: string): Promise<boolean>; message(id: string, text: string, by: { byUser: boolean }): Promise<string> } };
    await jobs.stop(id);
    expect(status(world, 'Fix it')).toBe('paused');
    await expect(jobs.message(id, 'Carry on.', { byUser: false })).rejects.toThrow('the user said it should not continue');
    expect(world.jobTurns).toHaveLength(2);
    // It is still up to the user.
    world.job = ({ say }) => say('Done.');
    expect(await world.service.jobAction(id, 'continue')).toBe('Continuing');
    await eventually(() => expect(world.jobTurns).toHaveLength(3));
  });

  it('a job stopped while what its bot wrote is on its way there', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const { id } = shown(world, 'Fix it');
    const { jobs } = world.service as unknown as { jobs: { send(): Promise<void>; message(id: string, text: string, by: { byUser: boolean }): Promise<string> } };
    await jobs.message(id, 'Also fix the header.', { byUser: true });
    vi.spyOn(jobs, 'send').mockImplementation(async () => {
      await world.service.jobAction(id, 'stop');
      throw new Error('Session stopped before the message could be sent.');
    });
    past(world, HOUR);
    await eventually(() => expect(jobs.send).toHaveBeenCalled());
    await takeTurns(world);
    expect(shown(world, 'Fix it').attention).toBeUndefined();
    expect(world.jobTurns).toHaveLength(1);
  });

  it('a job that waits for an answer', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const session = world.sessionOf(shown(world, 'Fix it'));
    session.status = 'awaiting';
    past(world, HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
    expect(status(world, 'Fix it')).toBe('needs-you');
    session.status = 'idle';
    await takeTurns(world);
    await eventually(() => expect(world.jobTurns.length).toBeGreaterThan(1));
  });

  it('a job that needs something else from the user first', async () => {
    const world = await makeWorld();
    world.job = () => { throw limit(world, HOUR); };
    await withJob(world, 'Fix it');
    await paused(world, 'Fix it');
    const { ctx } = world.service as unknown as { ctx: { editJob(id: string, edit: (job: BotJob) => void): Promise<void> } };
    const { id } = shown(world, 'Fix it');
    await ctx.editJob(id, (job) => { job.attention = { kind: 'limit', text: 'Its checks failed 3 times in a row.', at: world.clock.now }; });
    past(world, HOUR);
    await takeTurns(world);
    expect(world.jobTurns).toHaveLength(1);
    await expect(world.service.jobAction(id, 'continue')).rejects.toThrow('something else from you');
    expect(status(world, 'Fix it')).toBe('needs-you');
  });

  it('a merge: nothing of a paused job is merged, and going on approves none', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world, 'Fix it', { merge: 'auto' });
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    const job = shown(world, 'Fix it');
    await world.commit(job.worktree!.path, 'a.txt', 'a');
    world.openPr(job);
    world.job = () => { throw limit(world, HOUR); };
    await world.manager.send(job.sessionIds[0]!, { text: 'One more thing.' });
    await paused(world, 'Fix it');
    let answer: { ok: boolean; text: string } | undefined;
    world.chat = async ({ call }) => { answer ??= await call('request_merge', { job: job.id, summary: 's' }); };
    // The model answers the bot, so the job would go on at once. Not before this is over.
    await world.manager.send(chat, { text: 'Status?' });
    await eventually(() => expect(answer).toMatchObject({ ok: false, text: expect.stringMatching(/still working|stopped it partway/) as string }));
    await aWhile();
    expect(world.github.merge).not.toHaveBeenCalled();
  });
});

/** Stops this job on a disk that is busy just then, so that the stop is not on file yet. */
async function stopUnsaved(world: World, id: string): Promise<void> {
  const { store } = world.service['deps'];
  const update = store.update.bind(store);
  let failed = false;
  vi.spyOn(store, 'update').mockImplementation(async (change) => {
    if (!failed) {
      const draft = structuredClone(store.current) as BotState;
      change(draft);
      if (draft.jobs.some((job) => job.id === id && job.stopped)) {
        failed = true;
        throw new Error('EBUSY');
      }
    }
    return update(change);
  });
  await expect(world.service.jobAction(id, 'stop')).rejects.toThrow(/stopped, but that could not be saved: EBUSY/);
}

describe('a stop that could not be saved at once', () => {
  const RETRY = 1000;
  const waiting = (world: World) => world.service['jobs']['unsavedStops'].size;
  /** Until the stop is on file, and longer than it takes to be tried again. */
  const pastRetry = async (world: World) => {
    await new Promise((resolve) => setTimeout(resolve, RETRY + 100));
    await eventually(() => expect(waiting(world)).toBe(0));
    await world.service['deps'].store.flush();
  };
  /** A job that has reported, and whose bot has heard of it. */
  const reported = async (retryMs = RETRY) => {
    const world = await makeWorld({ waits: { retryMs } });
    const made = await withJob(world, 'Fix it');
    await eventually(() => expect(world.chatTurns.some((text) => text.includes('finished a turn'))).toBe(true));
    await eventually(() => expect(world.state().events).toHaveLength(0));
    return { world, ...made };
  };

  it('does not take back that the user lets the job merge after it', async () => {
    const { world, job } = await reported();
    await stopUnsaved(world, job.id);
    await world.service.jobAction(job.id, 'merge');
    await pastRetry(world);
    expect(world.state().jobs[0]).toMatchObject({ stopped: true, mayMerge: true });
  });

  it('does not take back that the user tells its bot to merge it after it', async () => {
    const { world, chat, job } = await reported();
    world.openPr(job, { checks: 'running' });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Merge it')) answers.push((await call('request_merge', { job: job.id, summary: 'Fixes it' })).text); };
    await stopUnsaved(world, job.id);
    await world.manager.send(chat, { text: 'Merge it' });
    await eventually(() => expect(answers).toHaveLength(1));
    await pastRetry(world);
    expect(world.state().jobs[0]).toMatchObject({ stopped: true, mayMerge: true });
  });

  it('does not take back that the user has the job try again after it', async () => {
    const world = await makeWorld({ waits: { retryMs: RETRY } });
    const { botId } = await withJob(world, 'First');
    world.jobRefuses = () => 'Signed out.';
    const { id } = await world.service['jobs'].start(botId, { projectRoot: world.repo, title: 'Second', brief: 'Do the second' });
    await eventually(() => expect(shown(world, 'Second').attention?.text).toContain('Signed out.'));
    delete world.jobRefuses;
    await stopUnsaved(world, id);
    await world.service.jobAction(id, 'start');
    await eventually(() => expect(world.jobTurns.at(-1)).toContain('Do the second'));
    await pastRetry(world);
    expect(shown(world, 'Second').attention).toBeUndefined();
    expect(shown(world, 'Second').stopped).toBeUndefined();
  });

  it('does not call for the user while a session they added after it is at work', async () => {
    const { world, chat, job } = await reported();
    const work = Promise.withResolvers<void>();
    world.job = async ({ say }) => { await work.promise; say('Reviewed.'); };
    world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) expect(await call('add_session', { job: job.id, brief: 'Review it' })).toMatchObject({ ok: true }); };
    await stopUnsaved(world, job.id);
    await world.manager.send(chat, { text: 'Get it reviewed' });
    await eventually(() => expect(world.jobTurns.at(-1)).toContain('Review it'));
    await pastRetry(world);
    const now = { status: status(world, 'Fix it'), attention: shown(world, 'Fix it').attention };
    work.resolve();
    expect(now).toEqual({ status: 'working', attention: undefined });
  });

  it.each(['through its bot', 'in its own session'])('goes on when the user writes to it %s before that', async (where) => {
    const { world, chat, job } = await reported(60_000);
    world.chat = async ({ text, call }) => { if (text.endsWith('Go on')) await call('message_job', { job: job.id, text: 'Go on' }); };
    await stopUnsaved(world, job.id);
    await eventually(() => expect(waiting(world)).toBe(1));
    await world.manager.send(where === 'through its bot' ? chat : job.sessionIds[0]!, { text: 'Go on' });
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    expect(world.jobTurns[1]).toContain('Go on');
    await eventually(() => { expect(waiting(world)).toBe(0); expect(world.state().jobs[0]?.stopped).toBeUndefined(); expect(world.state().jobs[0]?.halted).toBeUndefined(); });
  });

  it.each([['when it is tried again', RETRY], ['on closing', 60_000]])('is forgotten %s if its job is gone', async (when, retryMs) => {
    const { world, botId, job } = await reported(retryMs);
    await stopUnsaved(world, job.id);
    await world.service.jobAction(job.id, 'drop');
    await world.service.remove(botId);
    expect(world.state().jobs).toEqual([]);
    if (when === 'on closing') {
      expect(waiting(world)).toBe(1);
      let closing: Promise<void> | undefined;
      expect(() => { closing = world.service.close(); }).not.toThrow();
      await closing;
    } else await pastRetry(world);
  });
});

describe('the bot during a pause', () => {
  it('with updates off, its jobs go on by themselves and its own news waits for the user', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { if (world.jobTurns.length === 1) throw limit(world, HOUR); say('Done.'); };
    await withJob(world, 'Fix it', { proactivity: 'off' });
    await paused(world, 'Fix it');
    past(world, HOUR);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(1);
  });

  it('with updates off, still answers what the user wrote', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile({ proactivity: 'off' }));
    world.chat = () => { if (world.chatTurns.length === 1) throw limit(world, HOUR); };
    await world.manager.send(bot.chatSessionId!, { text: 'What is open?' });
    await eventually(() => expect(world.state().events).toHaveLength(1));
    past(world, HOUR);
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    expect(world.chatTurns[1]).toContain('What is open?');
  });

  it('keeps a routine that comes due, once, however often it does', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    world.chat = () => { if (world.chatTurns.length === 1) throw limit(world, HOUR); };
    const routine = { id: 'rt_aaaaaaaaaaaaaaa', name: 'Morning look', prompt: 'Look at the open pull requests.' };
    expect(await world.service.keepRoutine(bot.chatSessionId!, routine)).toBe(false);
    await world.manager.deliverRoutine(bot.chatSessionId!, routine, 'now');
    await eventually(() => expect(world.state().events).toHaveLength(1));
    expect(await world.service.keepRoutine(bot.chatSessionId!, routine)).toBe(true);
    expect(await world.service.keepRoutine(bot.chatSessionId!, routine)).toBe(true);
    past(world, HOUR);
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    expect(world.chatTurns[1]!.split('Look at the open pull requests.')).toHaveLength(2);
    await takeTurns(world);
    expect(world.chatTurns).toHaveLength(2);
  });
});
