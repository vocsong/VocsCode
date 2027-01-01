/** A job its bot holds on purpose, told apart from one that waits for the user. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectRecaps } from '../src/main/bots/recaps';
import { jobLine } from '../src/main/bots/prompts';
import { BotStore, emptyState } from '../src/main/bots/store';
import type { BotJobLive } from '../src/shared/bot-activity';
import { jobDetail, jobStatus, type Bot, type BotJob } from '../src/shared/bots';
import type { SessionMeta } from '../src/shared/types';
import { closeWorlds, eventually, makeWorld, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

afterEach(closeWorlds);

const WHY = 'waits until the split has landed';
const pr = { url: 'https://github.com/o/r/pull/7', number: 7, state: 'open', checks: 'passed', merge: 'ready' } as const;
const bot: Bot = {
  id: 'dev', name: 'Dev', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'auto', merge: 'ask', proactivity: 'jobs', hours: { from: 8, to: 20 },
  createdAt: 1, updatedAt: 1, chatSessionId: 's_chat', memory: []
};
const resting = (over: Partial<BotJob> = {}, next: BotJobLive['next'] = 'bot'): BotJob => ({
  id: 'job_ab12cd', botId: 'dev', title: 'Fix the flicker', brief: 'b', projectRoot: '/repo', createdAt: 1, updatedAt: 1, sessionIds: ['s_1'], extras: [],
  autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}, hold: { why: WHY, at: 1 }, live: next ? { next } : {}, ...over
});
const at = (status: SessionMeta['status']) => [{ status } as SessionMeta];
const card = (job: BotJob, status: SessionMeta['status'] = 'idle') => {
  const sessions = at(status);
  const found = jobStatus(job, sessions);
  return { status: found, detail: jobDetail(job, found, sessions) };
};

describe('B-64: a job its bot holds', () => {
  it('says so with the reason, on the card and to the bot', () => {
    const job = resting();
    expect(card(job)).toEqual({ status: 'on-hold', detail: `On hold by the bot: ${WHY}` });
    expect(jobLine(job, at('idle'), bot)).toBe(`job_ab12cd "Fix the flicker" in repo: On hold by the bot: ${WHY}`);
  });

  it('says so with an open pull request too, and how that stands', () => {
    expect(card(resting({ pr: { ...pr, checks: 'failed' } }))).toEqual({ status: 'on-hold', detail: `On hold by the bot: ${WHY} · PR 7 · checks failed` });
  });

  it('never hides what needs the user, or work that goes on', () => {
    const attention = { kind: 'start', text: 'It could not start.', at: 1 } as const;
    expect(card(resting({ attention })).status).toBe('needs-you');
    expect(card(resting(), 'awaiting').status).toBe('needs-you');
    expect(card(resting({ paused: { at: 1, sessions: ['s_1'] }, limit: { needsYou: 'credits' } })).status).toBe('needs-you');
    expect(card(resting({ pr, mergeRequest: { head: 'a', base: 'main', summary: 'x', at: 1, cardId: 'c' } })).status).toBe('needs-you');
    expect(card(resting(), 'running').status).toBe('working');
    expect(card(resting({ outbox: [{ text: 'Go on' }] })).status).toBe('queued');
  });

  it('waits for the user without a hold, or once its bot can’t go on by itself', () => {
    const { hold: _, ...free } = resting({}, 'you');
    expect(card(free)).toEqual({ status: 'idle', detail: 'Nothing is running. Write to the bot to carry on.' });
    expect(card(resting({}, 'you'))).toEqual({ status: 'idle', detail: `Nothing is running. The bot put it on hold (${WHY}), but can’t go on by itself. Write to the bot to carry on.` });
  });

  it('keeps the hold in the file, opens one without it, and drops only a hold it can’t read', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bots-hold-'));
    try {
      const { live: _, ...job } = resting();
      const file = new BotStore(dir).file;
      const { hold: __, ...old } = job;
      const saved = { ...emptyState(), bots: [bot], jobs: [job, { ...old, id: 'job_000001' }, { ...old, id: 'job_000002', hold: 'later' }] };
      await fs.writeFile(file, JSON.stringify(saved));
      const store = new BotStore(dir);
      await store.load();
      expect(store.problem).toBeUndefined();
      expect(store.current.jobs.map(({ id, hold }) => [id, hold?.why])).toEqual([['job_ab12cd', WHY], ['job_000001', undefined], ['job_000002', undefined]]);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('is one line in the list of what happened, without the reason', () => {
    const { hold, live: _, ...job } = resting();
    const before = { ...emptyState(), bots: [bot], jobs: [job] };
    const after = { ...structuredClone(before), jobs: [{ ...job, ...(hold ? { hold } : {}) }] };
    collectRecaps(before, after);
    expect(after.recaps?.[0]?.rows).toMatchObject([{ text: 'Put on hold', state: 'on-hold' }]);
  });
});

describe('B-64: holding a job with message_job', () => {
  const TITLE = 'Fix the flicker';
  const shown = (world: World) => {
    const job = world.jobOf(TITLE);
    const sessions = job.sessionIds.map((id) => world.manager.get(id)!);
    const status = jobStatus(job, sessions);
    return { status, detail: jobDetail(job, status, sessions) };
  };
  const free = (world: World, chat: string) => eventually(() => { expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); });
  /** The bot makes these calls in one turn, and this is what it hears. */
  async function calls(world: World, chat: string, ...made: [string, object][]) {
    const heard: { ok: boolean; text: string }[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Do it')) for (const [tool, args] of made) heard.push(await call(tool, args)); };
    await world.manager.send(chat, { text: 'Do it' });
    await eventually(() => expect(heard).toHaveLength(made.length));
    await free(world, chat);
    return heard;
  }
  /** At rest, and its bot has heard the report. */
  async function rested(profile = {}) {
    const world = await makeWorld();
    const { chat, job, botId } = await withJob(world, TITLE, profile);
    await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1));
    await free(world, chat);
    await eventually(() => expect(shown(world).status).toBe('idle'));
    return { world, chat, id: job.id, session: job.sessionIds[0]!, botId };
  }

  it('shows the user and the bot the same words, sends nothing, survives a restart, and ends with the next message', async () => {
    const { world, chat, id } = await rested();
    const turns = world.jobTurns.length;
    const [held, list] = await calls(world, chat, ['message_job', { job: id, hold: 'waits until\nthe split has landed.' }], ['list_jobs', {}]);
    expect(held).toMatchObject({ ok: true, text: expect.stringContaining(`“On hold by the bot: ${WHY}”`) });
    // Its bot was in a turn just then, and it is on hold all the same.
    expect(list?.text).toContain(`On hold by the bot: ${WHY}`);
    expect(list?.text).not.toContain('Nothing is running');
    expect(shown(world)).toMatchObject({ status: 'on-hold', detail: expect.stringContaining(`On hold by the bot: ${WHY}`) });
    expect(world.jobTurns).toHaveLength(turns);

    const again = await world.restart();
    await eventually(() => expect(shown(again).status).toBe('on-hold'));
    expect((await calls(again, chat, ['message_job', { job: id, text: 'It has landed. Go on.' }]))[0]).toMatchObject({ ok: true });
    await eventually(() => expect(again.jobTurns.join()).toContain('It has landed. Go on.'));
    expect(again.jobOf(TITLE).hold).toBeUndefined();
    await free(again, chat);
    await eventually(() => expect(shown(again)).toMatchObject({ status: 'idle', detail: expect.stringContaining('Write to the bot to carry on.') }));
  });

  it('ends when the user writes to the job, or stops it', async () => {
    const { world, chat, id, session } = await rested();
    await calls(world, chat, ['message_job', { job: id, hold: WHY }]);
    await world.manager.send(session, { text: 'Carry on by yourself' });
    await eventually(() => expect(world.jobOf(TITLE).hold).toBeUndefined());
    await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns).length).toBeGreaterThan(0));
    await free(world, chat);
    await eventually(() => expect(shown(world).status).toBe('idle'));
    await calls(world, chat, ['message_job', { job: id, hold: WHY }]);
    expect(shown(world).status).toBe('on-hold');
    await world.service.jobAction(id, 'stop');
    expect(shown(world)).toMatchObject({ status: 'idle', detail: expect.stringMatching(/^Stopped\. Write to the bot to carry on\./) });
  });

  it('refuses a hold beside a message, one without a reason, and one for a job that is at work or has ended', async () => {
    const { world, chat, id } = await rested();
    const refused = await calls(world, chat, ['message_job', { job: id, text: 'Go', hold: WHY }], ['message_job', { job: id }], ['message_job', { job: id, hold: ' ' }], ['message_job', { job: id, hold: WHY, mode: 'queue' }]);
    expect(refused.map(({ ok }) => ok)).toEqual([false, false, false, false]);
    let done = () => {};
    world.job = () => new Promise<void>((resolve) => { done = resolve; });
    const [, working] = await calls(world, chat, ['message_job', { job: id, text: 'Go on' }], ['message_job', { job: id, hold: WHY }]);
    expect(working).toMatchObject({ ok: false, text: expect.stringContaining('still at work') });
    expect(world.jobOf(TITLE).hold).toBeUndefined();
    await eventually(() => expect(world.jobTurns.join()).toContain('Go on'));
    done();
    await eventually(() => expect(shown(world).status).toBe('idle'));
    await free(world, chat);
    const [, ended] = await calls(world, chat, ['finish_job', { job: id, outcome: 'done', summary: 'Enough.' }], ['message_job', { job: id, hold: WHY }]);
    expect(ended).toMatchObject({ ok: false });
  });

  it('waits for the user, and says why, once nothing can wake its bot', async () => {
    const { world, chat, id, botId } = await rested();
    await calls(world, chat, ['message_job', { job: id, hold: WHY }]);
    await world.service.update(botId, world.profile({ proactivity: 'off' }));
    expect(shown(world)).toMatchObject({ status: 'idle', detail: expect.stringContaining(`The bot put it on hold (${WHY}), but can’t go on by itself. Write to the bot to carry on.`) });
  });
});
