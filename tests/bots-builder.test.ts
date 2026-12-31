/** Which of a job's sessions follow-ups go to, and what happens once that one is gone (B-48). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotStore } from '../src/main/bots/store';
import { LIMIT_MARGIN } from '../src/shared/bot-limits';
import { jobStatus } from '../src/shared/bots';
import { closeWorlds, eventually, holdSaves, makeWorld, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(closeWorlds);

const TITLE = 'Fix the flicker';
const HOUR = 3_600_000;
/** Long enough for something to go to the wrong session. */
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 250));
const isIdle = (world: World, id: string) => eventually(() => expect(world.manager.get(id)?.status).toBe('idle'));
const status = (world: World) => { const job = world.jobOf(TITLE); return jobStatus(job, job.sessionIds.flatMap((id) => world.manager.get(id) ?? [])); };
const saved = (world: World) => path.join(world.dir, 'data', 'bots.json');
type Raw = { jobs: Record<string, unknown>[] };
async function rewrite(world: World, change: (file: Raw) => void): Promise<void> {
  const file = JSON.parse(await fs.readFile(saved(world), 'utf8')) as Raw;
  change(file);
  await fs.writeFile(saved(world), JSON.stringify(file));
}

/** A job whose first session did the work and whose second reviews it. */
async function withReviewer(world: World) {
  const { chat, job } = await withJob(world);
  await isIdle(world, chat);
  world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) expect(await call('add_session', { job: job.id, brief: 'Review it' })).toMatchObject({ ok: true }); };
  await world.manager.send(chat, { text: 'Get it reviewed' });
  await eventually(() => expect(world.jobTurns).toContain('Review it'));
  await isIdle(world, chat);
  const [builder, reviewer] = world.jobOf(TITLE).sessionIds as [string, string];
  return { chat, id: job.id, builder, reviewer };
}

/** The bot follows up, and this is what it was answered. */
async function followUp(world: World, chat: string, text: string, mode?: 'queue'): Promise<string> {
  const answers: string[] = [];
  world.chat = async (turn) => { if (turn.text.endsWith(`Say: ${text}`)) answers.push((await turn.call('message_job', { job: world.jobOf(TITLE).id, text, ...(mode ? { mode } : {}) })).text); };
  await isIdle(world, chat);
  await world.manager.send(chat, { text: `Say: ${text}` });
  await eventually(() => expect(answers).toHaveLength(1));
  return answers[0]!;
}

async function expectAsked(world: World, kept: string[]): Promise<void> {
  await eventually(() => expect(world.jobOf(TITLE).attention?.text).toMatch(/^The session that did this work is gone\./));
  await aWhile();
  expect(status(world)).toBe('needs-you');
  expect((world.jobOf(TITLE).outbox ?? []).map(({ text }) => text)).toEqual(kept);
}

describe('B-48: the session that did the work is gone and another is not', () => {
  it.each([undefined, 'queue'] as const)('keeps a message (%s) and tells the user and the bot', async (mode) => {
    const world = await makeWorld();
    const { chat, id, builder, reviewer } = await withReviewer(world);
    await world.manager.deleteForBot(builder);
    const before = world.jobTurns.length;
    const answer = await followUp(world, chat, 'Fix the test', mode);
    expect(answer).toMatch(/Not sent.*needs the user.*session that did this work is gone.*Tell the bot how to go on/);
    await expectAsked(world, ['Fix the test']);
    expect(world.jobTurns).toHaveLength(before);
    // The user writing to the bot settles nothing by itself, and a second message is kept too.
    await followUp(world, chat, 'And the docs');
    await expectAsked(world, ['Fix the test', 'And the docs']);
    expect(world.jobTurns).toHaveLength(before);
    expect(JSON.stringify(await world.items(reviewer))).not.toContain('Fix the test');

    // The way on: let go of what was kept, then another session on the same work.
    const done: boolean[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Go on')) done.push((await call('stop_job', { job: id })).ok, (await call('add_session', { job: id, brief: 'Carry it on' })).ok); };
    await isIdle(world, chat);
    await world.manager.send(chat, { text: 'Go on' });
    await eventually(() => expect(done).toEqual([true, true]));
    await eventually(() => expect(world.jobTurns).toContain('Carry it on'));
    await aWhile();
    expect(world.jobOf(TITLE).attention).toBeUndefined();
    expect(world.jobOf(TITLE)).toMatchObject({ builderSessionId: builder });
    await world.service.jobAction(id, 'drop');
    expect(world.jobOf(TITLE).ended?.outcome).toBe('dropped');
  });

  it('does not steer a reviewer that is at work', async () => {
    const world = await makeWorld();
    world.job = ({ text, say }) => text === 'Review it' ? new Promise<void>(() => undefined) : say('Done.');
    const { chat, builder, reviewer } = await withReviewer(world);
    await world.manager.deleteForBot(builder);
    expect(await followUp(world, chat, 'Fix the test')).toContain('Not sent');
    await expectAsked(world, ['Fix the test']);
    expect(world.manager.get(reviewer)?.status).toBe('running');
    expect((await world.items(reviewer)).some((item) => item.kind === 'turn')).toBe(false);
  });

  it('keeps what waited in the outbox, and tells the bot', async () => {
    const world = await makeWorld();
    let finish: () => void = () => undefined;
    world.job = ({ text, say }) => text === 'Review it' ? new Promise<void>((resolve) => { finish = resolve; }) : say('Done.');
    const { chat, builder } = await withReviewer(world);
    await followUp(world, chat, 'Fix the test', 'queue');
    await world.manager.deleteForBot(builder);
    const before = world.jobTurns.length;
    finish();
    await expectAsked(world, ['Fix the test']);
    expect(world.jobTurns).toHaveLength(before);
    await eventually(() => expect(world.chatTurns.join('\n')).toContain('Its card says: The session that did this work is gone.'));
  });

  it('does not carry on in the reviewer after a usage limit', async () => {
    const world = await makeWorld();
    const { chat, builder, reviewer } = await withReviewer(world);
    await isIdle(world, reviewer);
    world.job = () => { throw new Error('success: You\'ve hit your limit'); };
    await followUp(world, chat, 'Try it');
    await eventually(() => expect(world.jobOf(TITLE).paused?.sessions).toEqual([builder]));
    await followUp(world, chat, 'Fix the test');
    await world.manager.deleteForBot(builder);
    world.job = ({ say }) => say('Done.');
    const before = world.jobTurns.length;
    world.clock.now += 6 * HOUR + LIMIT_MARGIN[1];
    await expectAsked(world, ['Fix the test']);
    expect(world.jobTurns).toHaveLength(before);
  });

  it('asks after a restart instead of sending what waited to the reviewer', async () => {
    let world = await makeWorld();
    world.job = ({ text, say }) => text === 'Review it' ? new Promise<void>(() => undefined) : say('Done.');
    const { chat, builder, reviewer } = await withReviewer(world);
    await followUp(world, chat, 'Fix the test', 'queue');
    await world.manager.deleteForBot(builder);
    world = await world.restart();
    await expectAsked(world, ['Fix the test']);
    expect(world.jobTurns.join('\n')).not.toContain('Fix the test');
    expect(world.jobOf(TITLE)).toMatchObject({ builderSessionId: builder, sessionIds: [builder, reviewer] });
  });
});

describe('B-48: jobs on file', () => {
  it('keeps what a test puts on file, whatever the closed world was still saving', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    const saves = holdSaves(world, (draft) => draft.jobs.some(({ stalls }) => !!stalls));
    const late = world.service['ctx'].editJob(job.id, (draft) => { draft.stalls = []; }).then(() => 'saved', () => 'refused');
    await saves.reached;
    await world.close();
    await rewrite(world, ({ jobs }) => { for (const entry of jobs) entry.sessionIds = []; });
    saves.release();
    expect(await late).toBe('refused');
    expect((JSON.parse(await fs.readFile(saved(world), 'utf8')) as Raw).jobs[0]).toMatchObject({ sessionIds: [] });
  });

  it.each([false, true])('reads the first session of an old job as its builder (gone: %s)', async (gone) => {
    let world = await makeWorld();
    const { chat, builder, reviewer } = await withReviewer(world);
    await isIdle(world, reviewer);
    if (gone) await world.manager.deleteForBot(builder);
    await world.close();
    await rewrite(world, ({ jobs }) => { for (const job of jobs) delete job.builderSessionId; });
    world = await makeWorld({ dir: world.dir, clock: world.clock });
    await followUp(world, chat, 'Fix the test');
    if (gone) await expectAsked(world, ['Fix the test']);
    else await eventually(() => expect(world.jobTurns).toEqual(['Fix the test']));
    expect(JSON.stringify(await world.items(reviewer))).not.toContain('Fix the test');
    expect(world.jobOf(TITLE).builderSessionId).toBe(builder);
  });

  it('is the same after an older version saved the file, which drops what it does not know', async () => {
    let world = await makeWorld();
    const { builder } = await withReviewer(world);
    await world.close();
    expect((JSON.parse(await fs.readFile(saved(world), 'utf8')) as Raw).jobs[0]).toMatchObject({ builderSessionId: builder });
    await rewrite(world, ({ jobs }) => { for (const job of jobs) { delete job.builderSessionId; (job.sessionIds as string[]).push('s_added_there'); } });
    const store = new BotStore(path.join(world.dir, 'data'));
    await store.load();
    expect(store.current.jobs[0]?.builderSessionId).toBe(builder);
    world = await makeWorld({ dir: world.dir });
    expect(world.jobOf(TITLE).builderSessionId).toBe(builder);
  });

  it('takes the only session of a job that lost its list, and picks none of several, even after an older version', async () => {
    let world = await makeWorld();
    const { builder, reviewer } = await withReviewer(world);
    await isIdle(world, reviewer);
    await world.close();
    const forget = ({ jobs }: Raw) => { for (const job of jobs) { delete job.builderSessionId; job.sessionIds = []; } };
    await rewrite(world, forget);
    world = await makeWorld({ dir: world.dir });
    await eventually(() => expect(world.jobOf(TITLE).attention?.text).toMatch(/^It can’t be told which of its sessions did this work\./));
    const picked = world.jobOf(TITLE).builderSessionId!;
    expect([builder, reviewer]).not.toContain(picked);
    expect(world.jobOf(TITLE).sessionIds).toEqual(expect.arrayContaining([builder, reviewer]));
    await world.close();
    await rewrite(world, ({ jobs }) => { for (const job of jobs) delete job.builderSessionId; });
    world = await makeWorld({ dir: world.dir });
    expect(world.jobOf(TITLE).builderSessionId).toBe(picked);

    await world.manager.deleteForBot(reviewer);
    await world.close();
    await rewrite(world, forget);
    world = await makeWorld({ dir: world.dir });
    await eventually(() => expect(world.jobOf(TITLE)).toMatchObject({ builderSessionId: builder, sessionIds: [builder] }));
  });
});
