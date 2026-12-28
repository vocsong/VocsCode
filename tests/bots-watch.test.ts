/** What the app shows of a job that runs on in the background, and when it tells a bot that one stands still (B-33 to B-36). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { background, span } from '../src/shared/bot-activity';
import { isPaused, jobDetail, jobPhase, jobStatus, MAX_AUTO_TURNS, type BotJob, type BotProfile } from '../src/shared/bots';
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
const open = (over: Parameters<typeof makeWorld>[0] = {}) => makeWorld({ ...over, waits: { pollMs: 10_000_000, ...over.waits } });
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
  // Whatever that raised is on file, so "nothing was said" can't be true only for being asked too early.
  await (Reflect.get(world.service, 'ctx') as { update(change: () => void): Promise<void> }).update(() => undefined);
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
async function left(items: OngoingItem[], profile: Partial<BotProfile> = {}, over: Parameters<typeof open>[0] = {}) {
  const world = await open(over);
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

  it('still names a server while a follow-up waits for its turn', async () => {
    const { world } = await left([command('npm run dev')]);
    const job = { ...world.jobOf(TITLE), outbox: [{ text: 'Go on' }] } satisfies BotJob;
    const sessions = job.sessionIds.map((id) => world.manager.get(id)!);
    expect(jobStatus(job, sessions)).toBe('queued');
    expect(jobDetail(job, 'queued', sessions)).toMatch(/^Queued · Working in the background · \d+m · npm run dev/);
  });

  it('names what was left running while the bot has the report, too', async () => {
    const { world } = await left([command('npm run dev')]);
    const job: BotJob = { ...world.jobOf(TITLE), live: { left: ['vite dev'] } };
    expect(jobDetail(job, 'deciding', [])).toBe('The bot decides what comes next · Still running: vite dev');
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
    expect(noticed(world)[0]).toMatch(/running in the background and has been over, or gone, for \d+m: Draw 80 picture sheets/);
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
    expect(shown(world).word, 'but it is shown again').toBe('May be stuck');
    // Answering a question in it makes it no new turn.
    turn.ctx.emit({ type: 'approval.request', request: { id: 'a1', tool: 'Bash', title: 'Run it', ts: Date.now() } as never });
    turn.ctx.emit({ type: 'status', status: 'awaiting' });
    turn.ctx.emit({ type: 'status', status: 'running' });
    await pass(world, 2 * STALL.turnMs);
    expect(noticed(world)).toHaveLength(1);
  });

  it('tells of each session, whatever becomes of the other', async () => {
    const world = await open();
    const turns: Turn[] = [];
    const ends: (() => void)[] = [];
    world.job = (now) => { turns.push(now); now.say('Looking.'); return new Promise<void>((resolve) => { ends.push(resolve); }); };
    let free = () => {};
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Get it reviewed')) await call('add_session', { job: world.jobOf(TITLE).id, brief: 'Review it' });
      if (text.endsWith('Think')) await new Promise<void>((resolve) => { free = resolve; });
    };
    const { chat } = await withJob(world);
    const idle = () => eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    await idle();
    await world.manager.send(chat, { text: 'Get it reviewed' });
    await eventually(() => expect(turns).toHaveLength(2));
    await idle();
    await world.manager.send(chat, { text: 'Think' });
    await eventually(() => expect(world.chatTurns.at(-1)).toMatch(/Think$/));
    await pass(world, STALL.turnMs + MINUTE);
    expect(world.jobOf(TITLE).stalls).toHaveLength(2);
    free();
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toMatch(/Session 1 has been in the middle[^]*Session 2 has been in the middle/);
    await idle();
    // The second one finishes, and the first is still where it was.
    ends[1]!();
    await eventually(() => expect(world.jobOf(TITLE).stalls).toHaveLength(1));
    await idle();
    await pass(world, 3 * STALL.turnMs);
    expect(noticed(world)).toHaveLength(1);
  });

  it('takes it back when the job goes on while that is being saved', async () => {
    // An update waits longer than a save takes, as it really does.
    const { world, turn } = await left([command('Draw 80 picture sheets')], {}, { waits: { batchMs: 200 } });
    runs(turn);
    await pass(world, STALL.followMs - MINUTE);
    const store = (Reflect.get(world.service, 'deps') as { store: unknown }).store as { update(change: (draft: unknown) => unknown): Promise<unknown> };
    const update = store.update.bind(store);
    vi.spyOn(store, 'update').mockImplementation((change) => {
      const saved = update(change);
      // It is on its way to the disk, and what is read meanwhile doesn't know of it.
      if (!world.state().jobs[0]?.stalls && String(change).includes('change?.(draft)')) turn.ctx.emit({ type: 'status', status: 'running' });
      return saved;
    });
    await pass(world, 2 * MINUTE);
    await eventually(() => expect(world.manager.get(world.jobOf(TITLE).sessionIds[0]!)?.status).toBe('running'));
    await eventually(() => expect(world.jobOf(TITLE).stalls).toBeUndefined());
    expect(world.state().events).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(noticed(world)).toEqual([]);
  });

  it('names what a job left running that its harness knows nothing of, and says nothing while that works', async () => {
    const world = await open();
    const { chat, job } = await withJob(world);
    await heard(world, chat);
    const session = job.sessionIds[0]!;
    world.left.set(session, ['vite dev']);
    await pass(world, 3 * STALL.idleMs, () => world.signs.set(session, world.clock.now));
    expect(noticed(world)).toEqual([]);
    expect(shown(world)).toMatchObject({ status: 'idle', detail: expect.stringMatching(/^Write to the bot to carry on\. · Still running: vite dev · last activity/) });
    await pass(world, STALL.idleMs + MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toContain('all that still runs is what it left behind: vite dev');
  });

  it('counts on when someone sets the clock back', async () => {
    const { world, session } = await hanging();
    world.signs.set(session, world.clock.now);
    look(world);
    world.clock.now -= 60 * MINUTE;
    await pass(world, STALL.turnMs + 5 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
  });

  it('has it told once when a background command shows no sign of life', async () => {
    const { world, turn } = await left([command('Draw 80 picture sheets')]);
    await pass(world, STALL.backgroundMs - 2 * MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 3 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toMatch(/Draw 80 picture sheets \([^)]+\)\. For 1h(?: \d+m)? the app has seen no sign of it/);
    expect(shown(world)).toMatchObject({ status: 'background', word: 'May be stuck' });
    await pass(world, 3 * STALL.backgroundMs);
    expect(noticed(world)).toHaveLength(1);
    runs(turn);
    await pass(world, 2 * STALL.backgroundMs);
    expect(shown(world), 'nothing is left that could be stuck').toMatchObject({ status: 'idle', detail: expect.not.stringContaining('may be stuck') });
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
    expect(noticed(world)[0]).toMatch(/Nothing has happened in it for \d+m, and nothing of it runs\. [^]*done nothing with its last report/);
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

  /** A job with two sessions, both in the middle of a turn that never ends. */
  async function twoAtWork() {
    const world = await open();
    const turns: Turn[] = [];
    const ends: (() => void)[] = [];
    world.job = (now) => { turns.push(now); now.say('Looking.'); return new Promise<void>((resolve) => { ends.push(resolve); }); };
    let free = () => {};
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Get it reviewed')) await call('add_session', { job: world.jobOf(TITLE).id, brief: 'Review it' });
      if (text.endsWith('Think')) await new Promise<void>((resolve) => { free = resolve; });
    };
    const { chat } = await withJob(world);
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    await world.manager.send(chat, { text: 'Get it reviewed' });
    await eventually(() => { expect(turns).toHaveLength(2); expect(world.manager.get(chat)?.status).toBe('idle'); });
    /** The bot is at something else when session 1 is found to stand still. */
    const waiting = async () => {
      await world.manager.send(chat, { text: 'Think' });
      await eventually(() => expect(world.chatTurns.at(-1)).toMatch(/Think$/));
      await pass(world, STALL.turnMs + MINUTE, () => { world.signs.set(world.jobOf(TITLE).sessionIds[1]!, world.clock.now); });
      await eventually(() => expect(world.state().events.map(({ key }) => key)).toEqual([expect.stringMatching(/^stall:.*:turn:/)]));
    };
    const heardAll = async () => { free(); await eventually(() => { expect(world.manager.get(chat)?.status).toBe('idle'); }); await quiet(); };
    return { world, turns, ends, waiting, heardAll, second: (status: 'awaiting' | 'running') => turns[1]!.ctx.emit({ type: 'status', status }) };
  }

  it('counts no time in which the job waits for you, and calls nothing of it stuck meanwhile', async () => {
    const { world, second } = await twoAtWork();
    await pass(world, STALL.turnMs - 10 * MINUTE);
    second('awaiting');
    await pass(world, 3 * STALL.turnMs);
    second('running');
    await pass(world, 5 * MINUTE);
    expect(noticed(world), 'the first session has been quiet for 25 minutes that count').toEqual([]);
    await pass(world, 10 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toContain('Session 1 has been');
    expect(world.jobOf(TITLE).live?.stuck).toBe(true);
    second('awaiting');
    expect(world.jobOf(TITLE).live?.stuck).toBeFalsy();
  });

  it('keeps what its bot has not heard yet to itself while the job waits for you', async () => {
    const { world, waiting, heardAll, second } = await twoAtWork();
    await waiting();
    second('awaiting');
    await heardAll();
    expect(noticed(world)).toEqual([]);
    second('running');
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toContain('Session 1 has been');
  });

  it('takes that back when the session went on meanwhile', async () => {
    const { world, ends, waiting, heardAll, second } = await twoAtWork();
    await waiting();
    second('awaiting');
    ends[0]!();
    await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1));
    second('running');
    await heardAll();
    expect(noticed(world)).toEqual([]);
  });

  it('still watches a session that works on after you stopped the other', async () => {
    const { world } = await twoAtWork();
    await world.manager.stop(world.jobOf(TITLE).sessionIds[1]!);
    await eventually(() => expect(world.jobOf(TITLE).stopped).toBe(true));
    await pass(world, STALL.turnMs + 5 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toContain('Session 1 has been');
  });

  it('still tells of it when you stop the other before its bot has heard', async () => {
    const { world, waiting, heardAll } = await twoAtWork();
    await waiting();
    await world.manager.stop(world.jobOf(TITLE).sessionIds[1]!);
    await eventually(() => expect(world.jobOf(TITLE).stopped).toBe(true));
    await heardAll();
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toContain('Session 1 has been');
  });

  it('still watches what a session has in the background after you stopped the other', async () => {
    const { world, turns, ends } = await twoAtWork();
    runs(turns[0]!, command('Draw 80 picture sheets'));
    ends[0]!();
    await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1));
    await world.manager.stop(world.jobOf(TITLE).sessionIds[1]!);
    await eventually(() => expect(world.jobOf(TITLE).stopped).toBe(true));
    await pass(world, STALL.backgroundMs + 5 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    expect(noticed(world)[0]).toContain('Session 1 still has this running in the background: Draw 80 picture sheets');
  });

  it('sends you no notification of it either while the job waits for you', async () => {
    const { world, job, session, turn } = await hanging({ proactivity: 'off' });
    const { tell } = Reflect.get(world.service, 'wakes') as { tell(event: object): Promise<void> };
    const news = { botId: job.botId, jobId: job.id, key: `stall:${job.id}:turn:${session}`, title: 'x', text: 'x' };
    world.notify.mockClear();
    turn.ctx.emit({ type: 'status', status: 'awaiting' });
    await tell.call(Reflect.get(world.service, 'wakes'), news);
    expect(world.notify.mock.calls.filter(([, , text]) => String(text).includes('has an update'))).toEqual([]);
    turn.ctx.emit({ type: 'status', status: 'running' });
    await tell.call(Reflect.get(world.service, 'wakes'), news);
    expect(world.notify.mock.calls.filter(([, , text]) => String(text).includes('has an update'))).toHaveLength(1);
  });

  it('never takes a dev server for a command that hangs', async () => {
    const { world, session } = await left([command('npm run dev')]);
    // One that is used now and then.
    let n = 0;
    await pass(world, 5 * STALL.backgroundMs, () => { if (n++ % 5 === 0) world.signs.set(session, world.clock.now); });
    expect(noticed(world)).toEqual([]);
    // Nor once nobody uses it any more.
    await pass(world, 3 * STALL.backgroundMs);
    expect(noticed(world)).toEqual([]);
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

  it('leaves a job alone whose background work is over while its pull request is open', async () => {
    const world = await open();
    let turn: Turn | undefined;
    world.job = async (now) => { turn = now; await world.commit(now.meta.cwd, 'fix.txt', 'fixed\n'); world.openPr(world.jobOf(TITLE)); runs(now, command('npm run build')); now.say('Opened it.'); };
    const { chat } = await withJob(world);
    await eventually(() => expect(world.jobOf(TITLE).pr?.state).toBe('open'));
    await heard(world, chat);
    runs(turn!);
    await pass(world, 3 * STALL.idleMs);
    expect(noticed(world)).toEqual([]);
  });

  it.each(['you stop the job', 'its bot is at something else'])('says nothing when %s while it looks whether the bot is at it', async (what) => {
    const world = await open();
    let end = () => {};
    world.chat = ({ text }) => text.endsWith('Wait') ? new Promise<void>((resolve) => { end = resolve; }) : undefined;
    const { chat, job } = await withJob(world);
    await heard(world, chat);
    await pass(world, STALL.idleMs - MINUTE);
    const read = world.manager.transcript.bind(world.manager);
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    let asked = false;
    vi.spyOn(world.manager, 'transcript').mockImplementation(async (id) => {
      const items = await read(id);
      if (id === chat) { asked = true; await held; }
      return items;
    });
    world.clock.now += 2 * MINUTE;
    look(world);
    await eventually(() => expect(asked).toBe(true));
    const store = (Reflect.get(world.service, 'deps') as { store: { update(change: unknown): Promise<unknown> } }).store;
    const update = store.update.bind(store);
    const keys: string[] = [];
    vi.spyOn(store, 'update').mockImplementation(async (change) => { const result = await update(change); keys.push(...world.state().events.map((event) => event.key)); return result; });
    if (what === 'you stop the job') void world.service.jobAction(job.id, 'stop');
    else { void world.manager.send(chat, { text: 'Wait' }); await eventually(() => expect(world.manager.get(chat)?.status).toBe('running')); }
    go();
    await quiet();
    end();
    await quiet();
    expect(keys.filter((key) => key.startsWith('stall:'))).toEqual([]);
    expect(noticed(world)).toEqual([]);
  });

  it('says nothing of a command it can’t see into, not even that it was quiet for long', async () => {
    const { world, session } = await left([command('npm run build')]);
    expect(shown(world).detail).toContain('last activity just now');
    world.unseen.add(session);
    look(world);
    const changed = (Reflect.get(world.service, 'deps') as { changed: ReturnType<typeof vi.fn> }).changed;
    changed.mockClear();
    await pass(world, 3 * STALL.backgroundMs);
    expect(changed, 'the window hears that it is no longer known').toHaveBeenCalled();
    expect(noticed(world)).toEqual([]);
    expect(shown(world)).toMatchObject({ status: 'background', detail: expect.not.stringContaining('last activity') });
    world.signs.set(session, world.clock.now);
    look(world);
    expect(shown(world).detail).toContain('last activity just now');
  });

  it('says nothing of a command whose process it never found', async () => {
    const { world, session } = await left([command('npm run build')]);
    world.signs.set(session, 0);
    await pass(world, 3 * STALL.backgroundMs);
    expect(noticed(world)).toEqual([]);
  });

  it('does not tell it again when the bot’s turn failed on it and you stopped the job meanwhile', async () => {
    const { world, chat, job } = await hanging();
    let fail = () => {};
    world.chat = ({ text }) => text.includes(NOTICED) ? new Promise<void>((_, reject) => { fail = () => reject(new Error('overloaded')); }) : undefined;
    await pass(world, STALL.turnMs + MINUTE);
    await eventually(() => { expect(noticed(world)).toHaveLength(1); expect(world.state().events[0]?.given).toBeDefined(); });
    await world.service.jobAction(job.id, 'stop');
    fail();
    await eventually(() => expect(world.manager.get(chat)?.status).not.toBe('running'));
    await quiet();
    await pass(world, 3 * STALL.idleMs);
    expect(noticed(world)).toHaveLength(1);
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

describe('B-35, B-37: a usage limit is no standstill', () => {
  const HOUR = 60 * MINUTE;
  const refused = (hours: number) => new Error(`You have hit your ChatGPT usage limit (plus plan). Try again in ~${hours * 60} min.`);
  const stalls = (world: World) => world.state().jobs[0]?.stalls;

  it.each([
    ['with nothing running', [], [], 'paused', /^Paused: usage limit · continues at [^·]*$/],
    ['with a command that went quiet', [command('npm run build')], [command('npm run build')], 'paused', /^Paused: usage limit · continues at .* · Working in the background · 1\dm · npm run build$/],
    ['with a helper that went quiet', [helper()], [helper()], 'background', /^Paused: usage limit · continues at .* · Working in the background · \dm · Review the diff$/],
    ['whose command is over', [command('npm run build')], [], 'paused', /^Paused: usage limit · continues at [^·]*$/]
  ] as const)('never reports a paused job, %s, and watches it again once it goes on', async (_what, items, later, status, detail) => {
    const world = await open();
    let first: Turn | undefined;
    world.job = (turn) => { first = turn; runs(turn, ...items); throw refused(5); };
    await withJob(world, TITLE);
    await eventually(() => expect(isPaused(world.jobOf(TITLE))).toBe(true));
    runs(first!, ...later);
    // The end of its turn is on file once nothing it waits for runs. Before that, noting it would take back whatever was noticed.
    if (status === 'paused') await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1));
    const card = () => { const job = world.service.snapshot().jobs[0]!; const sessions = job.sessionIds.map((id) => world.manager.get(id)!); const now = jobStatus(job, sessions); return { status: now, word: jobPhase(job, now, sessions), detail: jobDetail(job, now, sessions) }; };
    await eventually(() => expect(card()).toMatchObject({ status, detail: expect.stringMatching(detail) }));
    await pass(world, 4 * HOUR);
    expect(noticed(world)).toEqual([]);
    expect(stalls(world)).toBeUndefined();
    expect(world.service.snapshot().jobs[0]?.live?.stuck).toBeUndefined();
    expect(card()).toMatchObject({ status, detail: expect.stringMatching(detail) });
    expect(card().word ?? '').not.toContain('stuck');
    if (status === 'background') runs(first!);
    // It hangs after that, which is another matter.
    world.job = (turn) => { runs(turn); turn.say('Going on.'); return new Promise<void>(() => undefined); };
    await pass(world, HOUR + 4 * MINUTE);
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    await pass(world, STALL.turnMs - 5 * MINUTE);
    expect(noticed(world)).toEqual([]);
    await pass(world, 6 * MINUTE);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
  });

  it('stays quiet about a job on hold, too', async () => {
    const world = await open();
    world.job = () => { throw refused(1); };
    const { job } = await withJob(world, TITLE);
    await eventually(() => { expect(shown(world).status).toBe('paused'); expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1); });
    await world.service.jobAction(job.id, 'hold');
    await pass(world, 5 * HOUR);
    expect(world.jobTurns).toHaveLength(1);
    expect(noticed(world)).toEqual([]);
    expect(stalls(world)).toBeUndefined();
  });

  it('lets its own work in the background end first, says so, and reports that work once it hangs after the reset', async () => {
    const world = await open();
    world.job = (turn) => { runs(turn, helper()); throw refused(5); };
    const { job } = await withJob(world, TITLE);
    await eventually(() => { expect(isPaused(world.jobOf(TITLE))).toBe(true); expect(shown(world).status).toBe('background'); });
    await pass(world, 4 * HOUR + 55 * MINUTE);
    expect(stalls(world)).toBeUndefined();
    await pass(world, 10 * MINUTE);
    const card = () => { const now = world.service.snapshot().jobs.find(({ id }) => id === job.id)!; return jobDetail(now, 'paused', job.sessionIds.map((id) => world.manager.get(id)!), false, world.clock.now); };
    expect(card()).toMatch(/^Paused: usage limit · continues once its background work is done · Working in the background · /);
    expect(world.jobTurns).toHaveLength(1);
    await pass(world, 40 * MINUTE);
    expect(stalls(world)).toBeUndefined();
    await pass(world, 25 * MINUTE);
    expect(stalls(world)).toMatchObject([{ key: `background:${job.sessionIds[0]}` }]);
    await eventually(() => expect(noticed(world)).toHaveLength(1));
    // The user need not wait for it.
    world.job = ({ say }) => { say('Going on.'); };
    // That it is paused and that it was reported go together, so a crash in between leaves neither half behind.
    const { ctx } = world.service as unknown as { ctx: { update(change: (draft: unknown) => unknown): Promise<unknown> } };
    const update = ctx.update.bind(ctx);
    const saved: string[] = [];
    ctx.update = async (change) => { const done = await update(change); const now = world.jobOf(TITLE); saved.push(`${isPaused(now) ? 'paused' : 'on'}${now.stalls ? ', reported' : ''}`); return done; };
    expect(await world.service.jobAction(job.id, 'continue')).toBe('Continuing');
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    await eventually(() => expect(isPaused(world.jobOf(TITLE))).toBe(false));
    expect(saved).toContain('on');
    expect(saved).not.toContain('on, reported');
  });

  it('does not judge the session that waits while the other one is in a turn', async () => {
    const world = await open();
    const { chat, job } = await withJob(world, TITLE);
    await heard(world, chat);
    const { jobs } = world.service as unknown as { jobs: { addSession(id: string, brief: string, by: { byUser: boolean }): Promise<void> } };
    let build: Turn | undefined;
    world.job = (turn) => {
      if (turn.text === 'Review it.') return new Promise<void>(() => undefined);
      build = turn;
      runs(turn, command('npm run build'));
      throw refused(1);
    };
    await jobs.addSession(job.id, 'Review it.', { byUser: true });
    const [first = ''] = job.sessionIds;
    await world.manager.send(first, { text: 'Go on.' });
    await eventually(() => expect(world.jobOf(TITLE).paused?.sessions).toEqual([first]));
    await eventually(() => expect(world.manager.get(first)?.status).not.toBe('running'));
    await world.service.jobAction(job.id, 'hold');
    // The limit is over. Its build ends, and nobody goes on from there, as the user wanted.
    world.state().pauses.splice(0);
    runs(build!);
    await pass(world, 25 * MINUTE);
    expect(stalls(world)).toBeUndefined();
    // The other one hangs, and that is still said.
    await pass(world, 10 * MINUTE);
    expect(stalls(world)).toMatchObject([{ key: `turn:${world.jobOf(TITLE).sessionIds[1]}` }]);
  });

  it('leaves a bot alone that the user keeps from going on, also after the reset', async () => {
    const world = await open();
    const { chat } = await withJob(world, TITLE);
    await heard(world, chat);
    world.chat = () => { throw refused(1); };
    await world.manager.send(chat, { text: 'What next?' });
    await eventually(() => expect(world.state().pauses).toHaveLength(1));
    await world.service.limitAction(world.state().bots[0]!.id, 'hold');
    await pass(world, 4 * HOUR);
    expect(stalls(world)).toBeUndefined();
    expect(world.state().events.map(({ title }) => title)).toEqual(['A message from the user']);
  });

  it('calls no job idle whose bot is the one that waits', async () => {
    const world = await open();
    const { chat } = await withJob(world, TITLE);
    await heard(world, chat);
    world.chat = () => { throw refused(5); };
    await world.manager.send(chat, { text: 'What next?' });
    await eventually(() => expect(world.state().pauses).toHaveLength(1));
    await pass(world, 4 * HOUR);
    expect(stalls(world)).toBeUndefined();
    expect(world.state().events.filter(({ key }) => key.startsWith('stall:'))).toEqual([]);
  });

  it('still watches a session in the middle of a turn while the other waits for the limit', async () => {
    const { world, job } = await hanging();
    const { jobs } = world.service as unknown as { jobs: { addSession(id: string, brief: string, by: { byUser: boolean }): Promise<void> } };
    world.job = () => { throw refused(5); };
    // Its first session hangs, so a second one takes another place.
    await jobs.addSession(job.id, 'Review it.', { byUser: true });
    await eventually(() => expect(world.state().jobs[0]?.paused?.sessions).toHaveLength(1));
    expect(shown(world).status).toBe('working');
    world.state().pauses.splice(0);
    await pass(world, STALL.turnMs + 5 * MINUTE);
    expect(stalls(world)).toMatchObject([{ key: `turn:${job.sessionIds[0]}` }]);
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
