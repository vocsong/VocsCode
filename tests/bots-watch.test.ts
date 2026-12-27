/** What the app shows of a job that runs on in the background, and when it tells a bot that one stands still (B-33 to B-36). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { background, jobDetail, jobPhase, jobStatus, MAX_AUTO_TURNS, span, type BotProfile } from '../src/shared/bots';
import type { OngoingItem } from '../src/shared/ongoing';
import { STALL } from '../src/main/bots/watch';
import { closeWorlds, eventually, makeWorld, withJob, type Turn, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const MINUTE = 60_000;
const TITLE = 'Fix the flicker';
const NOTICED = 'The app noticed this by itself';
/** Long enough for a wake that was going to come. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 150));

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

const command = (label: string, minutes = 10): OngoingItem => ({ id: `task:${label}`, kind: 'task', label, detail: 'local_bash', startedAt: Date.now() - minutes * MINUTE });
const helper = (label = 'Review the diff'): OngoingItem => ({ id: `subagent:${label}`, kind: 'subagent', label, startedAt: Date.now() - MINUTE });
const runs = ({ ctx }: Pick<Turn, 'ctx'>, ...items: OngoingItem[]) => ctx.emit({ type: 'ongoing', source: 'tasks', items });
/** Only `pass` looks, so each test decides when time goes by. */
const open = (over: Parameters<typeof makeWorld>[0] = {}) => makeWorld({ ...over, waits: { pollMs: 10_000_000 } });
const look = (world: World) => { (Reflect.get(world.service, 'jobs') as { poll(): void }).poll(); };
/** Time goes by while the app runs, with a look every few minutes. `each` happens before every look. */
async function pass(world: World, ms: number, each: () => void = () => undefined): Promise<void> {
  look(world);
  for (let gone = 0; gone < ms;) {
    const step = Math.min(4 * MINUTE, ms - gone);
    gone += step;
    world.clock.now += step;
    each();
    look(world);
  }
  await quiet();
}
const noticed = (world: World) => world.chatTurns.filter((text) => text.includes(NOTICED));
const shown = (world: World) => {
  const job = world.jobOf(TITLE);
  const sessions = job.sessionIds.map((id) => world.manager.get(id)!);
  const status = jobStatus(job, sessions);
  return { status, word: jobPhase(job, status, sessions), detail: jobDetail(job, status, sessions) };
};
/** The bot has heard everything so far and is free. */
const heard = (world: World, chat: string) => eventually(() => { expect(world.chatTurns.length).toBeGreaterThan(1); expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); });

/** A job whose turn is over and told, with these still going on. */
async function left(items: OngoingItem[], profile: Partial<BotProfile> = {}) {
  const world = await open();
  let turn: Turn | undefined;
  world.job = (now) => { turn = now; runs(now, ...items); now.say('Under way.'); };
  const { chat, job } = await withJob(world, TITLE, profile);
  await eventually(() => expect(world.manager.get(job.sessionIds[0]!)?.status).toBe('idle'));
  if (items.every((item) => item.detail === 'local_bash')) {
    await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1));
    if (profile.proactivity !== 'off') await heard(world, chat);
  }
  return { world, chat, job, session: job.sessionIds[0]!, turn: turn! };
}
/** A job in the middle of a turn that never ends. */
async function hanging(profile: Partial<BotProfile> = {}) {
  const world = await open();
  let turn: Turn | undefined;
  world.job = (now) => { turn = now; now.say('Looking.'); return new Promise<void>(() => undefined); };
  const { chat, job } = await withJob(world, TITLE, profile);
  await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
  return { world, chat, job, session: job.sessionIds[0]!, turn: turn! };
}

describe('B-33: what a job shows', () => {
  it('says that a long command runs on, for how long and which, and still lets everything else go ahead', async () => {
    const { world, job, chat } = await left([command('Draw 80 picture sheets', 25)]);
    expect(shown(world)).toMatchObject({ status: 'background', word: 'In background · 25m', detail: expect.stringMatching(/^Working in the background · 25m · Draw 80 picture sheets · last activity /) });
    // It holds no place, and neither messages nor finishing wait for it.
    expect(world.service.isJobWorking(job.id)).toBe(false);
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Tell it')) expect((await call('message_job', { job: job.id, text: 'One more thing' })).text).toContain('Sent.');
      if (text.endsWith('Close it')) expect((await call('finish_job', { job: job.id, outcome: 'done', summary: 'Enough.' })).ok).toBe(true);
    };
    await world.manager.send(chat, { text: 'Tell it' });
    await eventually(() => expect(world.jobTurns).toContain('One more thing'));
    await eventually(() => { expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); });
    await world.manager.send(chat, { text: 'Close it' });
    await eventually(() => expect(world.jobOf(TITLE).ended).toBeDefined());
  });

  it('leaves all three places free while three dev servers run', async () => {
    const world = await open();
    world.job = (turn) => { runs(turn, command('npm run dev')); turn.say('It is up.'); };
    const titles = ['One', 'Two', 'Three', 'Four'];
    world.chat = async ({ text, call }) => { if (text.endsWith('Go')) for (const title of titles) await call('start_job', { project: 'repo', title, brief: title }); };
    const bot = await world.service.create(world.profile());
    await world.manager.send(bot.chatSessionId!, { text: 'Go' });
    await eventually(() => expect([...world.jobTurns].sort()).toEqual([...titles].sort()));
  });

  it('says who has to act once nothing runs', async () => {
    const world = await open();
    let answer = () => {};
    world.chat = ({ text }) => text.startsWith('Updates') ? new Promise<void>((resolve) => { answer = resolve; }) : undefined;
    const { chat, session } = { ...await withJob(world, TITLE), session: '' };
    await eventually(() => expect(world.chatTurns).toHaveLength(2));
    expect(shown(world)).toMatchObject({ status: 'deciding', detail: expect.stringContaining('The bot decides what comes next') });
    answer();
    await heard(world, chat);
    expect(shown(world)).toMatchObject({ status: 'idle', detail: expect.stringMatching(/^Nothing is running\. Write to the bot to carry on\. · last activity just now/) });
    await world.service.jobAction(world.jobOf(TITLE).id, 'stop');
    expect(shown(world).detail).toMatch(/^Stopped\. Write to the bot to carry on\./);
    expect(session).toBe('');
  });

  it('says that a bot whose updates are off reads the report when you write', async () => {
    const world = await open();
    await withJob(world, TITLE, { proactivity: 'off' });
    await eventually(() => expect(shown(world)).toMatchObject({ status: 'idle', detail: expect.stringContaining('The bot reads the last report when you write to it.') }));
  });

  it('knows when something last happened, from the session, its processes and an earlier run', async () => {
    const { world, session } = await left([command('npm run build')]);
    const at = world.jobOf(TITLE).live!.activeAt!;
    expect(world.clock.now - at).toBeLessThan(MINUTE);
    await pass(world, 12 * MINUTE);
    expect(world.jobOf(TITLE).live!.activeAt, 'time alone is no activity').toBe(at);
    world.signs.set(session, world.clock.now);
    look(world);
    expect(world.jobOf(TITLE).live!.activeAt).toBe(world.clock.now);
    const again = await world.restart();
    await eventually(() => expect(again.jobOf(TITLE).live?.activeAt).toBeGreaterThan(0));
    expect(again.jobOf(TITLE).live!.activeAt!, 'what was said last, not the restart').toBeLessThanOrEqual(at + MINUTE);
  });

  it('names times in words', () => {
    expect([59_000, MINUTE, 65 * MINUTE, 120 * MINUTE, 49 * 60 * MINUTE].map(span)).toEqual(['', '1m', '1h 5m', '2h', '2d']);
    expect(background([{ status: 'idle', ongoing: [helper(), { ...helper(), kind: 'hook' }] }])).toHaveLength(1);
  });
});

describe('B-34: a job that stands still', () => {
  it('has its bot told once when background work is over and no turn follows', async () => {
    const { world, turn } = await left([command('Draw 80 picture sheets')]);
    runs(turn);
    await pass(world, STALL.followMs - MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 2 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toMatch(/running in the background and is over, or gone: Draw 80 picture sheets/);
    expect(noticed(world)[0], 'it can’t know that').not.toMatch(/\b(?:dead|died|killed|crashed)\b/);
    await pass(world, 5 * STALL.idleMs);
    expect(noticed(world), 'nor for being idle since').toHaveLength(1);
    expect(shown(world).detail).toContain('What it had in the background is over, and it did not go on.');
  });

  it('says nothing when the agent goes on from its background work by itself', async () => {
    const { world, turn, session } = await left([command('npm run build')]);
    runs(turn);
    turn.ctx.emit({ type: 'status', status: 'running' });
    await pass(world, STALL.followMs + MINUTE);
    expect(noticed(world)).toEqual([]);
    expect(world.manager.get(session)?.status).toBe('running');
    // Nor once that turn is over: it did follow.
    turn.ctx.emit({ type: 'item.upsert', item: { id: 'after', kind: 'turn', ts: Date.now(), status: 'completed' } });
    turn.ctx.emit({ type: 'status', status: 'idle' });
    await eventually(() => { expect(world.chatTurns).toHaveLength(3); expect(world.state().events).toEqual([]); });
    await pass(world, STALL.followMs + MINUTE);
    expect(noticed(world)).toEqual([]);
  });

  it('has it told once when a turn shows no sign of life, and shows that on the job until there is one', async () => {
    const { world, turn } = await hanging();
    await pass(world, STALL.turnMs - 2 * MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 3 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toMatch(/middle of a turn for \d+m without a word/);
    expect(shown(world)).toMatchObject({ status: 'working', word: 'May be stuck' });
    await pass(world, 4 * STALL.turnMs);
    expect(noticed(world)).toHaveLength(1);
    world.clock.now += MINUTE;
    turn.say('Found it.');
    expect(shown(world).word).toBeUndefined();
    await pass(world, 2 * STALL.turnMs);
    expect(noticed(world), 'once for one turn').toHaveLength(1);
  });

  it('has it told once when a background command shows no sign of life', async () => {
    const { world } = await left([command('Draw 80 picture sheets')]);
    await pass(world, STALL.backgroundMs - 2 * MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 3 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toMatch(/Draw 80 picture sheets \([^)]+\)\. For 1h(?: \d+m)? the app has seen no sign of it/);
    expect(shown(world)).toMatchObject({ status: 'background', word: 'May be stuck' });
    await pass(world, 3 * STALL.backgroundMs);
    expect(noticed(world)).toHaveLength(1);
  });

  it('does the same for a helper that says nothing any more', async () => {
    const { world, chat } = await left([helper()]);
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    await pass(world, STALL.backgroundMs + MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
  });

  it('has it told once when nothing runs and the bot did nothing with the report', async () => {
    const world = await open();
    const { chat } = await withJob(world);
    await heard(world, chat);
    await pass(world, STALL.idleMs - MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 2 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toMatch(/Nothing of it has run for \d+m[^]*done nothing with its last report/);
    await pass(world, 5 * STALL.idleMs);
    expect(noticed(world)).toHaveLength(1);
  });

  it('lets the bot carry the job on, only as far as it may by itself, and never in a loop without it', async () => {
    const world = await open();
    const { chat, job } = await withJob(world);
    await heard(world, chat);
    world.chat = async ({ text, call }) => { if (text.includes(NOTICED)) await call('message_job', { job: job.id, text: 'Carry on, please.' }); };
    const before = world.chatTurns.length;
    for (let n = 1; n <= MAX_AUTO_TURNS + 3; n++) {
      await pass(world, STALL.idleMs + MINUTE);
      // Each time it hears of the standstill, and then of what the job did after its message, until it may not write any more.
      const turns = n <= MAX_AUTO_TURNS ? 2 * n : 2 * MAX_AUTO_TURNS + 1;
      await eventually(() => { expect(world.chatTurns).toHaveLength(before + turns); expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); });
    }
    expect(world.jobTurns.filter((text) => text === 'Carry on, please.')).toHaveLength(MAX_AUTO_TURNS);
    expect(noticed(world)).toHaveLength(MAX_AUTO_TURNS + 1);
    expect(shown(world).status).toBe('needs-you');
  }, 60_000);
});

describe('B-35: what is no standstill', () => {
  it('leaves a command alone that prints nothing but works, and one whose processes can’t be read', async () => {
    for (const sign of [(world: World) => world.clock.now, () => undefined]) {
      const { world, session } = await left([command('npm run build')]);
      await pass(world, 4 * STALL.backgroundMs, () => world.signs.set(session, sign(world)));
      expect(noticed(world)).toEqual([]);
      expect(world.chatTurns, 'no turn at all').toHaveLength(2);
    }
  });

  it('leaves a turn alone while a command in it works, or it waits for your answer', async () => {
    const { world, session, turn } = await hanging();
    await pass(world, 3 * STALL.turnMs, () => world.signs.set(session, world.clock.now));
    turn.ctx.emit({ type: 'status', status: 'awaiting' });
    await pass(world, 3 * STALL.turnMs);
    expect(noticed(world)).toEqual([]);
  });

  it('never takes a dev server for a command that hangs', async () => {
    const { world, session } = await left([command('npm run dev')]);
    // One that is used now and then.
    let n = 0;
    await pass(world, 5 * STALL.backgroundMs, () => { if (n++ % 5 === 0) world.signs.set(session, world.clock.now); });
    expect(noticed(world)).toEqual([]);
    // Once nobody uses it, the job itself is what nobody is at.
    await pass(world, 3 * STALL.backgroundMs);
    expect(noticed(world)).toHaveLength(1);
    expect(noticed(world)[0]).toMatch(/Nothing of it has run for \d+m, except for what it left running: npm run dev\. It has no open pull request/);
  });

  it('counts no time in which the PC slept', async () => {
    const { world } = await hanging();
    look(world);
    world.clock.now += 9 * 60 * MINUTE;
    look(world);
    await pass(world, STALL.turnMs - 5 * MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 10 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
  });

  it('leaves a job alone whose bot asked you something, until you have answered', async () => {
    const world = await open();
    world.chat = ({ text, say }) => { if (text.startsWith('Updates') && !text.includes(NOTICED)) say('See https://example.com/?a=1. Should it be blue or green?'); };
    const { chat } = await withJob(world);
    await heard(world, chat);
    await pass(world, 3 * STALL.idleMs);
    expect(noticed(world)).toEqual([]);
    await world.manager.send(chat, { text: 'Blue' });
    await eventually(() => { expect(world.chatTurns.at(-1)).toMatch(/Blue$/); expect(world.manager.get(chat)?.status).toBe('idle'); });
    await pass(world, STALL.idleMs + MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
  });

  it('leaves a job alone whose bot set itself a reminder, or whose pull request is open', async () => {
    const world = await open();
    world.chat = async ({ text, call }) => { if (text.startsWith('Updates')) await call('follow_up', { in: '2h', note: 'Look again' }); };
    const { chat } = await withJob(world);
    await heard(world, chat);
    await pass(world, 3 * STALL.idleMs);
    expect(noticed(world)).toEqual([]);

    const other = await open();
    other.job = async ({ meta, say }) => { await other.commit(meta.cwd, 'fix.txt', 'fixed\n'); other.openPr(other.jobOf(TITLE)); say('Opened it.'); };
    const second = await withJob(other);
    await eventually(() => expect(other.jobOf(TITLE).pr?.state).toBe('open'));
    await heard(other, second.chat);
    const turns = other.chatTurns.length;
    await pass(other, 3 * STALL.idleMs);
    expect(noticed(other)).toEqual([]);
    expect(other.chatTurns, 'nothing at all').toHaveLength(turns);
  });

  it.each(['the job', 'its session'])('never speaks of a job when you stopped %s', async (what) => {
    for (const make of [() => left([command('Draw 80 picture sheets')]), hanging]) {
      const { world, job, session } = await make();
      if (what === 'the job') await world.service.jobAction(job.id, 'stop');
      else await world.manager.interrupt(session);
      await pass(world, 3 * STALL.backgroundMs);
      expect(noticed(world)).toEqual([]);
      const again = await open({ dir: (await world.close(), world.dir), files: world.prs, clock: world.clock });
      await pass(again, 3 * STALL.idleMs);
      expect(again.chatTurns).toEqual([]);
    }
  });
});

describe('B-36: updates off, hours and restarts', () => {
  it('wakes no bot whose updates are off, but shows it on the job', async () => {
    const { world, turn } = await left([command('Draw 80 picture sheets')], { proactivity: 'off' });
    const turns = world.chatTurns.length;
    await pass(world, STALL.backgroundMs + MINUTE);
    await eventually(() => expect(shown(world)).toMatchObject({ status: 'background', word: 'May be stuck' }));
    runs(turn);
    await pass(world, STALL.followMs + MINUTE);
    await eventually(() => expect(shown(world)).toMatchObject({ status: 'idle', detail: expect.stringContaining('is over, and it did not go on') }));
    await pass(world, 3 * STALL.idleMs);
    expect(world.chatTurns).toHaveLength(turns);
  });

  it('speaks up outside the bot’s hours, since you started this work', async () => {
    const world = await open();
    const hour = new Date(world.clock.now).getHours();
    const { chat } = await withJob(world, TITLE, { hours: hour < 12 ? { from: 22, to: 23 } : { from: 1, to: 2 } });
    await heard(world, chat);
    // Whatever the clock says by then, it is one look away.
    await pass(world, STALL.idleMs + MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
  });

  it('says nothing twice after a restart, and notices after one what nobody took up', async () => {
    const { world, turn, chat } = await left([command('Draw 80 picture sheets')]);
    runs(turn);
    await pass(world, STALL.followMs + MINUTE);
    await eventually(() => { expect(noticed(world)).toHaveLength(1); expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); });
    const again = await open({ dir: (await world.close(), world.dir), files: world.prs, clock: world.clock });
    await pass(again, 4 * STALL.idleMs);
    expect(again.chatTurns).toEqual([]);
  });

  it('notices when the bot let the job lie that the app had closed on', async () => {
    const { world, chat } = await left([command('Draw 80 picture sheets')]);
    const again = await open({ dir: (await world.close(), world.dir), files: world.prs, clock: world.clock });
    await eventually(() => { expect(again.chatTurns).toHaveLength(1); expect(again.manager.get(chat)?.status).toBe('idle'); expect(again.state().events).toEqual([]); });
    expect(again.chatTurns[0]).toContain('may not have finished');
    await pass(again, STALL.idleMs + MINUTE);
    await eventually(() => expect(noticed(again)).toHaveLength(1));
    await pass(again, 4 * STALL.idleMs);
    expect(again.chatTurns).toHaveLength(2);
  });
});
