/** What a job still had running in the background when Vocs Code closed (spec 2026-12-26, B-30). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobDetail, jobStatus } from '../src/shared/bots';
import type { OngoingItem } from '../src/shared/ongoing';
import type { BotWaits } from '../src/main/bots/context';
import { BotStore } from '../src/main/bots/store';
import { SessionManager } from '../src/main/session-manager';
import { closeWorlds, makeWorld, withJob, type Turn, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const soon = { timeout: 10_000, interval: 15 };
const quiet = () => new Promise((resolve) => setTimeout(resolve, 200));
const TITLE = 'Fix the flicker';

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

/** A command that has run for so long that its bot was told about the turn without waiting for it. */
const command = (label = 'npm run test:all'): OngoingItem => ({ id: `task:${label}`, kind: 'task', label, detail: 'local_bash', startedAt: Date.now() - 10 * 60_000 });
const subagent = (label = 'Review the diff'): OngoingItem => ({ id: `subagent:${label}`, kind: 'subagent', label, startedAt: Date.now() - 1000 });
const runs = ({ ctx }: Pick<Turn, 'ctx'>, ...items: OngoingItem[]) => ctx.emit({ type: 'ongoing', source: 'tasks', items });

/** The app is gone from one moment to the next: the disk stays as it is right now. */
async function crash(world: World): Promise<World> {
  const data = path.join(world.dir, 'data');
  // A file that is just being written is gone again a moment later.
  await vi.waitFor(() => fs.cp(data, `${data}-kept`, { recursive: true, filter: (from) => !from.endsWith('.tmp') }), soon);
  await world.close();
  await fs.rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  await fs.rename(`${data}-kept`, data);
  return makeWorld({ dir: world.dir, files: world.prs, clock: world.clock });
}
const leave = { 'closes normally': (world: World) => world.restart(), crashes: crash };
type Way = keyof typeof leave;
const ways = Object.keys(leave) as Way[];

const heardAll = async (world: World, chat: string) => {
  await vi.waitFor(() => { expect(world.chatTurns.length).toBeGreaterThan(1); expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); }, soon);
};
/** A job whose turn is over and reported, with this still going on. */
async function leftBehind(profile = {}, items: OngoingItem | OngoingItem[] = command(), waits: Partial<BotWaits> = {}) {
  const world = await makeWorld({ waits });
  let turn: Turn | undefined;
  world.job = (now) => { turn = now; runs(now, ...[items].flat()); now.say('Tests are running.'); };
  const { chat, job } = await withJob(world, TITLE, profile);
  await vi.waitFor(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1), soon);
  if (!('proactivity' in profile) && !('harness' in profile)) await heardAll(world, chat);
  return { world, chat, session: job.sessionIds[0]!, job, turn: turn! };
}
const statusOf = (world: World) => {
  const job = world.jobOf(TITLE);
  const sessions = job.sessionIds.map((id) => world.manager.get(id)!);
  const status = jobStatus(job, sessions);
  return { status, detail: jobDetail(job, status, sessions) };
};

describe('B-30: work in the background when Vocs Code closed', () => {
  it.each(ways)('tells the bot once what was still running after a turn it had heard about, when the app %s', async (way) => {
    const { world, chat } = await leftBehind();
    const again = await leave[way](world);
    await vi.waitFor(() => expect(again.chatTurns).toHaveLength(1), soon);
    expect(again.chatTurns[0]).toMatch(/^Updates from Vocs Code\./);
    expect(again.chatTurns[0]).toContain('npm run test:all');
    expect(again.chatTurns[0]).toContain('may not have finished');
    expect(again.chatTurns[0]).toContain('Message the job');
    expect(again.chatTurns[0], 'it can’t know that').not.toMatch(/\b(?:died|killed|failed|was stopped)\b/);
    expect(again.jobTurns, 'nothing starts by itself').toEqual([]);
    await vi.waitFor(() => { expect(again.manager.get(chat)?.status).toBe('idle'); expect(again.state().events).toEqual([]); }, soon);

    const third = await leave[way](again);
    await quiet();
    expect(third.chatTurns, 'and never again').toEqual([]);
  });

  it.each(ways)('says it with the report of a turn the bot had not heard about yet, when the app %s', async (way) => {
    const world = await makeWorld();
    world.job = (turn) => {
      // Exercise the ID tie-break deterministically, even across a millisecond boundary.
      const review = subagent();
      runs(turn, review, { ...subagent('Check the tests'), startedAt: review.startedAt });
      turn.say('Two helpers are on it.');
    };
    const { chat, job } = await withJob(world);
    await vi.waitFor(async () => { expect((await world.items(job.sessionIds[0]!)).some((item) => item.kind === 'turn')).toBe(true); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    await vi.waitFor(() => expect(Object.values(world.jobOf(TITLE).background ?? {})).toHaveLength(1), soon);
    const again = await leave[way](world);
    await vi.waitFor(() => expect(again.chatTurns).toHaveLength(1), soon);
    await quiet();
    expect(again.chatTurns).toHaveLength(1);
    expect(again.chatTurns[0]).toMatch(/finished a turn\.[^]*Check the tests, Review the diff[^]*may not have finished[^]*Two helpers are on it\./);
  });

  it.each(ways)('says it with a turn that was cut off, too, and has the job look first, when the app %s', async (way) => {
    const world = await makeWorld();
    world.job = (turn) => { runs(turn, command()); turn.say('Half done.'); return new Promise<void>(() => undefined); };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.manager.get(chat)?.status).toBe('idle'); expect(Object.values(world.jobOf(TITLE).background ?? {})).toHaveLength(1); }, soon);
    const again = await leave[way](world);
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toMatch(/closed while its session was working[^]*npm run test:all[^]*may not have finished[^]*Half done\./), soon);
    await quiet();
    expect(again.chatTurns, 'both in one').toHaveLength(1);
    expect(again.jobTurns, 'nothing starts by itself').toEqual([]);
    await vi.waitFor(() => { expect(again.manager.get(chat)?.status).toBe('idle'); expect(again.state().events).toEqual([]); }, soon);

    const third = await leave[way](again);
    await quiet();
    expect(third.chatTurns, 'and never again').toEqual([]);
    await third.manager.send(job.sessionIds[0]!, { text: 'Go on' });
    await vi.waitFor(() => expect(third.jobTurns).toHaveLength(1), soon);
    expect(third.jobTurns[0]).toMatch(/npm run test:all[^]*check what is already done and whether it is still running[^]*Go on$/);
  });

  it('has the agent look before it starts anything again, once, whoever writes to it', async () => {
    for (const who of ['the bot', 'the user']) {
      const { world, chat, session } = await leftBehind();
      const again = await world.restart();
      again.job = ({ say }) => say('It had finished.');
      if (who === 'the bot') {
        again.chat = async ({ text, call }) => { if (text.includes('may not have finished')) await call('message_job', { job: again.jobOf(TITLE).id, text: 'Carry on, please.' }); };
      }
      await vi.waitFor(() => { expect(again.chatTurns.length).toBeGreaterThan(0); expect(again.manager.get(chat)?.status).toBe('idle'); }, soon);
      if (who === 'the user') await again.manager.send(session, { text: 'Carry on, please.' });
      await vi.waitFor(() => expect(again.jobTurns).toHaveLength(1), soon);
      expect(again.jobTurns[0], who).toMatch(/npm run test:all[^]*check what is already done[^]*still running[^]*Carry on, please\.$/);
      if (who === 'the user') expect((await again.items(session)).findLast((item) => item.kind === 'user'), 'the transcript keeps what they typed').toMatchObject({ text: 'Carry on, please.' });
      await vi.waitFor(() => expect(again.manager.get(session)?.status).toBe('idle'), soon);
      await again.manager.send(session, { text: 'And now?' });
      await vi.waitFor(() => expect(again.jobTurns.at(-1)).toBe('And now?'), soon);
    }
  });

  it.each(ways)('says nothing when you had stopped the job, when the app %s', async (way) => {
    const { world, job } = await leftBehind();
    await world.service.jobAction(job.id, 'stop');
    const again = await leave[way](world);
    await quiet();
    expect(again.chatTurns).toEqual([]);
    expect(again.jobTurns).toEqual([]);
  });

  it('says nothing when you had interrupted its session, even if its harness kept that running', async () => {
    const { world, session } = await leftBehind();
    await world.manager.interrupt(session);
    await quiet();
    expect(world.manager.get(session)?.ongoing, 'it did').toHaveLength(1);
    const again = await crash(world);
    await quiet();
    expect(again.chatTurns).toEqual([]);
  });

  it('counts it again once a job you had interrupted is back at work', async () => {
    const { world, session, turn } = await leftBehind();
    await world.manager.interrupt(session);
    await vi.waitFor(() => expect(world.jobOf(TITLE).background).toBeUndefined(), soon);
    world.job = ({ say }) => { runs(turn, command()); say('Still waiting for the tests.'); };
    await world.manager.send(session, { text: 'Go on after all' });
    await vi.waitFor(() => { expect(world.jobTurns).toHaveLength(2); expect(world.jobOf(TITLE).background?.[session]).toHaveLength(1); }, soon);
    const again = await crash(world);
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('may not have finished'), soon);
  });

  it.each(ways)('says nothing about work that ended before the app did, when it %s', async (way) => {
    const { world, turn } = await leftBehind();
    runs(turn);
    await vi.waitFor(() => expect(world.jobOf(TITLE).background).toBeUndefined(), soon);
    const again = await leave[way](world);
    await quiet();
    expect(again.chatTurns).toEqual([]);
  });

  it('names only what was still running', async () => {
    const { world, turn } = await leftBehind({}, [command(), command('npm run dev')]);
    runs(turn, command('npm run dev'));
    await vi.waitFor(() => expect(Object.values(world.jobOf(TITLE).background ?? {})[0]).toHaveLength(1), soon);
    const again = await crash(world);
    await vi.waitFor(() => expect(again.chatTurns).toHaveLength(1), soon);
    expect(again.chatTurns[0]).toContain('npm run dev');
    expect(again.chatTurns[0]).not.toContain('npm run test:all');
  });

  it('still knows of it when Windows ended the agent before the app', async () => {
    const { world, turn } = await leftBehind();
    world.service.systemEnding();
    turn.ctx.emit({ type: 'status', status: 'stopped' });
    await vi.waitFor(() => expect(world.manager.get(turn.meta.id)?.ongoing).toBeUndefined(), soon);
    const again = await crash(world);
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('may not have finished'), soon);
  });

  it('keeps up with what starts after Windows asked to shut down, in case that is called off', async () => {
    const { world, turn } = await leftBehind();
    world.service.systemEnding();
    runs(turn, command(), command('npm run dev'));
    // And its agent is ended in the same breath.
    turn.ctx.emit({ type: 'status', status: 'stopped' });
    await vi.waitFor(() => expect(Object.values(world.jobOf(TITLE).background ?? {})[0]).toHaveLength(2), soon);
    expect(world.manager.get(turn.meta.id)?.ongoing).toBeUndefined();
    const again = await crash(world);
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('npm run dev'), soon);
  });

  it('has the agent look first even if you write to it before the app has caught up', async () => {
    const { world, session } = await leftBehind();
    let open = () => undefined as void;
    const held = new Promise<void>((resolve) => { open = resolve; });
    const read = SessionManager.prototype.transcript;
    vi.spyOn(SessionManager.prototype, 'transcript').mockImplementation(async function (this: SessionManager, id) { await held; return read.call(this, id); });
    const again = await world.restart();
    try {
      await again.manager.send(session, { text: 'Carry on, please.' });
      await vi.waitFor(() => expect(again.jobTurns[0]).toMatch(/npm run test:all[^]*check what is already done[^]*Carry on, please\.$/), soon);
    } finally { open(); }
  });

  it('has it look first again when its harness refused the message that said so', async () => {
    const { world, session } = await leftBehind();
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobOf(TITLE).cutOff).toBeDefined(), soon);
    again.promptRefuses = ({ bot }) => bot?.role === 'job' ? 'No API key' : undefined;
    await again.manager.send(session, { text: 'Carry on' }).catch(() => undefined);
    await vi.waitFor(() => expect(again.manager.get(session)?.status).toBe('idle'), soon);
    await quiet();
    expect(again.jobTurns).toEqual([]);
    again.promptRefuses = undefined;
    await again.manager.send(session, { text: 'Now carry on' });
    await vi.waitFor(() => expect(again.jobTurns[0]).toMatch(/check what is already done[^]*Now carry on$/), soon);
    await vi.waitFor(() => expect(again.jobOf(TITLE).cutOff).toBeUndefined(), soon);
  });

  it('has it look first again when you cut in on the turn that was to do so', async () => {
    const { world, session } = await leftBehind();
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobOf(TITLE).cutOff).toBeDefined(), soon);
    again.job = () => new Promise<void>(() => undefined);
    await again.manager.send(session, { text: 'Carry on' });
    await vi.waitFor(() => expect(again.jobTurns).toHaveLength(1), soon);
    await again.manager.interrupt(session);
    await vi.waitFor(() => expect(again.manager.get(session)?.status).toBe('idle'), soon);
    again.job = ({ say }) => say('It had finished.');
    await again.manager.send(session, { text: 'This way instead' });
    await vi.waitFor(() => expect(again.jobTurns[1]).toMatch(/check what is already done[^]*This way instead$/), soon);
  });

  it('tells a new session of that job as well, since it goes first', async () => {
    const { world, job } = await leftBehind();
    const again = await world.restart();
    again.chat = async ({ text, call }) => { if (text.includes('may not have finished')) await call('add_session', { job: job.id, brief: 'Review it' }); };
    await vi.waitFor(() => expect(again.jobTurns[0]).toMatch(/npm run test:all[^]*check what is already done[^]*Review it$/), soon);
  });

  it.each([['a moment later', 10], ['on closing, if that comes first', 60_000]])('saves what could not be saved at once %s', async (_when, retryMs) => {
    const { world, turn } = await leftBehind({}, command(), { retryMs });
    const update = vi.spyOn(BotStore.prototype, 'update').mockRejectedValueOnce(new Error('The disk is full'));
    runs(turn, command('npm run dev'));
    await vi.waitFor(() => expect(update).toHaveBeenCalled(), soon);
    await quiet();
    const again = await world.restart();
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('npm run dev'), soon);
    expect(again.chatTurns.join('\n')).not.toContain('npm run test:all');
  });

  it('has the job look first whichever of its sessions left something running', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await heardAll(world, chat);
    world.job = (turn) => { runs(turn, command()); turn.say('Reviewing.'); };
    world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) await call('add_session', { job: job.id, brief: 'Review it' }); };
    await world.manager.send(chat, { text: 'Get it reviewed' });
    await vi.waitFor(() => { const { sessionIds, background } = world.jobOf(TITLE); expect(background?.[sessionIds[1]!]).toHaveLength(1); }, soon);
    const again = await crash(world);
    again.job = ({ say }) => say('It had finished.');
    again.chat = async ({ text, call }) => { if (text.includes('may not have finished')) await call('message_job', { job: job.id, text: 'Carry on, please.' }); };
    await vi.waitFor(() => expect(again.jobTurns.at(-1)).toMatch(/npm run test:all[^]*check what is already done[^]*Carry on, please\.$/), soon);
  });
});

describe('B-30: a bot whose conversation the app may not prompt', () => {
  it('leaves a job that lost sight of its background work with you', async () => {
    const { world, chat } = await leftBehind({ harness: 'antigravity' });
    const again = await leave['closes normally'](world);
    await vi.waitFor(() => expect(statusOf(again)).toMatchObject({ status: 'needs-you', detail: expect.stringContaining('npm run test:all') }), soon);
    expect(again.notify).toHaveBeenCalledWith(chat, 'Desktop Dev', expect.stringContaining(TITLE), expect.anything());
  });
});

describe('B-30: a bot whose updates are off', () => {
  const off = { proactivity: 'off' as const };

  it.each(ways)('leaves a job that lost sight of its background work with you until it works again, when the app %s', async (way) => {
    const { world, chat, session } = await leftBehind(off);
    expect(statusOf(world).status).toBe('background');
    const again = await leave[way](world);
    await vi.waitFor(() => expect(statusOf(again)).toMatchObject({ status: 'needs-you', detail: expect.stringContaining('npm run test:all') }), soon);
    expect(again.notify).toHaveBeenCalledWith(chat, 'Desktop Dev', expect.stringContaining(TITLE), expect.anything());
    await quiet();
    expect(again.chatTurns, 'it says nothing by itself').toEqual([]);

    const third = await leave[way](again);
    await quiet();
    expect(statusOf(third).status, 'it still needs you after another restart').toBe('needs-you');
    expect(third.notify, 'without saying so again').not.toHaveBeenCalled();
    third.job = ({ say }) => say('It had finished.');
    await third.manager.send(session, { text: 'Carry on' });
    await vi.waitFor(() => { expect(third.jobTurns).toHaveLength(1); expect(statusOf(third).status).toBe('idle'); }, soon);
  });

  it('does so for a turn that was cut off as well, and tells the bot once you write to it', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { say('Half done.'); return new Promise<void>(() => undefined); };
    const { chat } = await withJob(world, TITLE, off);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const again = await crash(world);
    await vi.waitFor(() => expect(statusOf(again).status).toBe('needs-you'), soon);
    await again.manager.send(chat, { text: 'Where are we?' });
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toMatch(/closed while its session was working[^]*Where are we\?$/), soon);
  });

  it('leaves it with you when you switch them off before the bot heard of it', async () => {
    const { world, chat } = await leftBehind();
    const again = await crash(world);
    await vi.waitFor(() => { expect(again.jobOf(TITLE).cutOff).toBeDefined(); expect(again.manager.get(chat)?.status).toBe('idle'); }, soon);
    // With the bot, or already read by it.
    expect(['deciding', 'idle']).toContain(statusOf(again).status);
    await again.service.update(again.jobOf(TITLE).botId, again.profile(off));
    expect(statusOf(again).status).toBe('needs-you');
  });

  it('leaves alone a job you had stopped, and one with nothing going on', async () => {
    const { world, job } = await leftBehind(off);
    await world.service.jobAction(job.id, 'stop');
    const again = await crash(world);
    await quiet();
    expect(statusOf(again).status).toBe('idle');
  });

  it('still sends what waited for the job', async () => {
    const world = await makeWorld();
    world.job = (turn) => { runs(turn, command()); turn.say('Half done.'); return new Promise<void>(() => undefined); };
    world.chat = async ({ text, call }) => { if (text.endsWith('Tell it more')) await call('message_job', { job: world.jobOf(TITLE).id, text: 'One more thing', mode: 'queue' }); };
    const { chat } = await withJob(world, TITLE, off);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Tell it more' });
    await vi.waitFor(() => expect(world.jobOf(TITLE).outbox).toHaveLength(1), soon);
    const again = await crash(world);
    await vi.waitFor(() => expect(again.jobTurns.at(-1)).toMatch(/npm run test:all[^]*One more thing$/), soon);
    await vi.waitFor(() => expect(statusOf(again).status).toBe('idle'), soon);
  });
});
