/** When a bot speaks up by itself: check-ins, suggestions, memory and schedules (B-19 to B-22). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatInstructions } from '../src/main/bots/prompts';
import { AWAY_MS, CHECK_IN_EVERY_MS } from '../src/main/bots/wakes';
import { refusal } from '../src/main/bots/tools';
import type { GitIssue } from '../src/shared/types';
import { closeWorlds, makeWorld, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const soon = { timeout: 8000, interval: 15 };
const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const issue = (number: number): GitIssue => ({ number, title: `Issue ${number}`, state: 'OPEN', url: `https://github.com/o/r/issues/${number}` });
const issues = (world: World, ...numbers: number[]) => world.github.issues.mockResolvedValue({ issues: numbers.map(issue), fetchedAt: 0 });

/** The first look has been saved, so whatever comes next is new. */
const learned = (world: World, seen: number) => vi.waitFor(() => expect(Object.values(world.state().checkIns).map((look) => look.seen.length)).toEqual([seen]), soon);

/** A bot somebody has written to; one that was never asked anything doesn't speak up. */
async function known(world: World, over: Parameters<World['profile']>[0] = {}) {
  const bot = await world.service.create(world.profile(over));
  const react = world.chat;
  world.chat = () => undefined;
  await world.manager.send(bot.chatSessionId!, { text: 'Hello' });
  await vi.waitFor(() => { expect(world.chatTurns).toHaveLength(1); expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'); }, soon);
  world.chat = react;
  world.chatTurns.length = 0;
  return bot;
}

/** Leaves the window for long enough that coming back counts. */
function comeBack(world: World, away = AWAY_MS): void {
  world.service.windowFocused(true);
  world.service.windowFocused(false);
  world.clock.now += away;
  world.service.windowFocused(true);
}

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

describe('checking in', () => {
  it('B-19 and B-20: learns the backlog quietly, then speaks once about what is new, and not again within four hours', async () => {
    const world = await makeWorld();
    await known(world);
    issues(world, 1, 2);
    comeBack(world);
    await learned(world, 2);
    expect(world.chatTurns).toEqual([]);

    issues(world, 1, 2, 3);
    comeBack(world);
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(1), soon);
    expect(world.chatTurns[0]).toContain('A check-in from Vocs Code');
    expect(world.chatTurns[0]).toContain('list_jobs to triage every open job');
    expect(world.chatTurns[0]).toContain('Issue 3');
    expect(world.chatTurns[0]).not.toContain('Issue 2');
    await learned(world, 3);

    issues(world, 1, 2, 3, 4);
    comeBack(world);
    await pause();
    expect(world.chatTurns).toHaveLength(1);
    comeBack(world, CHECK_IN_EVERY_MS);
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(2), soon);
    expect(world.chatTurns[1]).toContain('Issue 4');
    expect(world.chatTurns[1]).not.toContain('Issue 3');
    await learned(world, 4);

    comeBack(world, CHECK_IN_EVERY_MS * 2);
    await pause();
    expect(world.chatTurns).toHaveLength(2);
  });

  it('B-19: keeps to the bot’s level and hours, and a short absence is not a return', async () => {
    const world = await makeWorld();
    const hour = new Date(world.clock.now).getHours();
    await known(world, { name: 'Off', proactivity: 'off' });
    await known(world, { name: 'Jobs', proactivity: 'jobs' });
    await known(world, { name: 'Asleep', hours: hour < 12 ? { from: 22, to: 23 } : { from: 1, to: 2 } });
    comeBack(world);
    await known(world, { name: 'Awake' });
    comeBack(world, AWAY_MS - 1000);
    await pause();
    expect(world.github.issues).not.toHaveBeenCalled();
    comeBack(world);
    await vi.waitFor(() => expect(world.github.issues).toHaveBeenCalled(), soon);
  });

  it('B-01: starts nothing for a bot nobody has asked anything', async () => {
    const world = await makeWorld();
    world.github.pullRequests.mockResolvedValue({ prs: [{ number: 5, title: 'Old', state: 'OPEN', url: 'https://github.com/o/r/pull/5', updatedAt: 1 } as never], fetchedAt: 0 });
    await world.service.create(world.profile());
    comeBack(world);
    await pause();
    expect(world.chatStarts).toEqual([]);
    expect(world.github.pullRequests).not.toHaveBeenCalled();
  });

  it('B-19: looks for the next thing after a job lands, once the bot has dealt with that', async () => {
    const world = await makeWorld();
    issues(world);
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); world.openPr(world.jobOf('Fix the flicker')); say('Opened it.'); };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'), soon);
    const [pr] = [...world.prs.values()];
    comeBack(world);
    await learned(world, 0);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    issues(world, 8);
    world.prs.set(pr!.url, { ...pr!, state: 'merged' });
    world.clock.now += CHECK_IN_EVERY_MS;
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('A check-in from Vocs Code'), soon);
    expect(world.chatTurns.at(-1)).toContain('Issue 8');
    expect(world.chatTurns.at(-2)).toContain('cleaned up');
  });

  it('B-22: can only read, suggest or stay quiet, until the user writes', async () => {
    const world = await makeWorld();
    const answers: Record<string, string> = {};
    world.chat = async ({ text, call }) => {
      if (text.includes('A check-in')) {
        answers.start = (await call('start_job', { project: 'repo', title: 'x', brief: 'x' })).text;
        answers.remember = (await call('remember', { text: 'x' })).text;
        answers.status = (await call('project_status', { project: 'repo' })).text;
        answers.suggest = (await call('suggest', { project: 'repo', title: 'Fix issue 9', reason: 'It is new.', brief: 'Fix it.' })).text;
        answers.second = (await call('suggest', { project: 'repo', title: 'Fix issue 9', reason: 'Also new.', brief: 'Do it.' })).text;
      } else answers.after = (await call('start_job', { project: 'repo', title: 'Asked for', brief: 'x' })).text;
    };
    const bot = await known(world);
    issues(world);
    comeBack(world);
    await learned(world, 0);
    issues(world, 9);
    comeBack(world);
    await vi.waitFor(() => expect(answers.second).toBeDefined(), soon);
    expect(answers.start).toContain('A check-in can only read');
    expect(answers.remember).toContain('A check-in can only read');
    expect(answers.status).toContain('Issue 9');
    expect(answers.suggest).toContain('card');
    expect(answers.second).toContain('already waiting');
    expect(world.service.snapshot().jobs).toEqual([]);
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Please do something' });
    await vi.waitFor(() => expect(answers.after).toContain('on its way'), soon);
  });
});

describe('when the bot cannot answer', () => {
  const updates = (world: World) => world.chatTurns.filter((text) => text.startsWith('Updates from Vocs Code'));

  it('tells an update again after its turn failed, a few times and then no more, and never loses it', async () => {
    const world = await makeWorld();
    world.chat = () => { throw new Error('Overloaded'); };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(updates(world)).toHaveLength(4), soon);
    await pause(400);
    expect(updates(world)).toHaveLength(4);
    for (const text of updates(world)) {
      expect(text).toContain('finished a turn');
      expect(text).toContain('list_jobs to triage every open job');
    }
    world.chat = ({ say }) => say('Back.');
    await world.manager.send(chat, { text: 'Are you there?' });
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    expect(world.chatTurns.at(-1)).toContain('list_jobs to triage every open job');
    expect(world.chatTurns.at(-1)).toMatch(/finished a turn[^]*Are you there\?$/);
    await pause(100);
    expect(updates(world), 'what it has heard is not repeated').toHaveLength(4);
  });

  it.each(['as it goes', 'while it is cleared away', 'never'])('tries a bot whose harness keeps crashing a few times and then no more, also when that closes the turn %s', async (when) => {
    const world = await makeWorld();
    world.leavesOpen = when !== 'while it is cleared away';
    let turns = 0;
    world.chat = ({ text, ctx }) => {
      if (!text.startsWith('Updates from')) return;
      if (when === 'as it goes') ctx.emit({ type: 'item.upsert', item: { id: `t_gone_${++turns}`, kind: 'turn', ts: Date.now(), status: 'interrupted' } });
      if (when === 'while it is cleared away') ctx.emit({ type: 'error', message: 'It fell over', fatal: true });
      ctx.emit({ type: 'status', status: when === 'while it is cleared away' ? 'error' : 'stopped', detail: 'It fell over' });
      return new Promise<void>(() => undefined);
    };
    await withJob(world);
    await vi.waitFor(() => expect(updates(world)).toHaveLength(4), soon);
    await pause(400);
    expect(updates(world)).toHaveLength(4);
    expect(world.state().events, 'and it is not lost').toHaveLength(1);
  });

  it('does not keep starting a harness that will not start while the last try is still on its way out', async () => {
    const world = await makeWorld();
    let finish: () => void = () => undefined;
    world.job = ({ say }) => new Promise<void>((resolve) => { finish = () => { say('Done.'); resolve(); }; });
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    // Its harness has to start again for the update, and clearing away what is left of a failed start takes a while each time.
    await world.manager.stop(chat);
    world.chatRefuses = 'Please sign in';
    Object.defineProperty(world, 'interrupting', { get: () => pause(30) });
    const starts = world.chatStarts.length;
    finish();
    await vi.waitFor(() => expect(world.chatStarts).toHaveLength(starts + 4), soon);
    await pause(500);
    expect(world.chatStarts).toHaveLength(starts + 4);
  });

  it('does not tell an update again that the user stopped, though the harness calls that an error', async () => {
    const world = await makeWorld();
    world.stopsFail = true;
    world.chat = ({ text }) => text.startsWith('Updates from') ? new Promise<void>(() => undefined) : undefined;
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(updates(world)).toHaveLength(1), soon);
    await world.manager.interrupt(chat);
    await vi.waitFor(() => expect(world.state().events).toEqual([]), soon);
    await pause(150);
    expect(updates(world)).toHaveLength(1);
  });

  it('tells an update again when the harness refused it, though its turn had begun', async () => {
    const world = await makeWorld();
    let refusals = 0;
    world.job = ({ say }) => { world.promptRefuses = ({ bot }) => bot?.role === 'chat' && refusals++ < 2 ? 'No API key' : undefined; say('Done.'); };
    await withJob(world);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Done.'), soon);
    expect(refusals).toBe(3);
    await vi.waitFor(() => expect(world.state().events).toEqual([]), soon);
  });

  it('does not keep starting a harness that will not start, until the user writes', async () => {
    const world = await makeWorld();
    let release: () => void = () => undefined;
    world.job = async ({ say }) => { await new Promise<void>((resolve) => { release = resolve; }); say('Done.'); };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.stop(chat);
    world.chatRefuses = 'Please sign in';
    const before = world.chatStarts.length;
    release();
    await vi.waitFor(() => expect(world.chatStarts).toHaveLength(before + 4), soon);
    await pause(400);
    expect(world.chatStarts).toHaveLength(before + 4);

    delete world.chatRefuses;
    await world.manager.send(chat, { text: 'I signed in again' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/finished a turn[^]*I signed in again$/), soon);
  });

  it('gives back what a message carried when that message could not be sent', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world, 'Fix it', { proactivity: 'off' });
    await vi.waitFor(() => expect(world.state().events).toHaveLength(1), soon);
    await world.manager.stop(chat);
    world.chatRefuses = 'Please sign in';
    await expect(world.manager.send(chat, { text: 'How is it going?' })).rejects.toThrow('Please sign in');
    delete world.chatRefuses;
    await world.manager.send(chat, { text: 'And now?' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/finished a turn[^]*And now\?$/), soon);
  });

  it('tells an update again when the app closed before the bot had dealt with it', async () => {
    const world = await makeWorld();
    world.chat = () => new Promise(() => undefined);
    await withJob(world);
    await vi.waitFor(() => expect(updates(world)).toHaveLength(1), soon);
    const again = await world.restart();
    await vi.waitFor(() => expect(updates(again)).toHaveLength(1), soon);
    expect(updates(again)[0]).toContain('finished a turn');
    await pause(100);
    expect(updates(again)).toHaveLength(1);
  });

  it('B-24: does not repeat an update whose turn finished just before the app went away', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(updates(world)).toHaveLength(1), soon);
    await vi.waitFor(() => expect(world.state().events).toEqual([]), soon);
    const item = (await world.items(chat)).findLast((entry) => entry.kind === 'user')!.id;
    await world.close();
    // As a crash between the end of that turn and the next save leaves it.
    const file = path.join(world.dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { bots: { id: string }[]; events: object[] };
    saved.events = [{ id: 'ev_1', botId: saved.bots[0]!.id, key: 'k', title: 'Old news', text: 'Heard already.', given: { item }, at: 1 }, { id: 'ev_2', botId: saved.bots[0]!.id, key: 'l', title: 'News', text: 'Never sent.', at: 1 }];
    await fs.writeFile(file, JSON.stringify(saved));
    const again = await world.restart();
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('Never sent.'), soon);
    expect(again.chatTurns.join('\n')).not.toContain('Heard already.');
  });

  it.each([false, true])('tells an update again when its harness crashed in the middle of it and said nothing about that (a message was waiting: %s)', async (waiting) => {
    const world = await makeWorld();
    world.leavesOpen = true;
    let crash: (() => void) | undefined;
    world.chat = ({ text, ctx }) => {
      if (!text.startsWith('Updates from') || crash) return;
      return new Promise<void>(() => { crash = () => ctx.emit({ type: 'status', status: 'stopped', detail: 'pi exited (1)' }); });
    };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(crash).toBeDefined(), soon);
    if (waiting) await world.manager.send(chat, { text: 'And another thing', mode: 'queue' });
    crash!();
    await vi.waitFor(() => expect(world.chatTurns.filter((text) => text.includes('Done.'))).toHaveLength(2), soon);
    await vi.waitFor(() => expect(world.state().events).toEqual([]), soon);
    expect(world.manager.get(chat)?.queued).toBe(0);
  });

  it('looks again at what a failed check-in was about to say', async () => {
    const world = await makeWorld();
    await known(world);
    issues(world);
    comeBack(world);
    await learned(world, 0);
    issues(world, 7);
    world.chat = () => { throw new Error('Overloaded'); };
    comeBack(world);
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(1), soon);
    await pause();
    world.chat = () => undefined;
    comeBack(world);
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(2), soon);
    expect(world.chatTurns[1]).toContain('Issue 7');
    await learned(world, 1);
  });
});

describe('a conversation the app may not prompt', () => {
  it('tells the user about its job’s news, and does not show the bot as deciding', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world, 'Delegate', { harness: 'antigravity' });
    await vi.waitFor(() => expect(world.notify).toHaveBeenCalledWith(chat, 'Desktop Dev', 'Delegate has an update. Write to the bot to carry on.', 'turnCompleted'), soon);
    // Only the user's own messages may start a turn here, so none did.
    expect(world.chatTurns).toHaveLength(1);
    // The notification goes out while the job still files its turn, which counts as work until it is done.
    await vi.waitFor(() => expect(world.service.snapshot().jobs.find((entry) => entry.id === job.id)?.live?.next).toBe('unread'), soon);
    await world.manager.send(chat, { text: 'And?' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('finished a turn'), soon);
  });

  it('sets no reminder or routine that could never fire', async () => {
    const world = await makeWorld();
    const answers: { ok: boolean; text: string }[] = [];
    world.chat = async ({ call }) => {
      answers.push(await call('follow_up', { in: '30m', note: 'the checks' }));
      answers.push(await call('schedule', { name: 'Morning', at: '09:00', task: 'Review' }));
    };
    const bot = await world.service.create(world.profile({ harness: 'antigravity' }));
    await world.manager.send(bot.chatSessionId!, { text: 'Check back later.' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers.map((answer) => answer.ok)).toEqual([false, false]);
    expect(answers[0]!.text).toContain('Antigravity');
    expect(await world.routines.list(bot.chatSessionId!)).toEqual([]);
  });

  it('does not tell an Antigravity bot that updates arrive by themselves', () => {
    const told = (harness: 'antigravity' | 'claude') => chatInstructions({ name: 'A', role: '', memory: [], harness } as never, []);
    expect(told('claude')).toContain('Updates arrive automatically');
    expect(told('antigravity')).not.toContain('Updates arrive automatically');
    expect(told('antigravity')).toContain('Never say you will carry on by yourself');
  });
});

describe('a message while the bot is busy', () => {
  it('B-22 and B-25: waits for a turn of its own, with the user’s authority, the newest memory and the news meant for it', async () => {
    const world = await makeWorld();
    const bot = await known(world);
    const chat = bot.chatSessionId!;
    issues(world);
    comeBack(world);
    await learned(world, 0);
    issues(world, 9);
    const answers: Record<string, string> = {};
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    world.chat = async ({ text, call }) => {
      if (text.includes('A check-in')) {
        await held;
        answers.checkin = (await call('start_job', { project: 'repo', title: 'Own idea', brief: 'x' })).text;
      } else if (text.includes('Please do it')) answers.user = (await call('start_job', { project: 'repo', title: 'Asked for', brief: 'x' })).text;
    };
    comeBack(world);
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('A check-in'), soon);
    await world.manager.send(chat, { text: 'Please do it', mode: 'queue' });
    expect(world.manager.get(chat)?.queued).toBe(1);
    expect((await world.items(chat)).at(-1)).toMatchObject({ kind: 'user', text: 'Please do it' });
    await world.service.setMemory(bot.id, 'Learned meanwhile.');
    await pause();
    expect(world.chatTurns.at(-1), 'it does not cut in').toContain('A check-in');
    release();
    await vi.waitFor(() => expect(answers.user).toContain('on its way'), soon);
    expect(answers.checkin).toContain('A check-in can only');
    expect(world.chatStarts.at(-1)).toContain('Learned meanwhile.');
    expect(world.manager.get(chat)?.queued).toBe(0);
  });

  it('B-24: keeps news that came with a waiting message until that message is dealt with', async () => {
    const world = await makeWorld();
    let release: () => void = () => undefined;
    world.job = async ({ say }) => { await new Promise<void>((resolve) => { release = resolve; }); say('All done.'); };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    let finish: () => void = () => undefined;
    world.chat = ({ text }) => text.includes('Long one') ? new Promise<void>((resolve) => { finish = resolve; }) : text.includes('Then this') ? new Promise<void>(() => undefined) : undefined;
    await world.manager.send(chat, { text: 'Long one' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Long one'), soon);
    release();
    await vi.waitFor(() => expect(world.state().events).toHaveLength(1), soon);
    await world.manager.send(chat, { text: 'Then this', mode: 'queue' });
    finish();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/All done\.[^]*Then this$/), soon);
    await pause();
    expect(world.state().events, 'still unread: its turn has not ended').toHaveLength(1);
    const again = await world.restart();
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('All done.'), soon);
  });

  it('B-22: does not slip in while the conversation is still starting', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    const chat = bot.chatSessionId!;
    let open: () => void = () => undefined;
    let finish: () => void = () => undefined;
    world.chatOpening = new Promise<void>((resolve) => { open = resolve; });
    world.chat = ({ text }) => text.endsWith('First') ? new Promise<void>((resolve) => { finish = resolve; }) : undefined;
    const first = world.manager.send(chat, { text: 'First' });
    await vi.waitFor(() => expect(world.chatStarts).toHaveLength(1), soon);
    await world.manager.send(chat, { text: 'Second', mode: 'queue' });
    await world.manager.send(chat, { text: 'Third', mode: 'queue' });
    open();
    await first;
    await pause();
    expect(world.chatTurns).toEqual(['First']);
    // An edit makes the next one start a new runtime, which goes idle before it is asked anything.
    await world.service.setMemory(bot.id, 'New.');
    finish();
    await vi.waitFor(() => expect(world.chatTurns).toEqual(['First', 'Second', 'Third']), soon);
    expect(world.chatStarts).toHaveLength(2);
    expect((await world.items(chat)).filter((item) => item.kind === 'turn')).toHaveLength(3);
  });

  it('B-22: gives a turn the user’s authority only if it began with their message', async () => {
    const world = await makeWorld();
    let go: () => void = () => undefined;
    let end: () => void = () => undefined;
    world.interrupting = new Promise<void>((resolve) => { end = resolve; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.startsWith('Updates from')) await new Promise<void>((resolve) => { go = resolve; });
      if (/^Updates from|dark mode$/.test(text)) answers.push((await call('start_job', { project: 'repo', title: 'Dark mode', brief: 'Dark mode' })).text);
      if (text.startsWith('Updates from')) await new Promise(() => undefined);
    };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/^Updates from/), soon);
    await world.manager.send(chat, { text: 'Add dark mode', mode: 'steer' });
    go();
    await vi.waitFor(() => expect(answers[0]).toContain('Only the user starts work'), soon);
    end();
    await vi.waitFor(() => expect(answers[1]).toContain('on its way'), soon);
  });

  it('B-22: what the user writes in a job’s own session gives its bot no authority', async () => {
    const world = await makeWorld();
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.startsWith('Updates from')) return;
      await new Promise<void>((resolve) => { go = resolve; });
      answers.push((await call('start_job', { project: 'repo', title: 'Dark mode', brief: 'Dark mode' })).text);
    };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/^Updates from/), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Rename it too' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Rename it too'), soon);
    go();
    await vi.waitFor(() => expect(answers[0]).toContain('Only the user starts work'), soon);
  });

  it('B-24: knows after a restart that a steered message was answered, though steering ended another turn first', async () => {
    const world = await makeWorld();
    let release: () => void = () => undefined;
    world.job = async ({ say }) => { await new Promise<void>((resolve) => { release = resolve; }); say('All done.'); };
    const { botId, chat } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    let finish: () => void = () => undefined;
    world.chat = ({ text }) => new Promise<void>((resolve) => { if (text.endsWith('This first')) finish = resolve; });
    await world.manager.send(chat, { text: 'Long one' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Long one'), soon);
    release();
    await vi.waitFor(() => expect(world.state().events).toHaveLength(1), soon);
    await world.manager.send(chat, { text: 'This first', mode: 'steer' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/All done\.[^]*This first$/), soon);
    await vi.waitFor(async () => expect(world.state().events[0]?.given?.after).toBe((await world.items(chat)).findLast((item) => item.kind === 'turn')?.id), soon);
    const [event] = world.state().events;
    finish();
    await vi.waitFor(() => expect(world.state().events).toEqual([]), soon);
    await world.close();
    const file = path.join(world.dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { events: object[] };
    saved.events = [event!, { id: 'ev_x', botId, key: 'x', title: 'News', text: 'Never sent.', at: 1 }];
    await fs.writeFile(file, JSON.stringify(saved));
    const again = await world.restart();
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('Never sent.'), soon);
    expect(again.chatTurns.join('\n')).not.toContain('All done.');
  });

  it('says so when a waiting message is dropped with the session', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    world.chat = () => new Promise(() => undefined);
    await world.manager.send(bot.chatSessionId!, { text: 'First' });
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(1), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Second', mode: 'queue' });
    await world.manager.stop(bot.chatSessionId!);
    expect((await world.items(bot.chatSessionId!)).some((item) => item.kind === 'info' && item.text.includes('A waiting message was not sent'))).toBe(true);
    expect(world.manager.get(bot.chatSessionId!)?.queued).toBe(0);
    expect(world.chatTurns).toHaveLength(1);
  });
});

describe('suggestions', () => {
  async function suggested(world: World) {
    world.chat = async ({ text, call }) => {
      if (text.includes('Suggest')) await call('suggest', { project: 'repo', title: 'Tidy tests', reason: 'They are slow.', brief: 'Make them fast.' });
    };
    const bot = await world.service.create(world.profile());
    await world.manager.send(bot.chatSessionId!, { text: 'Suggest something' });
    await vi.waitFor(() => expect(world.service.snapshot().suggestions).toHaveLength(1), soon);
    return { bot, suggestion: world.service.snapshot().suggestions[0]! };
  }

  it('B-21: Start opens the job as the user’s own request', async () => {
    const world = await makeWorld();
    const { bot, suggestion } = await suggested(world);
    expect((await world.items(bot.chatSessionId!)).some((item) => item.kind === 'info' && item.botSuggestion === suggestion.id)).toBe(true);
    await world.service.answerSuggestion(suggestion.id, 'started');
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Make them fast.']), soon);
    expect(world.jobOf('Tidy tests').botId).toBe(bot.id);
    await expect(world.service.answerSuggestion(suggestion.id, 'later')).rejects.toThrow('already answered');
  });

  it('B-21: stays open when it could not be started, or remembered', async () => {
    const world = await makeWorld();
    const { bot, suggestion } = await suggested(world);
    const folders = world.settings.folders.splice(0);
    await expect(world.service.answerSuggestion(suggestion.id, 'started')).rejects.toThrow('no longer covers');
    world.settings.folders.push(...folders);
    for (let n = 0; n < 100; n++) await world.service.setMemory(bot.id, `Memory ${n}`);
    await expect(world.service.answerSuggestion(suggestion.id, 'never')).rejects.toThrow('memory is full');
    expect(world.service.snapshot().suggestions[0]?.state).toBe('open');
    await world.service.answerSuggestion(suggestion.id, 'started');
    expect(world.service.snapshot()).toMatchObject({ suggestions: [{ state: 'started' }], jobs: [{ title: 'Tidy tests' }] });
  });

  it('B-21: Don’t suggest this becomes an editable memory, and the bot cannot offer it again', async () => {
    const world = await makeWorld();
    const { bot, suggestion } = await suggested(world);
    await world.service.answerSuggestion(suggestion.id, 'never');
    expect(world.service.snapshot().bots[0]!.memory).toMatchObject([{ by: 'you', text: 'Don’t suggest “Tidy tests” or work like it.' }]);
    let again = '';
    world.chat = async ({ call }) => { again = (await call('suggest', { project: 'repo', title: 'tidy  Tests', reason: 'x', brief: 'x' })).text; };
    await world.manager.send(bot.chatSessionId!, { text: 'Anything else?' });
    await vi.waitFor(() => expect(again).toContain('asked not to be offered this again'), soon);
  });
});

describe('what a turn may do', () => {
  it('follows who started it, whatever the bot says', () => {
    expect(refusal('start_job', 'user')).toBeUndefined();
    expect(refusal('start_job', 'schedule')).toBeUndefined();
    expect(refusal('start_job', 'update')).toContain('Only the user');
    expect(refusal('message_job', 'update')).toBeUndefined();
    expect(refusal('schedule', 'schedule')).toContain('Only the user');
    for (const origin of ['schedule', 'update', 'checkin'] as const) {
      expect(refusal('delete_routine', origin)).toBeTruthy();
      expect(refusal('list_routines', origin)).toBeUndefined();
    }
    for (const tool of ['start_job', 'add_session', 'message_job', 'stop_job', 'request_merge', 'finish_job', 'remember', 'forget', 'follow_up', 'schedule'] as const) {
      expect(refusal(tool, 'checkin')).toContain('A check-in');
    }
    for (const tool of ['list_jobs', 'read_job', 'project_status', 'nothing_to_report', 'suggest', 'ask_decision', 'withdraw_decision'] as const) expect(refusal(tool, 'checkin')).toBeUndefined();
  });

  it('lists only own repeating routines and deletes one exact duplicate across restart', async () => {
    const world = await makeWorld();
    const chat = (await world.service.create(world.profile())).chatSessionId!;
    const other = (await world.service.create(world.profile({ name: 'Other' }))).chatSessionId!;
    const replies: { ok: boolean; text: string }[] = [];
    world.chat = async ({ call }) => {
      await call('schedule', { name: 'Review', every: '15m', task: 'Private prompt' });
      if (world.state().schedules.length < 3) return;
      await call('follow_up', { in: '30m', note: 'later' });
      const [foreign, keep, remove] = world.state().schedules;
      await world.routines.pause(chat, keep!);
      replies.push(await call('list_routines'));
      for (const id of [foreign, 'Review', (await world.routines.list(chat)).find((r) => r.kind === 'in')!.id, remove, remove]) {
        replies.push(await call('delete_routine', { id }));
      }
    };
    for (const [index, session] of [other, chat, chat].entries()) {
      await world.manager.send(session, { text: index === 2 ? 'Schedule Review again and delete just the new one' : 'Schedule Review' });
      await vi.waitFor(() => {
        expect(index === 2 ? replies.length : world.state().schedules.length).toBe(index === 2 ? 6 : index + 1);
        expect(world.manager.get(session)?.status).toBe('idle');
      }, soon);
    }
    const [foreign, keep] = world.state().schedules;
    const remaining = await world.routines.list(chat);
    expect(replies.map((r) => r.ok)).toEqual([true, false, false, false, true, false]);
    const listing = replies[0]!.text;
    expect(listing).toContain(keep);
    expect(listing).toContain('15m');
    expect(listing).toContain('paused');
    expect(listing).not.toContain(foreign);
    expect(listing).not.toContain('Private prompt');
    expect(listing).not.toContain('Follow-up');
    expect(listing.match(/Review/g)).toHaveLength(2);
    const restarted = await world.restart();
    await restarted.routines.start();
    expect(restarted.state().schedules).toEqual([foreign, keep]);
    expect((await restarted.routines.list(other)).map((r) => r.id)).toEqual([foreign]);
    expect(remaining).toMatchObject([{ id: keep, paused: true }, { kind: 'in' }]);
    expect(await restarted.routines.list(chat)).toEqual(remaining);
  });

  it('does not let a routine wake prompt an existing Antigravity job', async () => {
    const world = await makeWorld();
    const answers: boolean[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.includes('Check again')) return;
      const job = world.jobOf('Delegate').id;
      answers.push((await call('message_job', { job, text: 'Review' })).ok);
      answers.push((await call('add_session', { job, brief: 'Review' })).ok);
    };
    const { chat } = await withJob(world, 'Delegate', { jobHarness: 'antigravity' });
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.deliverRoutine(chat, { id: 'r_fedcba9876543210', name: 'Follow-up', prompt: 'Check again' }, 'now');
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers).toEqual([false, false]);
  });

  it('does not turn a scheduled check into an Antigravity job', async () => {
    const world = await makeWorld();
    let answer = '';
    world.chat = async ({ text, call }) => {
      if (text.includes('Every morning')) await call('schedule', { name: 'Morning', at: '09:00', task: 'Review' });
      else answer = (await call('start_job', { project: 'repo', title: 'Scheduled', brief: 'Review' })).text;
    };
    const bot = await world.service.create(world.profile({ jobHarness: 'antigravity' }));
    const chat = bot.chatSessionId!;
    await world.manager.send(chat, { text: 'Every morning, review.' });
    await vi.waitFor(() => expect(world.state().schedules).toHaveLength(1), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.deliverRoutine(chat, { id: world.state().schedules[0]!, name: 'Morning', prompt: 'Review' }, 'now');
    await vi.waitFor(() => expect(answer).not.toBe(''), soon);
    expect(answer).toContain('Antigravity');
    expect(world.state().jobs).toHaveLength(0);
  });

  it('gives a schedule the user asked for the user’s authority, and the bot’s own follow-up none', async () => {
    const world = await makeWorld();
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.includes('Every morning')) {
        await call('schedule', { name: 'Morning', at: '09:00', task: 'Look at the open work.' });
        await call('follow_up', { in: '30m', note: 'the deploy' });
      } else answers.push((await call('start_job', { project: 'repo', title: `From ${answers.length}`, brief: 'x' })).text);
    };
    const bot = await world.service.create(world.profile());
    const chat = bot.chatSessionId!;
    await world.manager.send(chat, { text: 'Every morning, look at the open work' });
    const free = () => vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await pause();
    await free();
    await world.manager.deliverRoutine(chat, { id: world.state().schedules[0]!, name: 'Morning', prompt: 'Look at the open work.' }, 'now');
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    await free();
    await world.manager.deliverRoutine(chat, { id: 'r_fedcba9876543210', name: 'Follow-up', prompt: 'the deploy' }, 'now');
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(1), soon);
    expect(answers[0]).toContain('on its way');
    expect(answers[1]).toContain('Only the user starts work');
  });
});

it('hands a job’s bot context and rules to the job, and never the bot’s tools', async () => {
  const world = await makeWorld();
  const { job } = await withJob(world, 'Fix it', { role: 'Prefer small changes.' });
  const text = world.service.instructions(world.sessionOf(job))!;
  expect(text).toContain('Prefer small changes.');
  expect(text).toContain(job.worktree!.branch);
  expect(await world.service.tools(job.sessionIds[0]!, () => true)).toEqual([]);
});
