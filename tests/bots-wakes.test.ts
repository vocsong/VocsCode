/** When a bot speaks up by itself: check-ins, suggestions, memory and schedules (B-19 to B-22). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AWAY_MS, CHECK_IN_EVERY_MS } from '../src/main/bots/wakes';
import { refusal, userAllowedMerge } from '../src/main/bots/tools';
import type { GitIssue, TranscriptItem } from '../src/shared/types';
import { closeWorlds, makeWorld, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const soon = { timeout: 8000, interval: 15 };
const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const issue = (number: number): GitIssue => ({ number, title: `Issue ${number}`, state: 'OPEN', url: `https://github.com/o/r/issues/${number}` });
const issues = (world: World, ...numbers: number[]) => world.github.issues.mockResolvedValue({ issues: numbers.map(issue), fetchedAt: 0 });

/** The first look has been saved, so whatever comes next is new. */
const learned = (world: World, seen: number) => vi.waitFor(() => expect(Object.values(world.state().checkIns).map((look) => look.seen.length)).toEqual([seen]), soon);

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
    await world.service.create(world.profile());
    issues(world, 1, 2);
    comeBack(world);
    await learned(world, 2);
    expect(world.chatTurns).toEqual([]);

    issues(world, 1, 2, 3);
    comeBack(world);
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(1), soon);
    expect(world.chatTurns[0]).toContain('A check-in from Vocs Code');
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
    await world.service.create(world.profile({ name: 'Off', proactivity: 'off' }));
    await world.service.create(world.profile({ name: 'Jobs', proactivity: 'jobs' }));
    await world.service.create(world.profile({ name: 'Asleep', hours: hour < 12 ? { from: 22, to: 23 } : { from: 1, to: 2 } }));
    comeBack(world);
    await world.service.create(world.profile({ name: 'Awake' }));
    comeBack(world, AWAY_MS - 1000);
    await pause();
    expect(world.github.issues).not.toHaveBeenCalled();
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
        answers.second = (await call('suggest', { project: 'repo', title: 'Another', reason: 'Also new.', brief: 'Do it.' })).text;
      } else answers.after = (await call('start_job', { project: 'repo', title: 'Asked for', brief: 'x' })).text;
    };
    const bot = await world.service.create(world.profile());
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
    for (const text of updates(world)) expect(text).toContain('finished a turn');
    world.chat = ({ say }) => say('Back.');
    await world.manager.send(chat, { text: 'Are you there?' });
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    expect(world.chatTurns.at(-1)).toMatch(/finished a turn[^]*Are you there\?$/);
    await pause(100);
    expect(updates(world), 'what it has heard is not repeated').toHaveLength(4);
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

  it('looks again at what a failed check-in was about to say', async () => {
    const world = await makeWorld();
    await world.service.create(world.profile());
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
    for (const tool of ['start_job', 'add_session', 'message_job', 'stop_job', 'request_merge', 'finish_job', 'remember', 'forget', 'follow_up', 'schedule'] as const) {
      expect(refusal(tool, 'checkin')).toContain('A check-in');
    }
    for (const tool of ['list_jobs', 'read_job', 'project_status', 'nothing_to_report', 'suggest'] as const) expect(refusal(tool, 'checkin')).toBeUndefined();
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
    await world.manager.deliverRoutine(chat, { id: 'r_0123456789abcdef', name: 'Morning', prompt: 'Look at the open work.' }, 'now');
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    await free();
    await world.manager.deliverRoutine(chat, { id: 'r_fedcba9876543210', name: 'Follow-up', prompt: 'the deploy' }, 'now');
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(1), soon);
    expect(answers[0]).toContain('on its way');
    expect(answers[1]).toContain('Only the user starts work');
  });

  it('takes a merge instruction only from what the user typed, for this job, and not taken back', () => {
    const at = 1000;
    const typed = (text: string, ts: number, extra = {}): TranscriptItem => ({ id: `u${ts}`, kind: 'user', ts, text, ...extra });
    const items = [
      typed('Merge the old thing.', 10), typed('Fix the flicker and merge it once it’s green.', 900),
      typed('Go ahead and merge it now', 1100, { bot: { name: 'x', kind: 'update' } }), typed('Merge it nightly', 1200, { routine: { id: 'r', name: 'x' } }),
      { id: 'a', kind: 'assistant' as const, ts: 1300, text: 'You said: merge it whenever.' }, typed('Don’t merge the other one. Never merge on Friday!', 1400)
    ];
    expect(userAllowedMerge('merge it once it\'s green', items, at)).toBe(true);
    for (const quote of ['Merge the old thing', 'merge it now', 'Merge it nightly', 'merge it whenever', 'merge the other one', 'merge on Friday', 'Fix the flicker']) {
      expect(userAllowedMerge(quote, items, at), quote).toBe(false);
    }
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
