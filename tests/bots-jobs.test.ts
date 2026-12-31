/** Bots end to end below the window: jobs, updates, merging and cleanup (spec 2026-12-26, B-01 to B-18). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotStore } from '../src/main/bots/store';
import { saveRestorePoint } from '../src/main/bots/worktrees';
import { UNCONFIRMED } from '../src/main/git/pr-merge';
import { jobStatus } from '../src/shared/bots';
import type { PrFacts } from '../src/main/git';
import type { TranscriptItem } from '../src/shared/types';
import { closeWorlds, eventually, git, makeWorld, there, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
/** What storing an attachment, or taking a harness back to an earlier message, waits for. */
const { slow } = vi.hoisted(() => ({ slow: {} as { until?: Promise<void> | undefined } }));
vi.mock('../src/main/message-files', async (original) => ({ ...await original<object>(), retainMessageFiles: async () => { await slow.until; return []; } }));

const soon = { timeout: 10_000, interval: 15 };
const status = (world: World, title: string) => {
  const job = world.jobOf(title);
  return jobStatus(job, job.sessionIds.map((id) => world.manager.get(id)!));
};

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

describe('a bot and its conversation', () => {
  it('B-01: persists with its memory, and runs nothing until it is written to', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile({ projects: [world.repo] }));
    await world.service.setMemory(bot.id, 'Keep summaries short.');
    expect(world.chatTurns).toEqual([]);
    expect(world.settings.folders).toEqual([world.repo]);

    const again = await world.restart();
    const [saved] = again.service.snapshot().bots;
    expect(saved).toMatchObject({ id: bot.id, name: 'Desktop Dev', chatSessionId: bot.chatSessionId, memory: [{ text: 'Keep summaries short.', by: 'you' }] });
    expect(again.manager.get(bot.chatSessionId!)).toMatchObject({ title: 'Desktop Dev', bot: { botId: bot.id, role: 'chat' } });
    expect(again.service.instructions(again.manager.get(bot.chatSessionId!)!)).toContain('Keep summaries short.');
    expect(again.chatTurns).toEqual([]);
  });

  it.each(['pi', 'claude'] as const)('loads PR and question rules for %s chats and jobs without changing the profile', async (harness) => {
    const world = await makeWorld();
    const role = 'Check accessibility first.';
    let worker: string | undefined;
    let conversation: string | undefined;
    world.job = async ({ ctx, say }) => { worker = await ctx.appInstructions?.(); say('Done.'); };
    world.chat = async ({ ctx }) => { conversation = await ctx.appInstructions?.(); };
    const { chat, job } = await withJob(world, 'Fix contrast', { harness, role });
    await world.manager.send(chat, { text: 'Status?' });
    await eventually(() => expect(conversation).toBeTruthy());
    const again = await world.restart();
    expect(again.service.snapshot().bots[0]).toMatchObject({ role, memory: [] });
    const loaded = (id: string) => again.service.instructions(again.manager.get(id!)!);
    for (const prompt of [conversation, worker, loaded(chat), loaded(job.sessionIds[0]!)]) {
      expect(prompt).toContain(role);
      expect(prompt).toContain('ready for review');
      expect(prompt).toContain('OPEN');
      expect(prompt).toContain('isDraft=false');
      expect(prompt).toMatch(/one question (at a time|per card)/i);
      expect(prompt).toMatch(/approval cards|a merge card, a permission prompt/);
    }
    expect(conversation).toContain(harness === 'pi' ? 'ask_user' : 'AskUserQuestion');
    expect(conversation).toContain('skipped');
    expect(worker).not.toMatch(/ask_user|AskUserQuestion/);
    expect(worker).toContain('Don’t merge');
  });

  it('B-03: gives the conversation a read-only gate and only its own tools, and jobs their ordinary access', async () => {
    const world = await makeWorld();
    const seen: Record<string, unknown> = {};
    world.chat = async ({ ctx }) => { seen.chat = [ctx.permissionMode(), ctx.conversationOnly, (await ctx.mcpServers()).map(({ def }) => def.id)]; };
    world.job = ({ ctx, say }) => { seen.job = [ctx.permissionMode(), ctx.conversationOnly]; say('Done.'); };
    const { chat } = await withJob(world);
    await world.manager.send(chat, { text: 'What is up?' });
    await vi.waitFor(() => expect(seen.chat).toEqual(['plan', true, ['vocs-bots']]), soon);
    expect(seen.job).toEqual(['full-auto', undefined]);
  });

  it('keeps generic session actions away from what the bot owns, but lets a job be forked', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    for (const id of [chat, job.sessionIds[0]!]) {
      await expect(world.manager.delete(id)).rejects.toThrow(/bot/i);
      await expect(world.manager.setArchived(id, true, true)).rejects.toThrow(/bot/i);
      await expect(world.manager.setPermissionMode(id, 'full-auto')).rejects.toThrow(/bot/i);
      await expect(world.manager.patch(id, { bot: undefined })).rejects.toThrow('host-owned');
    }
    expect(await world.manager.deleteMany([chat, job.sessionIds[0]!])).toBe(0);
    expect(world.manager.canHousekeep(job.sessionIds[0]!)).toBe(false);
    await expect(world.manager.fork(chat)).rejects.toThrow('settings');
    expect((await world.manager.fork(job.sessionIds[0]!))?.bot).toBeUndefined();
  });
});

describe('starting work', () => {
  for (const harness of ['claude', 'pi', 'antigravity'] as const) {
    for (const jobHarness of [undefined, 'claude', 'pi', 'antigravity'] as const) {
      it(`dispatches and reloads ${harness} → ${jobHarness ?? 'same'}`, async () => {
        const world = await makeWorld();
        const { chat, job } = await withJob(world, 'Matrix', {
          harness, ...(jobHarness ? { jobHarness } : {}), permissionMode: 'ask',
          model: { provider: harness, model: 'chat-only' }
        });
        expect(world.manager.get(chat)?.config.harness).toBe(harness);
        const session = world.sessionOf(job);
        expect(session.config.harness).toBe(jobHarness ?? harness);
        expect(session.config.model?.model === 'chat-only').toBe(!jobHarness);
        expect(world.jobTurns).toEqual([expect.stringContaining('Brief for Matrix')]);
        const again = await world.restart();
        expect(again.service.snapshot().bots[0]?.jobHarness).toBe(jobHarness);
        expect(again.jobOf('Matrix').jobHarness).toBe(jobHarness);
        expect(again.manager.get(session.id)?.config.harness).toBe(jobHarness ?? harness);
      });
    }
  }
  it('persists Antigravity for job sessions only and clears the override on reset', async () => {
    const world = await makeWorld();
    const { botId, chat, job } = await withJob(world, 'Delegate', {
      jobHarness: 'antigravity', model: { provider: 'anthropic', model: 'chat-only' }, permissionMode: 'ask'
    });
    expect(world.manager.get(chat)?.config.harness).toBe('claude');
    const session = world.sessionOf(job);
    expect(session.config).toMatchObject({ harness: 'antigravity', permissionMode: 'ask' });
    expect(session.config.model?.model).not.toBe('chat-only');
    expect(session.cwd).toBe(job.worktree!.path);
    expect(world.jobTurns).toEqual([expect.stringContaining('Brief for Delegate')]);
    expect(world.jobTurns[0]).toContain(job.worktree!.branch);
    const again = await world.restart();
    expect(again.service.snapshot().bots[0]?.jobHarness).toBe('antigravity');
    await again.service.update(botId, again.profile());
    expect(again.service.snapshot().bots[0]?.jobHarness).toBeUndefined();
    expect(again.jobOf('Delegate').jobHarness).toBe('antigravity');
    expect(again.manager.get(session.id)?.config.harness).toBe('antigravity');
  });

  it('B-05: opens one worktree, branch and session on the brief, with a live card in the chat', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    const session = world.sessionOf(job);
    expect(session).toMatchObject({ title: 'Fix the flicker', bot: { role: 'job', jobId: job.id }, worktreeBranch: job.worktree!.branch });
    expect(git(session.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe(job.worktree!.branch);
    expect(world.jobTurns).toEqual(['Brief for Fix the flicker']);
    expect(world.settings.recentProjects).toEqual([]);
    const items = await world.items(chat);
    expect(items.filter((item) => item.kind === 'info' && item.botJob === job.id)).toHaveLength(1);
    expect((await world.items(session.id))[0]).toMatchObject({ kind: 'user', bot: { name: 'Desktop Dev', kind: 'brief' } });
  });

  it('B-04: refuses a project the bot does not cover, before anything is created', async () => {
    const world = await makeWorld();
    const other = path.join(world.dir, 'other');
    await fs.mkdir(other);
    world.settings.folders.push(other);
    const bot = await world.service.create(world.profile({ projects: [world.repo] }));
    const answers: string[] = [];
    world.chat = async ({ call }) => {
      for (const project of ['other', other, '../other']) answers.push((await call('start_job', { project, title: 'x', brief: 'x' })).text);
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Work in other' });
    await vi.waitFor(() => expect(answers).toHaveLength(3), soon);
    expect(answers.every((answer) => answer.includes('not one of your projects'))).toBe(true);
    expect(world.service.snapshot().jobs).toEqual([]);
    expect(git(world.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('B-06: gives a job its brief once, even if its turn is over before that is noted down', async () => {
    const world = await makeWorld();
    const jobs = Reflect.get(world.service, 'jobs') as { briefed(id: string, sessionId: string): Promise<unknown> };
    const { briefed } = jobs;
    let save = () => {};
    const saving = new Promise<void>((resolve) => { save = resolve; });
    vi.spyOn(jobs, 'briefed').mockImplementation(async (...args) => { await saving; return briefed.apply(jobs, args); });
    await withJob(world);
    await eventually(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1));
    // Its place is free for others now, so the app looks for what waits for one.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(world.jobTurns).toEqual(['Brief for Fix the flicker']);
    save();
    await eventually(() => expect(world.jobOf('Fix the flicker').briefs ?? {}).toEqual({}));
    expect(world.jobTurns).toHaveLength(1);
  });

  it('B-06: changes capacity live per bot without preempting active jobs', async () => {
    const world = await makeWorld();
    const done = new Map<string, () => void>();
    world.job = ({ text, say }) => new Promise<void>((resolve) => { done.set(text, () => { say('Done.'); resolve(); }); });
    const profile = { ...world.profile(), maxWorkingJobs: 1 };
    const a = await world.service.create(profile);
    const b = await world.service.create({ ...profile, name: 'Second', maxWorkingJobs: 20 });
    world.chat = async ({ text, call }) => {
      for (const prefix of ['Alpha', 'Beta']) if (text.endsWith(prefix)) {
        for (const n of [1, 2, 3]) await call('start_job', { project: 'repo', title: prefix + n, brief: prefix + n });
      }
    };
    await world.manager.send(a.chatSessionId!, { text: 'Alpha' });
    await world.manager.send(b.chatSessionId!, { text: 'Beta' });
    await vi.waitFor(() => expect(done.has('Beta3')).toBe(true), soon);
    expect(status(world, 'Alpha2')).toBe('queued');
    await world.service.update(a.id, { ...profile, maxWorkingJobs: 2 });
    await vi.waitFor(() => expect(done.has('Alpha2')).toBe(true), soon);
    await world.service.update(a.id, profile);
    expect(status(world, 'Alpha1')).toBe('working');
    expect(status(world, 'Alpha2')).toBe('working');
    done.get('Alpha1')!();
    await vi.waitFor(() => expect(status(world, 'Alpha1')).not.toBe('working'), soon);
    expect(status(world, 'Alpha3')).toBe('queued');
    done.get('Alpha2')!();
    await vi.waitFor(() => expect(done.has('Alpha3')).toBe(true), soon);
  });

  it('B-06: queues past three, starts the next when one frees, and holds a job behind another', async () => {
    const world = await makeWorld();
    const waiting: (() => void)[] = [];
    world.job = ({ say }) => new Promise<void>((resolve) => { waiting.push(() => { say('Done.'); resolve(); }); });
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => {
      if (!text.includes('Do five things')) return;
      for (const n of [1, 2, 3, 4]) await call('start_job', { project: 'repo', title: `Job ${n}`, brief: `Brief ${n}` });
      await call('start_job', { project: 'repo', title: 'Later', brief: 'After the first', after: world.jobOf('Job 1').id });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Do five things' });
    await vi.waitFor(() => expect(world.jobTurns).toHaveLength(3), soon);
    expect([1, 2, 3, 4].map((n) => status(world, `Job ${n}`))).toEqual(['working', 'working', 'working', 'queued']);
    waiting.shift()!();
    await vi.waitFor(() => expect(world.jobTurns).toContain('Brief 4'), soon);
    expect(status(world, 'Later')).toBe('queued');
    expect(world.jobTurns).not.toContain('After the first');
  });

  it('B-05: shows a job as working while what it is told is on its way, first and later, and as queued only while it waits', async () => {
    const world = await makeWorld();
    // The window only knows of a job what it was last sent.
    let sent = world.service.snapshot().jobs;
    vi.spyOn(world.service['deps'], 'changed').mockImplementation(() => { sent = world.service.snapshot().jobs; });
    const seen = (title: string) => { const job = sent.find((entry) => entry.title === title)!; return jobStatus(job, job.sessionIds.map((id) => world.manager.get(id)!)); };
    const preamble = Reflect.get(world.manager, 'preamble') as { prepare: (id: string, ...rest: unknown[]) => Promise<unknown> };
    const prepare = preamble.prepare.bind(preamble);
    const held: { title: string; go: () => void }[] = [];
    vi.spyOn(preamble, 'prepare').mockImplementation(async (id, ...rest) => {
      const meta = world.manager.get(id)!;
      if (meta.bot?.role === 'job') await new Promise<void>((go) => { held.push({ title: meta.title, go }); });
      return prepare(id, ...rest);
    });
    let finish: () => void = () => undefined;
    world.job = ({ text }) => text === 'Brief 2' ? new Promise<void>((resolve) => { finish = resolve; }) : undefined;
    const bot = await world.service.create(world.profile({ maxWorkingJobs: 1 }));
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Do two things')) for (const n of [1, 2]) await call('start_job', { project: 'repo', title: `Job ${n}`, brief: `Brief ${n}` });
      if (text.endsWith('Tell the first')) await call('message_job', { job: world.jobOf('Job 1').id, text: 'One more thing' });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Do two things' });
    for (const title of ['Job 1', 'Job 2']) {
      await eventually(() => expect(held.at(-1)?.title).toBe(title));
      expect(world.sessionOf(world.jobOf(title)).status, 'its session is ready and has not begun').toBe('idle');
      expect(seen(title)).toBe('working');
      held.at(-1)!.go();
    }
    await eventually(() => expect(world.jobTurns).toContain('Brief 2'));
    await eventually(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'));
    await world.manager.send(bot.chatSessionId!, { text: 'Tell the first' });
    await eventually(() => expect(world.jobOf('Job 1').outbox).toHaveLength(1));
    await eventually(() => expect(seen('Job 1')).toBe('queued'));
    finish();
    await eventually(() => expect(held).toHaveLength(3));
    expect(world.sessionOf(world.jobOf('Job 1')).status).toBe('idle');
    await eventually(() => expect(seen('Job 1')).toBe('working'));
    held[2]!.go();
    await eventually(() => expect(world.jobTurns.at(-1)).toContain('One more thing'));
  });

  it('B-06: a follow-up waits for a place too, and arrives as one message', async () => {
    const world = await makeWorld();
    const done = new Map<string, () => void>();
    world.job = ({ text, say }) => new Promise<void>((resolve) => { done.set(text, () => { say('Done.'); resolve(); }); });
    const bot = await world.service.create(world.profile());
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.includes('Do four things')) for (const n of [1, 2, 3, 4]) await call('start_job', { project: 'repo', title: `Job ${n}`, brief: `Brief ${n}` });
      if (text.includes('Tell the first')) for (const more of ['One more thing', 'And another']) answers.push((await call('message_job', { job: world.jobOf('Job 1').id, text: more })).text);
      if (text.includes('Add someone')) answers.push((await call('add_session', { job: world.jobOf('Job 1').id, brief: 'Review it' })).text);
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Do four things' });
    await vi.waitFor(() => expect(world.jobTurns).toHaveLength(3), soon);
    done.get('Brief 1')!();
    await vi.waitFor(() => expect(world.jobTurns).toContain('Brief 4'), soon);
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Tell the first' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    for (const answer of answers) expect(answer).toContain('as soon as there is room');
    expect(status(world, 'Job 1')).toBe('queued');
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Add someone' });
    await vi.waitFor(() => expect(answers[2]).toContain('already working'), soon);
    expect(world.jobTurns).toHaveLength(4);
    done.get('Brief 2')!();
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('One more thing\n\nAnd another'), soon);
    await vi.waitFor(() => expect(world.jobOf('Job 1').outbox).toBeUndefined(), soon);
  });

  it('B-06: counts a follow-up from the moment it is sent, so two at once cannot both take the last place', async () => {
    const world = await makeWorld();
    const done = new Map<string, () => void>();
    world.job = ({ text, say }) => new Promise<void>((resolve) => { done.set(text, () => { say('Done.'); resolve(); }); });
    const bot = await world.service.create(world.profile());
    let answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Four things')) for (const n of [1, 2, 3, 4]) await call('start_job', { project: 'repo', title: `Job ${n}`, brief: `Brief ${n}` });
      if (text.endsWith('Tell both')) answers = (await Promise.all([1, 2].map((n) => call('message_job', { job: world.jobOf(`Job ${n}`).id, text: `More ${n}` })))).map((answer) => answer.text);
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Four things' });
    await vi.waitFor(() => expect(world.jobTurns).toHaveLength(3), soon);
    for (const n of [1, 2]) done.get(`Brief ${n}`)!();
    await vi.waitFor(() => { expect(world.jobTurns).toContain('Brief 4'); expect([1, 2].map((n) => status(world, `Job ${n}`))).toEqual(['idle', 'idle']); }, soon);
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Tell both' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers.filter((answer) => answer.startsWith('Sent.'))).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([1, 2, 3, 4].filter((n) => status(world, `Job ${n}`) === 'working')).toHaveLength(3);
  });

  it('lets jobs in a plain folder take turns, since nothing keeps them apart', async () => {
    const world = await makeWorld();
    const plain = path.join(world.dir, 'notes');
    await fs.mkdir(plain);
    world.settings.folders.push(plain);
    const waiting: (() => void)[] = [];
    world.job = ({ say }) => new Promise<void>((resolve) => { waiting.push(() => { say('Done.'); resolve(); }); });
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.includes('Both')) for (const title of ['First', 'Second']) await call('start_job', { project: 'notes', title, brief: title }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Both' });
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['First']), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.jobTurns).toEqual(['First']);
    expect(world.jobOf('First')).toMatchObject({ plain: true });
    expect(world.sessionOf(world.jobOf('First')).cwd).toBe(plain);
    waiting.shift()!();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['First', 'Second']), soon);
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), soon);
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.endsWith('More')) answer = (await call('message_job', { job: world.jobOf('First').id, text: 'One more' })).text; };
    await world.manager.send(bot.chatSessionId!, { text: 'More' });
    await vi.waitFor(() => expect(answer).toContain('as soon as'), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.jobTurns).toEqual(['First', 'Second']);
    waiting.shift()!();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['First', 'Second', 'One more']), soon);
  });

  it.each(['session', 'harness'])('lets the next job into a plain folder when the %s of the one before it would not start', async (what) => {
    const world = await makeWorld();
    const plain = path.join(world.dir, 'notes');
    await fs.mkdir(plain);
    world.settings.folders.push(plain);
    const create = world.manager.createForBot.bind(world.manager);
    let fail: () => void = () => undefined;
    const failing = new Promise<void>((resolve) => { fail = resolve; });
    if (what === 'harness') world.jobRefuses = ({ title }) => title === 'First' ? failing.then(() => 'No room on the disk.') : undefined;
    else vi.spyOn(world.manager, 'createForBot').mockImplementation(async (req, tag) => {
      if (req.title !== 'First') return create(req, tag);
      await failing;
      throw new Error('No room on the disk.');
    });
    const [one, two] = [await world.service.create(world.profile({ name: 'One' })), await world.service.create(world.profile({ name: 'Two' }))];
    world.chat = async ({ text, call }) => { if (text.startsWith('Start ')) await call('start_job', { project: 'notes', title: text.slice(6), brief: text.slice(6) }); };
    await world.manager.send(one.chatSessionId!, { text: 'Start First' });
    await vi.waitFor(() => expect(world.jobOf('First')).toBeDefined(), soon);
    await world.manager.send(two.chatSessionId!, { text: 'Start Second' });
    await vi.waitFor(() => expect(world.jobOf('Second')).toBeDefined(), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.jobTurns).toEqual([]);
    fail();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Second']), soon);
    expect(world.jobOf('First').attention?.text).toContain('No room on the disk');
  });

  it.each(['stopped', 'crashed', 'stopped at its start'])('lets the next job in when the one before it is %s and its harness says nothing about it', async (how) => {
    const world = await makeWorld();
    world.leavesOpen = true;
    if (how === 'stopped at its start') world.jobRefuses = ({ title }) => title === 'First' ? new Promise(() => undefined) : undefined;
    const plain = path.join(world.dir, 'notes');
    await fs.mkdir(plain);
    world.settings.folders.push(plain);
    let crash: () => void = () => undefined;
    world.job = ({ ctx }) => new Promise<void>(() => { crash = () => ctx.emit({ type: 'status', status: 'stopped', detail: 'pi exited (1)' }); });
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.includes('Both')) for (const title of ['First', 'Second']) await call('start_job', { project: 'notes', title, brief: title }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Both' });
    await vi.waitFor(() => { expect(world.sessionOf(world.jobOf('First')).status).toBe(how === 'stopped at its start' ? 'starting' : 'running'); expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'); }, soon);
    expect(world.jobTurns).not.toContain('Second');
    if (how === 'crashed') crash();
    else await world.service.jobAction(world.jobOf('First').id, 'stop');
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Second'), soon);
  });

  it('B-06: steers an active job by default, cutting short its current turn and delivering right away', async () => {
    const world = await makeWorld();
    world.job = ({ text, say }) => text.startsWith('Brief') ? new Promise<void>(() => undefined) : say('Fixed the spacing.');
    const { chat, job } = await withJob(world);
    const answers: string[] = [];
    world.chat = async (turn) => {
      if (turn.text.endsWith('Fix the floating numbers')) answers.push((await turn.call('message_job', { job: job.id, text: 'Fix the floating numbers' })).text);
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Fix the floating numbers' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toMatch(/steering/i);
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Fix the floating numbers']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Fixed the spacing.'), soon);
    expect(world.chatTurns.join('\n')).not.toContain('was stopped');
    expect(world.jobOf('Fix the flicker').outbox).toBeUndefined();
    const items = await world.items(job.sessionIds[0]!);
    expect(items).toContainEqual(expect.objectContaining({ kind: 'user', text: 'Fix the floating numbers', bot: expect.objectContaining({ name: 'Desktop Dev', kind: 'message' }) }));
  });

  it('B-06: steers cleanly when its harness reports an interrupted turn as an error', async () => {
    const world = await makeWorld();
    world.stopsFail = true;
    world.job = ({ text, say }) => text.startsWith('Brief') ? new Promise<void>(() => undefined) : say('Fixed it.');
    const { chat, job } = await withJob(world);
    const answers: string[] = [];
    world.chat = async (turn) => {
      if (turn.text.endsWith('Switch approach')) answers.push((await turn.call('message_job', { job: job.id, text: 'Switch approach' })).text);
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Switch approach' });
    await vi.waitFor(() => expect(answers[0]).toMatch(/steering/i), soon);
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Switch approach']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Fixed it.'), soon);
    expect(world.chatTurns.join('\n')).not.toContain('stopped with an error');
    expect(world.chatTurns.join('\n')).not.toContain('was stopped');
  });

  it('B-06: a steer cuts ahead of an earlier queued follow-up, sends both in order, and survives a restart during interrupt', async () => {
    const world = await makeWorld();
    world.job = ({ text, say }) => text.startsWith('Brief') ? new Promise<void>(() => undefined) : say(`Handled: ${text}`);
    const { chat, job } = await withJob(world);
    const answers: string[] = [];
    world.chat = async (turn) => {
      if (turn.text.endsWith('Queue this')) answers.push((await turn.call('message_job', { job: job.id, text: 'First queued', mode: 'queue' })).text);
      if (turn.text.endsWith('Steer now')) answers.push((await turn.call('message_job', { job: job.id, text: 'Now steer', mode: 'steer' })).text);
      if (turn.text.endsWith('Steer while closing')) answers.push((await turn.call('message_job', { job: job.id, text: 'After restart' })).text);
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Queue this' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toContain('once this turn is over');
    expect(world.jobTurns).toEqual(['Brief for Fix the flicker']);

    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Steer now' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers[1]).toMatch(/steering/i);
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'First queued\n\nNow steer']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Handled: First queued\n\nNow steer'), soon);

    // If the app closes while an interrupt is still in flight, the steering message stays saved and delivers on restart.
    world.job = () => new Promise<void>(() => undefined);
    world.interrupting = new Promise<void>(() => undefined);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Long turn' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Long turn'), soon);
    await world.manager.send(chat, { text: 'Steer while closing' });
    await vi.waitFor(() => expect(answers).toHaveLength(3), soon);
    expect(answers[2]).toMatch(/steering/i);
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobTurns).toEqual(['After restart']), soon);

    // Restarting after a silent brief keeps the replayed brief tagged as a brief and delivers queued follow-ups in order once that turn finishes.
    const silent = await makeWorld();
    silent.job = () => new Promise<void>(() => undefined);
    const { chat: silentChat, job: silentJob } = await withJob(silent);
    const silentAnswers: string[] = [];
    silent.chat = async (turn) => {
      if (turn.text.endsWith('Queue after brief')) silentAnswers.push((await turn.call('message_job', { job: silentJob.id, text: 'Queue after brief', mode: 'queue' })).text);
    };
    await vi.waitFor(() => expect(silent.manager.get(silentChat)?.status).toBe('idle'), soon);
    await silent.manager.send(silentChat, { text: 'Queue after brief' });
    await vi.waitFor(() => expect(silentAnswers[0]).toContain('once this turn is over'), soon);
    const resumed = await silent.restart();
    await vi.waitFor(() => expect(resumed.jobTurns).toEqual(['Brief for Fix the flicker', 'Queue after brief']), soon);
    const resumedTranscript = await resumed.manager.transcript(silentJob.sessionIds[0]!);
    expect(resumedTranscript.filter((item) => item.kind === 'user' && item.bot?.kind === 'brief').length).toBeGreaterThanOrEqual(2);
  });

  it('B-06: steering does not cancel a pending user approval and delivers once the user answers', async () => {
    const world = await makeWorld();
    let approved = false;
    world.job = async ({ text, ctx, say }) => {
      if (text.startsWith('Brief')) {
        const decision = await ctx.requestApproval({ kind: 'command', title: 'Run npm publish', command: 'npm publish', options: [{ id: 'allow', label: 'Allow', kind: 'allow' }] } as never);
        approved = decision.optionId === 'allow';
        await new Promise<void>(() => undefined);
      }
      say('Skipped publish.');
    };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.sessionOf(job).status).toBe('awaiting'), soon);
    const answers: string[] = [];
    world.chat = async (turn) => {
      if (turn.text.endsWith('Skip publishing')) answers.push((await turn.call('message_job', { job: job.id, text: 'Skip publishing' })).text);
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Skip publishing' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toContain('waiting for the user');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.sessionOf(job).status).toBe('awaiting');
    const approval = (await world.items(job.sessionIds[0]!)).find((entry) => entry.kind === 'approval');
    expect(approval?.kind).toBe('approval');
    await world.manager.respondApproval(job.sessionIds[0]!, approval!.id, { optionId: 'allow' });
    await vi.waitFor(() => expect(approved).toBe(true), soon);
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Skip publishing']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Skipped publish.'), soon);
  });

  it('B-06: steers a job that is still starting and rejects an unknown delivery mode', async () => {
    const world = await makeWorld();
    let started: () => void = () => undefined;
    world.jobRefuses = () => new Promise<undefined>((resolve) => { started = () => resolve(undefined); });
    world.job = ({ text, say }) => text.startsWith('Brief') ? new Promise<void>(() => undefined) : say('Caught early.');
    const bot = await world.service.create(world.profile());
    const chat = bot.chatSessionId!;
    const answers: { ok: boolean; text: string }[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Start it')) await call('start_job', { project: 'repo', title: 'Fix the flicker', brief: 'Brief for Fix the flicker' });
      if (text.endsWith('Catch early')) {
        const job = world.jobOf('Fix the flicker');
        answers.push(await call('message_job', { job: job.id, text: 'Bad mode', mode: 'rush' }));
        answers.push(await call('message_job', { job: job.id, text: 'Use new layout' }));
      }
    };
    await world.manager.send(chat, { text: 'Start it' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').sessionIds).toHaveLength(1), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Catch early' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers[0]).toMatchObject({ ok: false });
    expect(answers[1]).toMatchObject({ ok: true, text: expect.stringMatching(/steering/i) });
    started();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Use new layout']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Caught early.'), soon);
  });

  it('B-06: delivers a steered message to the primary session even while a second session is still running, and never drops a stop on that second session', async () => {
    const world = await makeWorld();
    let finishReviewer: () => void = () => undefined;
    world.job = ({ text, say }) => {
      if (text.startsWith('Brief')) return new Promise<void>(() => undefined);
      if (text === 'Review it') return new Promise<void>((resolve) => { finishReviewer = () => { say('Review done.'); resolve(); }; });
      say('Primary fixed.');
      return;
    };
    const { chat, job } = await withJob(world);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Add reviewer')) await call('add_session', { job: job.id, brief: 'Review it' });
      if (text.endsWith('Steer primary')) answers.push((await call('message_job', { job: job.id, text: 'Fix primary now' })).text);
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Add reviewer' });
    await vi.waitFor(() => expect(world.jobTurns).toContain('Review it'), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);

    // Primary and reviewer are both busy: steering primary must deliver right away without waiting for reviewer.
    await world.manager.send(chat, { text: 'Steer primary' });
    await vi.waitFor(() => expect(answers[0]).toMatch(/steering/i), soon);
    await vi.waitFor(() => expect(world.jobTurns).toContain('Fix primary now'), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Primary fixed.'), soon);
    expect(world.sessionOf(world.jobOf('Fix the flicker'), 1).status).toBe('running');

    // Stopping the reviewer while a primary steer interrupt is in flight still records the stop on the job.
    world.job = () => new Promise<void>(() => undefined);
    let releaseInterrupt: () => void = () => undefined;
    world.interrupting = new Promise<void>((resolve) => { releaseInterrupt = resolve; });
    await world.manager.send(job.sessionIds[0]!, { text: 'Another primary turn' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Another primary turn'), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Steer primary' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    await world.manager.stop(world.jobOf('Fix the flicker').sessionIds[1]!);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').halted).toBe(true), soon);
    releaseInterrupt();
    finishReviewer();
  });

  it('B-06: steering delivery respects post-reset account retry spacing via takeJob and wakes through launchReady even while another session runs', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    world.job = ({ text, say }) => text === 'Busy turn' || text === 'Review it' ? new Promise<void>(() => undefined) : say('Done.');
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Add reviewer')) await call('add_session', { job: job.id, brief: 'Review it' });
      if (text.endsWith('Steer later')) answers.push((await call('message_job', { job: job.id, text: 'Wait for spacing' })).text);
    };
    await world.manager.send(chat, { text: 'Add reviewer' });
    await vi.waitFor(() => expect(world.jobTurns).toContain('Review it'), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Busy turn' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Busy turn'), soon);
    const jobs = Reflect.get(world.service, 'jobs') as { limits: { takeJob: () => boolean }; launchReady(botId: string): void };
    let allow = false;
    vi.spyOn(jobs.limits, 'takeJob').mockImplementation(() => allow);
    await world.manager.send(chat, { text: 'Steer later' });
    await vi.waitFor(() => expect(answers[0]).toMatch(/steering/i), soon);
    await vi.waitFor(() => expect(world.sessionOf(job).status).toBe('idle'), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.jobTurns).not.toContain('Wait for spacing');
    allow = true;
    jobs.launchReady(job.botId);
    await vi.waitFor(() => expect(world.jobTurns).toContain('Wait for spacing'), soon);
    expect(world.sessionOf(world.jobOf('Fix the flicker'), 1).status).toBe('running');
  });

  it('B-06: keeps a queued follow-up with a job that is at work, even if the app closes, and sends it once that turn is over', async () => {
    const world = await makeWorld();
    let finish: () => void = () => undefined;
    world.job = ({ text, say }) => text.startsWith('Brief') ? new Promise<void>((resolve) => { finish = () => { say('Half done.'); resolve(); }; }) : say('Renamed it.');
    const { chat, job } = await withJob(world);
    const answers: string[] = [];
    const tell = async (text: string) => {
      world.chat = async (turn) => { if (turn.text.endsWith(text)) answers.push((await turn.call('message_job', { job: job.id, text, mode: 'queue' })).text); };
      await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
      await world.manager.send(chat, { text });
      await vi.waitFor(() => expect(answers.at(-1)).toContain('once this turn is over'), soon);
      answers.length = 0;
    };
    await tell('Rename it');
    await tell('And its test');
    expect(world.jobTurns).toEqual(['Brief for Fix the flicker']);
    // One more comes in just as those are on their way.
    const preamble = Reflect.get(world.manager, 'preamble') as { prepare: (id: string, ...rest: unknown[]) => Promise<unknown> };
    const prepare = preamble.prepare.bind(preamble);
    let sending = false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(preamble, 'prepare').mockImplementation(async (id, ...rest) => { if (id === job.sessionIds[0] && !sending) { sending = true; await held; } return prepare(id, ...rest); });
    finish();
    await vi.waitFor(() => expect(sending).toBe(true), soon);
    await tell('And the docs');
    release();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Rename it\n\nAnd its test', 'And the docs']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toMatch(/Half done\.[^]*Renamed it\./), soon);

    // The same, but the app closes first.
    world.job = () => new Promise(() => undefined);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Look once more' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Look once more'), soon);
    await tell('Then add a note');
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobTurns).toEqual(['Then add a note']), soon);
  });

  it.each(['write to the bot', 'send it something newer'])('B-06: a follow-up that waited behind a limit goes on, and goes first, when you %s', async (what) => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    let finish: () => void = () => undefined;
    world.job = ({ text }) => text === 'Look again' ? new Promise<void>((resolve) => { finish = resolve; }) : undefined;
    await world.manager.send(job.sessionIds[0]!, { text: 'Look again' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Look again'), soon);
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Use the other library')) await call('message_job', { job: job.id, text: 'Use the other library', mode: 'queue' });
      if (text.endsWith('Keep it after all')) await call('message_job', { job: job.id, text: 'Keep it after all', mode: 'queue' });
    };
    await world.manager.send(chat, { text: 'Use the other library' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').outbox).toHaveLength(1), soon);
    // Something goes wrong often enough for the app to stop it there.
    await (Reflect.get(world.service, 'ctx') as { editJob(id: string, change: (draft: { attention?: object }) => void): Promise<void> }).editJob(job.id, (draft) => { draft.attention = { kind: 'limit', text: 'Its checks failed 3 times in a row.', at: 1 }; });
    finish();
    // Its bot has heard of that turn, so nothing of it is still to come.
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toMatch(/finished a turn\.[^]*themselves:\nLook again/), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.jobTurns.at(-1)).toBe('Look again');
    await world.manager.send(chat, { text: what === 'write to the bot' ? 'How is it going?' : 'Keep it after all' });
    await vi.waitFor(() => expect(world.jobTurns.slice(2).join('\n\n')).toBe(what === 'write to the bot' ? 'Use the other library' : 'Use the other library\n\nKeep it after all'), soon);
  });

  it('B-06: a follow-up goes out once it is clear that a job does not go on by itself', async () => {
    const world = await makeWorld({ waits: { continueMs: 250 } });
    let end: () => void = () => undefined;
    world.job = ({ ctx, say }) => {
      end = () => ctx.emit({ type: 'ongoing', source: 'tasks', items: [] });
      // Old enough to be taken for a server, so its turn is reported while this still runs.
      ctx.emit({ type: 'ongoing', source: 'tasks', items: [{ id: 'task:build', kind: 'task', label: 'npm run build', detail: 'local_bash', startedAt: Date.now() - 3 * 60_000 }] });
      say('Building.');
    };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('left this running'); expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); }, soon);
    end();
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Rename it')) answers.push((await call('message_job', { job: job.id, text: 'Rename it' })).text); };
    await world.manager.send(chat, { text: 'Rename it' });
    await vi.waitFor(() => expect(answers[0]).toContain('once this turn is over'), soon);
    expect(world.jobTurns).toHaveLength(1);
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Rename it'), soon);
  });

  it('B-06: a follow-up waits while a session compacts its context, and needs nobody for that', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    const interrupt = vi.spyOn(world.manager, 'interrupt');
    let done: () => void = () => undefined;
    world.compacting = new Promise<void>((resolve) => { done = resolve; });
    void world.manager.compact(job.sessionIds[0]!);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Rename it')) answers.push((await call('message_job', { job: job.id, text: 'Rename it' })).text); };
    await world.manager.send(chat, { text: 'Rename it' });
    await vi.waitFor(() => expect(answers[0]).toContain('gets your message'), soon);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(interrupt).not.toHaveBeenCalled();
    expect(world.jobOf('Fix the flicker')).toMatchObject({ outbox: [{ text: 'Rename it' }] });
    expect(world.jobOf('Fix the flicker').attention).toBeUndefined();
    done();
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Rename it'), soon);
  });

  it('B-06: a pending steer still waits through continueMs when background work finishes, and does not interrupt during a usage-limit pause', async () => {
    const world = await makeWorld({ waits: { continueMs: 250 } });
    let end: () => void = () => undefined;
    world.job = ({ text, ctx, say }) => {
      if (text.startsWith('Brief')) {
        end = () => ctx.emit({ type: 'ongoing', source: 'tasks', items: [] });
        ctx.emit({ type: 'ongoing', source: 'tasks', items: [{ id: 'task:build', kind: 'task', label: 'npm run build', detail: 'local_bash', startedAt: Date.now() }] });
        say('Building.');
      }
    };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.sessionOf(job).status).toBe('idle'); expect(world.sessionOf(job).ongoing).toHaveLength(1); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Redirect after bg')) answers.push((await call('message_job', { job: job.id, text: 'Redirect after bg' })).text);
      if (text.endsWith('During limit')) answers.push((await call('message_job', { job: job.id, text: 'During limit' })).text);
    };
    // Sent while background task is still running (idle turn, ongoing work -> waits with steerAt set).
    await world.manager.send(chat, { text: 'Redirect after bg' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toContain('once this turn is over');
    // Background task finishes: onSessionsChanged must run watchBackground before dispatchSteer so continueMs is respected.
    end();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(world.jobTurns).toHaveLength(1);
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Redirect after bg'), soon);

    // Usage-limit pause: a default-steer message does not set steerAt or interrupt a subsequent user turn.
    const interrupt = vi.spyOn(world.manager, 'interrupt');
    await (Reflect.get(world.service, 'ctx') as { editJob(id: string, change: (draft: { paused?: { kind: 'limit'; until?: number; text: string; sessions: string[] } }) => void): Promise<void> })
      .editJob(job.id, (draft) => { draft.paused = { kind: 'limit', until: Date.now() + 60_000, text: 'Usage limit', sessions: [job.sessionIds[0]!] }; });
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'During limit' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers[1]).toContain('usage limit');
    world.job = () => new Promise<void>(() => undefined);
    await world.manager.send(job.sessionIds[0]!, { text: 'User turn during limit' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('User turn during limit'), soon);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('B-06: a follow-up that you got ahead of stays with the job until it has it', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    world.job = () => new Promise<void>(() => undefined);
    const setEffort = world.manager.setEffort.bind(world.manager);
    // You press Enter in the job's own session in the moment its effort is being changed.
    vi.spyOn(world.manager, 'setEffort').mockImplementation(async (id, effort) => { const result = await setEffort(id, effort); await world.manager.send(id, { text: 'Mine first' }); return result; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Rename it')) answers.push((await call('message_job', { job: job.id, text: 'Rename it', effort: 'high', mode: 'queue' })).text); };
    await world.manager.send(chat, { text: 'Rename it' });
    await vi.waitFor(() => expect(answers[0]).toContain('once this turn is over'), soon);
    expect(world.jobTurns.at(-1)).toBe('Mine first');
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobTurns).toEqual(['Rename it']), soon);
  });

  it('B-06: keeps to one job at a time in a plain folder after a restart, and leaves one that could not start to you', async () => {
    const world = await makeWorld();
    const plain = path.join(world.dir, 'notes');
    await fs.mkdir(plain);
    world.settings.folders.push(plain);
    world.jobRefuses = ({ title }) => title === 'First' ? new Promise(() => undefined) : title === 'Third' ? 'Please sign in' : undefined;
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Go')) for (const title of ['Third', 'First', 'Second']) await call('start_job', { project: title === 'Third' ? 'repo' : 'notes', title, brief: title });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Go' });
    await vi.waitFor(() => { expect(world.jobOf('First').sessionIds).toHaveLength(1); expect(world.jobOf('Third').attention).toMatchObject({ kind: 'start' }); }, soon);
    void world.service.close();
    await world.manager.flushPendingPersists();
    const again = await makeWorld({ dir: world.dir, files: world.prs, clock: world.clock });
    again.settings.folders.push(plain);
    let working = 0;
    let most = 0;
    again.job = async () => { most = Math.max(most, ++working); await new Promise((resolve) => setTimeout(resolve, 100)); working--; };
    await vi.waitFor(() => { expect(again.jobTurns).toHaveLength(2); expect(working).toBe(0); }, soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([...again.jobTurns].sort(), 'the third one waits for you').toEqual(['First', 'Second']);
    expect(most).toBe(1);
    expect(again.jobOf('Third').attention).toMatchObject({ kind: 'start' });
  });

  it('B-06: stops a follow-up that still waits, and says so when a job has not started yet', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    const waiting: (() => void)[] = [];
    world.job = () => new Promise<void>((resolve) => { waiting.push(resolve); });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Go')) return;
      for (const n of [1, 2, 3, 4]) await call('start_job', { project: 'repo', title: `Other ${n}`, brief: `Other ${n}` });
      await vi.waitFor(() => expect(waiting).toHaveLength(3), soon);
      for (const [tool, args] of [['message_job', { job: job.id, text: 'One more' }], ['stop_job', { job: job.id }], ['stop_job', { job: world.jobOf('Other 4').id }]] as const) answers.push((await call(tool, args)).text);
    };
    await world.manager.send(chat, { text: 'Go' });
    await vi.waitFor(() => expect(answers).toHaveLength(3), soon);
    expect(answers).toEqual([expect.stringContaining('as soon as there is room'), expect.stringContaining('Stopped.'), expect.stringContaining('has not started yet')]);
    expect(world.jobOf('Fix the flicker').outbox).toBeUndefined();
    waiting.shift()!();
    await vi.waitFor(() => expect(world.jobTurns).toContain('Other 4'), soon);
    waiting.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.jobTurns).not.toContain('One more');
  });

  it.each(['Try again', 'a restart'])('gives a second session its own brief after %s, not the one the job began with', async (what) => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    world.jobRefuses = () => what === 'Try again' ? 'Please sign in' : new Promise(() => undefined);
    world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) await call('add_session', { job: job.id, brief: 'Review it' }); };
    await world.manager.send(chat, { text: 'Get it reviewed' });
    let now = world;
    if (what === 'Try again') {
      await vi.waitFor(() => expect(world.jobOf('Fix the flicker').attention).toMatchObject({ kind: 'start' }), soon);
      delete world.jobRefuses;
      world.jobTurns.length = 0;
      await world.service.jobAction(job.id, 'start');
    } else {
      await vi.waitFor(() => expect(world.jobOf('Fix the flicker').sessionIds).toHaveLength(2), soon);
      void world.service.close();
      await world.manager.flushPendingPersists();
      now = await makeWorld({ dir: world.dir, files: world.prs, clock: world.clock });
    }
    await vi.waitFor(() => expect(now.jobTurns).toEqual(['Review it']), soon);
    await vi.waitFor(() => expect(now.jobOf('Fix the flicker').briefs).toEqual({}), soon);
  });

  it('does not send a stopped job a brief that was still waiting, until you say so', async () => {
    const world = await makeWorld();
    world.jobRefuses = () => 'Please sign in';
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.endsWith('Do it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Do it' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').attention).toMatchObject({ kind: 'start' }), soon);
    delete world.jobRefuses;
    // You try it out in its own session, which works. It would get its brief right after that, but it is compacting.
    const [session] = world.jobOf('Fix it').sessionIds as [string];
    let done: () => void = () => undefined;
    world.compacting = new Promise<void>((resolve) => { done = resolve; });
    world.job = ({ text }) => { if (text === 'Signed in') setTimeout(() => void world.manager.compact(session), 0); };
    await world.manager.send(session, { text: 'Signed in' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').attention).toBeUndefined(), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.jobOf('Fix it').briefs).toEqual({ [session]: 'The brief' });
    await world.service.jobAction(world.jobOf('Fix it').id, 'stop');
    done();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(world.jobTurns).toEqual(['Signed in']);
    expect(world.jobOf('Fix it').attention?.text).toContain('stopped before it was told what to do');
    await world.service.jobAction(world.jobOf('Fix it').id, 'start');
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Signed in', 'The brief']), soon);
  });

  it('leaves a session alone that was still being opened when its job was stopped', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    const create = world.manager.createForBot.bind(world.manager);
    let opened: () => void = () => undefined;
    let opening = false;
    vi.spyOn(world.manager, 'createForBot').mockImplementation(async (...args) => { opening = true; await new Promise<void>((resolve) => { opened = resolve; }); return create(...args); });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) answers.push((await call('add_session', { job: job.id, brief: 'Review it' })).text); };
    await world.manager.send(chat, { text: 'Get it reviewed' });
    await vi.waitFor(() => expect(opening).toBe(true), soon);
    await world.service.jobAction(job.id, 'stop');
    opened();
    await vi.waitFor(() => expect(answers[0]).toContain('was stopped'), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.jobTurns).toEqual(['Brief for Fix the flicker']);
    await world.service.jobAction(job.id, 'start');
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Review it'), soon);
  });

  it('gives a job its brief as soon as its harness works, also when you were the one who tried', async () => {
    const world = await makeWorld();
    world.jobRefuses = () => 'Please sign in';
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.endsWith('Do it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Do it' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').attention).toMatchObject({ kind: 'start' }), soon);
    delete world.jobRefuses;
    await world.manager.send(world.jobOf('Fix it').sessionIds[0]!, { text: 'Signed in' });
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Signed in', 'The brief']), soon);
  });

  it('gives a job its brief with the next message, when it was stopped before it had it', async () => {
    const world = await makeWorld();
    let fail: () => void = () => undefined;
    world.jobRefuses = () => new Promise((resolve) => { fail = () => resolve('It was stopped'); });
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Do it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' });
      if (text.endsWith('Go on')) await call('message_job', { job: world.jobOf('Fix it').id, text: 'Go on' });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Do it' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').sessionIds).toHaveLength(1), soon);
    await vi.waitFor(() => expect(world.sessionOf(world.jobOf('Fix it')).status).toBe('starting'), soon);
    await world.service.jobAction(world.jobOf('Fix it').id, 'stop');
    fail();
    await vi.waitFor(() => expect(world.jobOf('Fix it').attention).toMatchObject({ kind: 'start' }), soon);
    delete world.jobRefuses;
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Go on' });
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['The brief\n\nGo on']), soon);
    await vi.waitFor(() => expect(world.jobOf('Fix it').briefs).toEqual({}), soon);
  });

  it('tries a job once, not over and over, while nothing can be saved', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    const create = vi.spyOn(world.manager, 'createForBot').mockImplementation(async () => {
      vi.spyOn(BotStore.prototype, 'update').mockRejectedValue(new Error('No room on the disk.'));
      throw new Error('No room on the disk.');
    });
    world.chat = async ({ call }) => { await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Do it' });
    await vi.waitFor(() => expect(create).toHaveBeenCalled(), soon);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('gives the brief again when the session was there but its harness would not start', async () => {
    const world = await makeWorld();
    world.jobRefuses = () => 'Please sign in';
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.includes('Do it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Do it' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').attention).toMatchObject({ kind: 'start', text: expect.stringContaining('Please sign in') }), soon);
    delete world.jobRefuses;
    await world.service.jobAction(world.jobOf('Fix it').id, 'start');
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['The brief']), soon);
    expect(world.jobOf('Fix it').attention).toBeUndefined();
    expect(world.jobOf('Fix it').sessionIds).toHaveLength(1);
    expect(git(world.repo, 'worktree', 'list').split('\n')).toHaveLength(2);
  });

  it.each([false, true])('keeps asking for you when the harness refused the brief, though its turn had begun (restarted since: %s)', async (restarted) => {
    let world = await makeWorld();
    world.promptRefuses = ({ bot: owner }) => owner?.role === 'job' ? 'No API key' : undefined;
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.endsWith('Do it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Do it' });
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('could not start working: No API key'), soon);
    const heard = world.chatTurns.length;
    if (restarted) world = await world.restart();
    else world.promptRefuses = undefined;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(world.jobOf('Fix it').attention).toMatchObject({ kind: 'start' });
    expect(world.chatTurns, 'nothing more to say about it').toHaveLength(restarted ? 0 : heard);
    await world.service.jobAction(world.jobOf('Fix it').id, 'start');
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['The brief']), soon);
    await vi.waitFor(() => expect(world.jobOf('Fix it')).toMatchObject({ briefs: {} }), soon);
    expect(world.jobOf('Fix it').attention).toBeUndefined();
  });

  it('tells the user when a job cannot start, and starts it once that is fixed', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.includes('Go')) await call('start_job', { project: 'repo', title: 'From nowhere', brief: 'x', base: 'missing' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Go' });
    await vi.waitFor(() => expect(world.jobOf('From nowhere').attention?.text).toContain('no branch missing'), soon);
    expect(status(world, 'From nowhere')).toBe('needs-you');
    git(world.repo, 'branch', 'missing');
    await world.service.jobAction(world.jobOf('From nowhere').id, 'start');
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['x']), soon);
  });
});

describe('hearing back', () => {
  it('B-07: wakes the bot once with the result, and the job itself announces nothing', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { say('Fixed it. All tests pass.'); };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(2), soon);
    expect(world.chatTurns[1]).toContain('The user did not write this');
    expect(world.chatTurns[1]).toContain('Fixed it. All tests pass.');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(world.chatTurns).toHaveLength(2);
    expect(world.notify.mock.calls.map(([id]) => id)).not.toContain(job.sessionIds[0]);
    expect(world.sessionOf(job).unseenAt).toBeUndefined();
    expect((await world.items(chat)).filter((item) => item.kind === 'user').at(-1)).toMatchObject({ bot: { kind: 'update', title: 'Fix the flicker' } });
  });

  it('B-07: brings a permission prompt to the user in the bot’s name, since only they can answer it', async () => {
    const world = await makeWorld();
    world.job = async ({ ctx, say }) => { await ctx.requestApproval({ kind: 'command', title: 'Run npm publish', command: 'npm publish', options: [{ id: 'allow', label: 'Allow', kind: 'allow' }] } as never); say('Done.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(status(world, 'Fix the flicker')).toBe('needs-you'), soon);
    expect(world.notify).toHaveBeenCalledWith(job.sessionIds[0], 'Desktop Dev: approval needed', 'Fix the flicker · npm publish', 'approval');
  });

  it('B-07: a server an agent left running does not keep its job at work, but work in the background does', async () => {
    const world = await makeWorld();
    const background = (label: string, startedAt: number, extra: object = {}) => ({ id: `task:${label}`, kind: 'task' as const, label, detail: 'local_bash', startedAt, ...extra });
    let items: ReturnType<typeof background>[] = [];
    let end: () => void = () => undefined;
    world.job = ({ ctx, say }) => { end = () => ctx.emit({ type: 'ongoing', source: 'tasks', items: [] }); ctx.emit({ type: 'ongoing', source: 'tasks', items }); say('Built the page.'); };
    items = [background('npm run dev', Date.now() - 3 * 60_000)];
    await withJob(world, 'Build the page');
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('It left this running in the background: npm run dev.'), soon);
    expect(world.chatTurns.at(-1)).toContain('Built the page.');
    expect(status(world, 'Build the page')).toBe('background');
    expect(world.service.isJobWorking(world.jobOf('Build the page').id), 'and nobody waits for it').toBe(false);

    // A test run it started just now, or a subagent however old, is still work.
    for (const [title, item] of [['Run the tests', background('npm test', Date.now())], ['Ask a helper', background('Explore', Date.now() - 60 * 60_000, { kind: 'subagent' })]] as const) {
      items = [item];
      const before = world.chatTurns.length;
      world.chat = async ({ text, call }) => { if (text.endsWith(title)) await call('start_job', { project: 'repo', title, brief: title }); };
      await vi.waitFor(() => expect(world.manager.get(world.service.snapshot().bots[0]!.chatSessionId!)?.status).toBe('idle'), soon);
      await world.manager.send(world.service.snapshot().bots[0]!.chatSessionId!, { text: title });
      await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe(title), soon);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(world.chatTurns).toHaveLength(before + 1);
      expect(status(world, title), 'shown for what it is').toBe('background');
      expect(world.service.isJobWorking(world.jobOf(title).id)).toBe(true);
      end();
      await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Built the page.'), soon);
      expect(world.chatTurns.at(-1)).not.toContain('left this running');
    }
  });

  it.each(['shorter', 'longer'])('B-07: waits for an agent that goes on by itself once its work in the background is done, which took %s than that wait', async (how) => {
    const world = await makeWorld({ waits: { continueMs: how === 'shorter' ? 3000 : 600 } });
    let done: () => void = () => undefined;
    world.job = ({ ctx, say }) => {
      done = () => {
        ctx.emit({ type: 'ongoing', source: 'tasks', items: [] });
        // Its next words take a moment, and until then the session looks free.
        setTimeout(() => {
          ctx.emit({ type: 'status', status: 'running' });
          say('All tests pass.');
          ctx.emit({ type: 'item.upsert', item: { id: 't_more', kind: 'turn', ts: Date.now(), status: 'completed' } });
          ctx.emit({ type: 'status', status: 'idle' });
        }, 400);
      };
      ctx.emit({ type: 'ongoing', source: 'tasks', items: [{ id: 'task:test', kind: 'task', label: 'npm test', detail: 'local_bash', startedAt: Date.now() }] });
      say('Running the tests.');
    };
    await withJob(world);
    await vi.waitFor(() => expect(world.sessionOf(world.jobOf('Fix the flicker')).ongoing).toHaveLength(1), soon);
    if (how === 'longer') await new Promise((resolve) => setTimeout(resolve, 800));
    done();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('All tests pass.'), soon);
    expect(world.chatTurns).toHaveLength(2);
    expect(world.chatTurns[1]).toContain('Running the tests.');
  });

  it.each(['as it goes', 'while it is cleared away', 'never'])('B-07: wakes the bot when a job’s harness gives up, also when that closes the turn %s', async (when) => {
    const world = await makeWorld();
    world.leavesOpen = when !== 'while it is cleared away';
    let crash: () => void = () => undefined;
    world.job = ({ ctx, say }) => {
      say('Half done.');
      return new Promise<void>(() => {
        crash = () => {
          if (when === 'as it goes') ctx.emit({ type: 'item.upsert', item: { id: 't_gone', kind: 'turn', ts: Date.now(), status: 'interrupted' } });
          if (when === 'while it is cleared away') ctx.emit({ type: 'error', message: 'It fell over', fatal: true });
          ctx.emit({ type: 'status', status: when === 'while it is cleared away' ? 'error' : 'stopped', detail: 'It fell over' });
        };
      });
    };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    crash();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/Its session stopped with an error: It fell over\.[^]*Half done\./), soon);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(world.chatTurns, 'and only once').toHaveLength(2);
    expect(world.chatTurns.join('\n')).not.toContain('was stopped');
  });

  it.each(['the job', 'its session', 'its turn'])('B-07: stopping %s is no error, whatever its harness calls it', async (what) => {
    const world = await makeWorld();
    world.stopsFail = true;
    world.job = ({ say }) => { say('Half done.'); return new Promise<void>(() => undefined); };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const [session] = job.sessionIds as [string];
    if (what === 'the job') await world.service.jobAction(job.id, 'stop');
    else if (what === 'its session') await world.manager.stop(session);
    else await world.manager.interrupt(session);
    await vi.waitFor(() => expect(world.state().events).toHaveLength(1), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.chatTurns, 'no reason to wake it').toHaveLength(1);
    await world.manager.send(chat, { text: 'What happened?' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/Its session was stopped\.[^]*Half done\./), soon);
  });

  it('B-07: tells the bot what the user wrote to a job themselves', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    world.job = ({ say }) => say('Undone.');
    await world.manager.send(job.sessionIds[0]!, { text: 'Undo the migration' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/The user wrote to it themselves:\nUndo the migration\nIts reply:\nUndone\./), soon);
    expect(world.chatTurns[1], 'its brief came from the bot').not.toContain('wrote to it themselves');
  });

  it('B-05: a message you write to a job before it has its brief waits behind that', async () => {
    const world = await makeWorld();
    let open: () => void = () => undefined;
    const opening = new Promise<undefined>((resolve) => { open = () => resolve(undefined); });
    world.jobRefuses = () => opening;
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.endsWith('Fix it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Fix it' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').sessionIds).toHaveLength(1), soon);
    const [session] = world.jobOf('Fix it').sessionIds as [string];
    await vi.waitFor(() => expect(world.manager.get(session)?.status).toBe('starting'), soon);
    await world.manager.send(session, { text: 'And its test' });
    open();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['The brief', 'And its test']), soon);
    expect(world.jobOf('Fix it').attention).toBeUndefined();
  });

  it('B-07: passes on what a job said even if you wrote to it before that turn was quite over', async () => {
    const world = await makeWorld();
    let finish: () => void = () => undefined;
    world.job = ({ text, say }) => {
      say(text.startsWith('Brief') ? 'Careful, it deletes data.' : 'Renamed it.');
      return text.startsWith('Brief') ? new Promise<void>((resolve) => { finish = resolve; }) : undefined;
    };
    const { job } = await withJob(world);
    await world.manager.send(job.sessionIds[0]!, { text: 'Rename it too', mode: 'queue' });
    finish();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/Careful, it deletes data\.[^]*Renamed it\./), soon);
  });

  it('B-07: a message you send while a job is still starting ends its first turn, too', async () => {
    const world = await makeWorld();
    let open: () => void = () => undefined;
    const opening = new Promise<undefined>((resolve) => { open = () => resolve(undefined); });
    world.jobRefuses = () => opening;
    world.job = ({ text, say }) => text === 'Leave the header alone' ? say('Left it.') : new Promise<void>(() => undefined);
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => { if (text.endsWith('Fix it')) await call('start_job', { project: 'repo', title: 'Fix it', brief: 'The brief' }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Fix it' });
    await vi.waitFor(() => expect(world.jobOf('Fix it').sessionIds).toHaveLength(1), soon);
    const [session] = world.jobOf('Fix it').sessionIds as [string];
    await vi.waitFor(() => expect(world.manager.get(session)?.status).toBe('starting'), soon);
    await world.manager.send(session, { text: 'Leave the header alone', mode: 'steer' });
    open();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['The brief', 'Leave the header alone']), soon);
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Left it.'), soon);
  });

  it('B-07: a message you cut a job short with is part of its work until it is answered', async () => {
    const world = await makeWorld();
    let finish: () => void = () => undefined;
    world.job = ({ text, say }) => new Promise<void>((resolve) => { if (text === 'Undo that') finish = () => { say('Undone.'); resolve(); }; });
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const heard = world.chatTurns.length;
    const free: string[] = [];
    world.manager.subscribe(() => { const { status: now, queued } = world.sessionOf(job); if (now === 'idle' && !queued) free.push(now); });
    await world.manager.send(job.sessionIds[0]!, { text: 'Look at the header too', mode: 'queue' });
    await world.manager.send(job.sessionIds[0]!, { text: 'Undo that', mode: 'steer' });
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Brief for Fix the flicker', 'Undo that']), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.chatTurns, 'nothing to report yet').toHaveLength(heard);
    expect(free).toEqual([]);
    world.job = ({ say }) => say('The header is fine.');
    finish();
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Look at the header too'), soon);
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toMatch(/Undone\.[^]*The header is fine\./), soon);
  });

  it.each(['one after the other', 'in one go'])('B-07: passes on everything a job said while its bot was busy, when it said it %s', async (how) => {
    const world = await makeWorld();
    world.job = ({ text, say }) => say(text === 'Check the style' ? 'Style checked.' : text === 'Check the data' ? 'Don’t merge this: it deletes data.' : 'Done.');
    const { chat, job } = await withJob(world);
    let go: () => void = () => undefined;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Done.'), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    world.chat = async ({ text }) => { if (text.endsWith('Think')) await new Promise<void>((resolve) => { go = resolve; }); };
    await world.manager.send(chat, { text: 'Think' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Think'), soon);
    const saved = () => world.state().events.map((event) => event.text).join('\n');
    for (const [text, reply] of [['Check the data', 'it deletes data'], ['Check the style', 'Style checked.']] as const) {
      await world.manager.send(job.sessionIds[0]!, { text });
      await vi.waitFor(() => { expect(world.jobTurns.at(-1)).toBe(text); expect(world.sessionOf(job).status).toBe('idle'); }, soon);
      if (how === 'one after the other') await vi.waitFor(() => expect(saved()).toContain(reply), soon);
    }
    await vi.waitFor(() => expect(saved()).toContain('Style checked.'), soon);
    go();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Style checked.'), soon);
    expect(world.chatTurns.at(-1)!.split('it deletes data')).toHaveLength(2);
    expect(world.chatTurns.at(-1), 'heard before').not.toContain('Done.');
  });

  it('B-08: waits for the bot to be free, then hands over everything together', async () => {
    const world = await makeWorld();
    let finishChat: () => void = () => undefined;
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => {
      if (!text.includes('Two things')) return;
      await call('start_job', { project: 'repo', title: 'One', brief: 'First' });
      await call('start_job', { project: 'repo', title: 'Two', brief: 'Second' });
      await new Promise<void>((resolve) => { finishChat = resolve; });
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Two things' });
    await vi.waitFor(() => expect(['One', 'Two'].map((title) => Object.keys(world.jobOf(title).seenTurns).length)).toEqual([1, 1]), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.chatTurns).toHaveLength(1);
    finishChat();
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(2), soon);
    expect(world.chatTurns[1]).toContain('· One');
    expect(world.chatTurns[1]).toContain('· Two');
  });

  it('gives a message from the user the unread updates and where each job stands, but shows only what they typed', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world, 'Quiet one', { proactivity: 'off' });
    await vi.waitFor(() => expect(world.notify.mock.calls.some(([, , body]) => body.includes('Quiet one has an update'))).toBe(true), soon);
    expect(world.chatTurns).toHaveLength(1);
    await world.manager.send(chat, { text: 'How is it going?' });
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(2), soon);
    expect(world.chatTurns[1]).toMatch(/<vocs-code-state>[\s\S]*Quiet one[\s\S]*Done\.[\s\S]*<\/vocs-code-state>\n\nHow is it going\?$/);
    expect((await world.items(chat)).filter((item) => item.kind === 'user').at(-1)).toMatchObject({ text: 'How is it going?' });
  });

  it('B-09: stays silent when the bot has nothing to report, but never when it owes the user an answer', async () => {
    const world = await makeWorld();
    const answers: boolean[] = [];
    let asked: number | undefined;
    world.chat = async ({ meta, call }) => { asked ??= world.manager.get(meta.id)?.unseenAt; answers.push((await call('nothing_to_report')).ok); };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(answers).toEqual([true]), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const told = () => world.notify.mock.calls.filter(([id]) => id === chat).length;
    expect([told(), world.manager.get(chat)?.unseenAt], 'the first turn, which started the job, was announced; this one was not').toEqual([1, asked]);
    const quiet = told();
    await world.manager.send(chat, { text: 'Anything new?' });
    await vi.waitFor(() => expect(answers).toEqual([true, false]), soon);
    await vi.waitFor(() => expect(world.notify.mock.calls.filter(([id]) => id === chat).length).toBe(quiet + 1), soon);
    expect(world.manager.get(chat)?.unseenAt).toBeGreaterThan(asked ?? 0);
  });

  it('refuses new work in a turn the user did not start', async () => {
    const world = await makeWorld();
    const answers: string[] = [];
    world.chat = async ({ call }) => { answers.push((await call('start_job', { project: 'repo', title: 'Extra', brief: 'x' })).text); };
    await withJob(world);
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toContain('Only the user starts work');
    expect(world.service.snapshot().jobs).toHaveLength(1);
  });

  it('B-10: opening another session counts as carrying on by itself', async () => {
    const world = await makeWorld();
    const answers: { ok: boolean; text: string }[] = [];
    world.chat = async ({ call }) => { answers.push(await call('add_session', { job: world.jobOf('Endless').id, brief: 'Again' })); };
    await withJob(world, 'Endless');
    await vi.waitFor(() => expect(answers.at(-1)?.ok).toBe(false), { ...soon, timeout: 25_000 });
    expect(answers.filter((answer) => answer.ok)).toHaveLength(10);
    expect(answers.at(-1)?.text).toContain('needs the user now');
    expect(status(world, 'Endless')).toBe('needs-you');
  }, 40_000);

  it('B-10: stops the bot after ten follow-ups on its own, until the user writes', async () => {
    const world = await makeWorld();
    const answers: { ok: boolean; text: string }[] = [];
    world.chat = async ({ text, call }) => {
      if (text.includes('Carry on')) return;
      answers.push(await call('message_job', { job: world.jobOf('Endless').id, text: 'Again' }));
    };
    const { chat } = await withJob(world, 'Endless');
    await vi.waitFor(() => expect(answers.at(-1)?.ok).toBe(false), { ...soon, timeout: 20_000 });
    expect(answers.filter((answer) => answer.ok)).toHaveLength(10);
    expect(status(world, 'Endless')).toBe('needs-you');
    await world.manager.send(chat, { text: 'Carry on' });
    await vi.waitFor(() => expect(world.jobOf('Endless')).toMatchObject({ autoTurns: 0 }), soon);
    expect(world.jobOf('Endless').attention).toBeUndefined();
  }, 30_000);
});

describe('pull requests and merging', () => {
  /** A job that commits, with its pull request open. */
  async function withPr(world: World, profile = {}, ask?: string, pr?: Parameters<World['openPr']>[1]) {
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); if (pr) world.openPr(world.jobOf('Fix the flicker'), pr); say('Opened a pull request.'); };
    const made = await withJob(world, 'Fix the flicker', profile, ask);
    await vi.waitFor(() => expect(git(world.repo, 'rev-list', '--count', `main..${made.job.worktree!.branch}`)).toBe('1'), soon);
    // The bot has read the job's report: it can't ask to merge something it hasn't heard about.
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Opened a pull request.'), soon);
    await vi.waitFor(() => expect(world.manager.get(made.chat)?.status).toBe('idle'), soon);
    return made;
  }

  it('B-11 and B-14: asks with a card, and your merge cleans everything up unprompted', async () => {
    const world = await makeWorld();
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.includes('finished a turn')) answers.push((await call('request_merge', { job: world.jobOf('Fix the flicker').id, summary: 'Fixes it' })).text);
    };
    const made = withPr(world);
    await vi.waitFor(() => expect(world.service.snapshot().jobs[0]?.worktree).toBeDefined(), soon);
    const { chat, job } = await made;
    const pr = world.openPr(job);
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    if (!answers[0]!.includes('asked')) {
      // The turn ended before the pull request existed; ask again as the bot would.
      world.chat = async ({ call }) => { answers.push((await call('request_merge', { job: job.id, summary: 'Fixes it' })).text); };
      await world.manager.send(chat, { text: 'Is it ready?' });
      await vi.waitFor(() => expect(answers.at(-1)).toContain('asked'), soon);
    }
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(status(world, 'Fix the flicker')).toBe('needs-you');
    const card = (await world.items(chat)).find((item) => item.kind === 'info' && !!item.mergeRequest);
    expect(card).toMatchObject({ mergeRequest: { url: pr.url, head: pr.head, base: 'main', summary: 'Fixes it', sessionId: chat } });
    expect(world.notify).toHaveBeenCalledWith(chat, 'Desktop Dev', 'Ready to merge: Fix the flicker', 'approval');

    // What the card's button does: the ordinary, checked merge, then the card is settled.
    await world.github.merge({ url: pr.url } as never, () => true);
    world.manager.resolveMergeCard(chat, card as never, 'merged', 'SQUASH');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(world.jobOf('Fix the flicker')).toMatchObject({ ended: { outcome: 'landed' }, mergedBy: 'you' });
    expect(await there(job.worktree!.path)).toBe(false);
    expect(git(world.repo, 'branch', '--format=%(refname:short)')).toBe('main');
    expect(world.sessionOf(job).archived).toBe(true);
    // Its content is on main, but its own commit is not: that stays within reach, without bothering anyone.
    expect(world.service.snapshot().restore).toMatchObject([{ jobId: job.id, sha: pr.head, landed: true }]);
    expect(world.chatTurns.join('\n')).not.toContain('restore point');
  });

  it('B-12: merges the exact commit by itself when the switch is on, once checks pass', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.includes('Ready?')) answer = (await call('request_merge', { job: job.id, summary: 'Fixes it' })).text; };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answer).toContain('still running'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(world.github.merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: pr.url, head: pr.head, base: 'main' }), expect.any(Function));
    expect(world.jobOf('Fix the flicker').mergedBy).toBe('bot');
  });

  it('B-12: does not merge a commit so new that its checks have not appeared yet', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'none' });
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.includes('Ready?')) answer = (await call('request_merge', { job: job.id, summary: 'Fixes it' })).text; };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answer).toContain('may not have started'), soon);
    world.prs.set(pr.url, { ...pr, checks: 'failed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('failed'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();

    // A project without checks still merges, once there has been time for one to appear.
    const newer = await world.commit(job.worktree!.path, 'more.txt', 'more\n');
    world.prs.set(pr.url, { ...pr, head: newer, checks: 'none' });
    for (const expected of ['not what this job last reported', 'may not have started']) {
      await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
      await world.manager.send(chat, { text: 'Ready?' });
      await vi.waitFor(() => expect(answer).toContain(expected), soon);
    }
    world.clock.now += 120_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergedBy).toBe('bot'), soon);
  });

  it('B-12: asks instead when the commit changed or GitHub blocks it', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job);
    world.github.preview.mockResolvedValue({ error: 'GitHub is blocking this merge.' });
    world.chat = async ({ text, call }) => { if (text.includes('Ready?')) await call('request_merge', { job: job.id, summary: 'Fixes it' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(async () => expect((await world.items(chat)).find((item) => item.kind === 'info' && !!item.mergeRequest)).toMatchObject({ mergeRequest: { reason: expect.stringContaining('GitHub is blocking') } }), soon);
    expect(world.github.merge).not.toHaveBeenCalled();

    const newer = await world.commit(job.worktree!.path, 'more.txt', 'more\n');
    world.prs.set(pr.url, { ...pr, head: newer });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('new commits since you asked'), soon);
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  /** A finished job whose bot has asked to merge it. */
  async function asked(world: World) {
    const made = await withPr(world);
    const pr = world.openPr(made.job);
    world.chat = async ({ text, call }) => { if (text.includes('Ready?')) await call('request_merge', { job: made.job.id, summary: 'Fixes it' }); };
    await world.manager.send(made.chat, { text: 'Ready?' });
    const card = async () => (await world.items(made.chat)).findLast((item) => item.kind === 'info' && !!item.mergeRequest) as Extract<TranscriptItem, { kind: 'info' }> | undefined;
    await vi.waitFor(async () => expect(await card()).toBeDefined(), soon);
    await vi.waitFor(() => expect(world.manager.get(made.chat)?.status).toBe('idle'), soon);
    return { ...made, pr, card };
  }

  it('B-12: “yes, merge it” in the chat is as good as the button, and settles the card', async () => {
    const world = await makeWorld();
    const { chat, job, card } = await asked(world);
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.includes('Yes')) answer = (await call('request_merge', { job: job.id, summary: 'Fixes it' })).text; };
    await world.manager.send(chat, { text: 'Yes, merge it' });
    await vi.waitFor(() => expect(answer).toBe('Merged.'), soon);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect((await card())?.mergeRequest?.outcome).toBe('merged');
    expect((await world.items(chat)).filter((item) => item.kind === 'info' && item.mergeRequest)).toHaveLength(1);
  });

  it.each(['Start fresh', 'editing an earlier message', 'a restart after either'])('B-11: a card that %s took away comes back by itself', async (what) => {
    let world = await makeWorld();
    const { chat, job, card } = await asked(world);
    const botId = world.service.snapshot().bots[0]!.id;
    const first = (await card())!.id;
    world.chat = () => undefined;
    if (what === 'editing an earlier message') {
      const mine = (await world.items(chat)).findLast((item) => item.kind === 'user' && item.text === 'Ready?')!;
      await world.manager.editAndResend(chat, mine.id, { text: 'Check it carefully' });
    } else if (what === 'Start fresh') await world.service.startFresh(botId);
    else {
      // The app closed before it could put the card back.
      vi.spyOn(world.manager, 'postCard').mockImplementation(() => { throw new Error('Closing.'); });
      await world.service.startFresh(botId);
      await new Promise((resolve) => setTimeout(resolve, 60));
      world = await world.restart();
    }
    const now = () => world.service.snapshot().bots[0]!.chatSessionId!;
    const cards = async () => (await world.items(now())).filter((item) => item.kind === 'info' && !!item.mergeRequest) as Extract<TranscriptItem, { kind: 'info' }>[];
    await vi.waitFor(async () => expect(await cards()).toHaveLength(1), soon);
    const [again] = await cards();
    expect(again!.id).not.toBe(first);
    expect(again!.mergeRequest).toMatchObject({ sessionId: now(), summary: 'Fixes it', head: job.pr?.head ?? expect.any(String) });
    expect(again!.mergeRequest!.outcome).toBeUndefined();
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest?.cardId).toBe(again!.id), soon);
    expect(world.jobOf('Fix the flicker').sentBack).toBe(0);
  });

  it.each([['new commits', 'dismissed'], ['a merge on GitHub', 'merged'], ['a dropped job', 'dismissed']] as const)('settles a card that %s made useless, without calling it your answer', async (what, outcome) => {
    const world = await makeWorld();
    const { job, pr, card } = await asked(world);
    if (what === 'new commits') world.prs.set(pr.url, { ...pr, head: await world.commit(job.worktree!.path, 'more.txt', 'more\n') });
    if (what === 'a merge on GitHub') world.prs.set(pr.url, { ...pr, state: 'merged' });
    if (what === 'a dropped job') await world.service.jobAction(job.id, 'drop');
    world.clock.now += 60_000;
    await vi.waitFor(async () => expect((await card())?.mergeRequest?.outcome).toBe(outcome), soon);
    await vi.waitFor(() => expect(world.chatTurns.length).toBeGreaterThan(2), soon);
    expect(world.jobOf('Fix the flicker').sentBack).toBe(0);
    expect(world.chatTurns.join('\n')).not.toContain('The user dismissed');
  });

  it('B-13: “merge” said about one job never merges another, and “don’t” beats the switch', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, text, say }) => { await world.commit(meta.cwd, `${text}.txt`, 'x\n'); world.openPr(world.jobOf(text)); say('Opened it.'); };
    const bot = await world.service.create(world.profile({ merge: 'auto' }));
    const chat = bot.chatSessionId!;
    const titles = ['Alpha fix', 'Beta fix'];
    let answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.startsWith('Updates from')) return;
      if (text.endsWith('Two things')) for (const title of titles) await call('start_job', { project: 'repo', title, brief: title });
      else for (const title of titles) answers.push((await call('request_merge', { job: world.jobOf(title).id, summary: 'x' })).text);
    };
    const say = async (text: string) => {
      answers = [];
      await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
      await world.manager.send(chat, { text });
      if (text !== 'Two things') await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
      return answers;
    };
    await say('Two things');
    await vi.waitFor(() => expect(titles.map((title) => [world.jobOf(title).pr?.state, status(world, title)])).toEqual([['open', 'review'], ['open', 'review']]), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n').split('Opened it.')).toHaveLength(3), soon);
    for (const answer of await say('Don’t merge anything yet')) expect(answer).toContain('The user was asked');
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(await say('Merge the Alpha fix')).toEqual(['Merged.', 'The user was already asked about this commit.']);
    expect(world.jobOf('Beta fix').pr?.state).toBe('open');
    expect(world.github.merge).toHaveBeenCalledTimes(1);
  });

  it('B-13: “merge it” lets one job through, not every job the bot asks about', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, text, say }) => { await world.commit(meta.cwd, `${text}.txt`, 'x\n'); world.openPr(world.jobOf(text)); say('Opened it.'); };
    const bot = await world.service.create(world.profile());
    const chat = bot.chatSessionId!;
    const titles = ['Alpha fix', 'Beta fix'];
    let answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.startsWith('Updates from')) return;
      if (text.endsWith('Two things')) for (const title of titles) await call('start_job', { project: 'repo', title, brief: title });
      else for (const title of titles) answers.push((await call('request_merge', { job: world.jobOf(title).id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Two things' });
    await vi.waitFor(() => expect(titles.map((title) => status(world, title))).toEqual(['review', 'review']), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n').split('Opened it.')).toHaveLength(3), soon);
    for (const [text, second] of [['Merge it', 'The user was asked'], ['Merge both', 'Merged.']] as const) {
      answers = [];
      await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
      await world.manager.send(chat, { text });
      await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
      expect(answers[1]).toContain(second);
    }
    expect(world.github.merge).toHaveBeenCalledTimes(2);
  });

  it('B-13: wanting it merged in a longer message takes one click, and the bot says where', async () => {
    const world = await makeWorld();
    const started: string[] = [];
    const answers: string[] = [];
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'x\n'); say('Done.'); };
    world.chat = async ({ text, call }) => {
      if (text.endsWith('merge it when the checks pass.')) started.push((await call('start_job', { project: 'repo', title: 'Fix it', brief: 'x' })).text);
      if (text.endsWith('Ready?') || text.includes('call request_merge')) answers.push((await call('request_merge', { job: world.jobOf('Fix it').id, summary: 'x', ...(answers.length ? {} : { user_instruction: 'merge it when the checks pass' }) })).text);
    };
    const bot = await world.service.create(world.profile());
    const chat = bot.chatSessionId!;
    const idle = () => vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Fix the flicker, and merge it when the checks pass.' });
    await vi.waitFor(() => expect(started[0]).toContain('“Merge when ready”'), soon);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Done.'), soon);
    const pr = world.openPr(world.jobOf('Fix it'), { checks: 'running' });
    await idle();
    await world.manager.send(chat, { text: 'Ready?' });
    // It can't even claim that you allowed it.
    await vi.waitFor(() => expect(answers[0]).toContain('user_instruction'), soon);
    await idle();
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[1]).toContain('still running'), soon);
    expect(world.jobOf('Fix it').mayMerge).toBeUndefined();
    await idle();
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    // The click looks at GitHub right away, without waiting for the next round.
    expect(await world.service.jobAction(world.jobOf('Fix it').id, 'merge')).toContain('merges once it’s ready');
    await vi.waitFor(() => expect(world.jobOf('Fix it').mergedBy).toBe('bot'), soon);
    expect((await world.items(chat)).filter((item) => item.kind === 'info' && item.mergeRequest)).toEqual([]);
  });

  it.each(['asks again', 'does not'])('B-13: whatever you write puts a waiting merge on hold, and it goes ahead only if the bot %s', async (then) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Ready?') || then === 'asks again' && text.includes('is ready to merge, but')) await call('request_merge', { job: job.id, summary: 'x' });
    };
    const say = async (text: string) => { await world.manager.send(chat, { text }); await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); };
    await vi.waitFor(() => expect(world.chatTurns.join()).toContain('Opened a pull request.'), soon);
    await say('Ready?');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    await say('It looks a bit off on my phone');
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('is ready to merge, but'), soon);
    if (then === 'asks again') await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergedBy).toBe('bot'), soon);
    else {
      world.clock.now += 60_000;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(world.github.merge).not.toHaveBeenCalled();
      expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    }
  });

  it.each(['edit', 'attachment'])('B-13: a message counts from the moment you send it, while its %s is still being worked on', async (what) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    let release: () => void = () => undefined;
    slow.until = world.rewinding = new Promise<void>((resolve) => { release = resolve; });
    const mine = (await world.items(chat)).findLast((item) => item.kind === 'user' && item.text === 'Ready?')!;
    const sending = what === 'edit' ? world.manager.editAndResend(chat, mine.id, { text: 'It deletes data.' })
      : world.manager.send(chat, { text: 'It deletes data.', files: [{ name: 'log.txt', mime: 'text/plain', data: 'eA==' }] as never });
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('passed'), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.github.merge).not.toHaveBeenCalled();
    slow.until = undefined;
    release();
    await sending;
    await vi.waitFor(() => expect(world.chatTurns.some((text) => text.includes('It deletes data.'))).toBe(true), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: a message on its way into a running turn is unread until it gets there', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Have a look')) await new Promise<void>((resolve) => { go = resolve; });
      if (/Have a look|deletes data$/.test(text)) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    const preamble = Reflect.get(world.manager, 'preamble') as { prepare: (...args: unknown[]) => Promise<unknown> };
    const prepare = preamble.prepare.bind(preamble);
    let release: () => void = () => undefined;
    const preparing = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(preamble, 'prepare').mockImplementation(async (...args) => { await preparing; return prepare(...args); });
    const steering = world.manager.send(chat, { text: 'The migration deletes data', mode: 'steer' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    go();
    await vi.waitFor(() => expect(answers[0]).toContain('haven’t read yet'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    release();
    await steering;
    await vi.waitFor(() => expect(answers[1], 'it has read it, so it is its call').toBe('Merged.'), soon);
  });

  it('B-13: what you write into a running turn is read before anything merges, however long that turn takes to end', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let go: () => void = () => undefined;
    let end: () => void = () => undefined;
    world.interrupting = new Promise<void>((resolve) => { end = resolve; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Have a look')) await new Promise<void>((resolve) => { go = resolve; });
      if (/Have a look$|mobile layout first$/.test(text)) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
      if (text.endsWith('Have a look')) await new Promise(() => undefined);
    };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    await world.manager.send(chat, { text: 'Check the mobile layout first', mode: 'steer' });
    go();
    await vi.waitFor(() => expect(answers[0]).toContain('haven’t read yet'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    end();
    await vi.waitFor(() => expect(answers[1], 'it has read it, so it is its call').toBe('Merged.'), soon);
  });

  it('B-25: what you change about a bot while it compacts is known to its next turn from the start', async () => {
    const world = await makeWorld();
    const { botId, chat } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    let done: () => void = () => undefined;
    world.compacting = new Promise<void>((resolve) => { done = resolve; });
    void world.manager.compact(chat);
    await world.service.setMemory(botId, 'Never merge on a Friday.');
    const starts = world.chatStarts.length;
    const sending = world.manager.send(chat, { text: 'Hello' });
    done();
    await sending;
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Hello'), soon);
    expect(world.chatStarts).toHaveLength(starts + 1);
    expect(world.chatStarts.at(-1)).toContain('Never merge on a Friday.');
  });

  it('B-13: what you change about a bot while it works is known to it before it merges anything', async () => {
    const world = await makeWorld();
    const { botId, chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Have a look')) return;
      await new Promise<void>((resolve) => { go = resolve; });
      for (let n = 0; n < 2; n++) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    await world.service.setMemory(botId, 'Never merge on a Friday.');
    go();
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    // It calls both in one breath, so it can't have read what the first one said.
    for (const answer of answers) expect(answer).toContain('Never merge on a Friday.');
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it.each(['auto', 'ask'] as const)('B-13: a turn that began before you changed its bot can only ask you, and the next one decides (merging: %s)', async (merge) => {
    const world = await makeWorld({ waits: { readMs: 0 } });
    const { botId, chat, job } = await withPr(world, { merge });
    world.openPr(job);
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      const again = text.includes('changed something about you');
      if (!again && !text.endsWith('Have a look')) return;
      if (!again) await new Promise<void>((resolve) => { go = resolve; });
      for (let n = 0; n < (again ? 1 : 2); n++) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    await world.service.setMemory(botId, 'Never merge on a Friday.');
    go();
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(1), soon);
    expect(answers[0]).toContain('Never merge on a Friday.');
    expect(answers[1]).toContain(merge === 'ask' ? 'The user was asked' : 'Nothing was merged');
    if (merge === 'ask') return;
    await vi.waitFor(() => expect(answers[2], 'it was told of that at its start').toBe('Merged.'), soon);
    expect(world.chatStarts.at(-1)).toContain('Never merge on a Friday.');
  });

  it('B-13: stopping the bot also stops the merge it is asking for', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let look: () => void = () => undefined;
    world.lastLook = new Promise<void>((resolve) => { look = resolve; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.github.merge).toHaveBeenCalled(), soon);
    await world.manager.interrupt(chat);
    look();
    await vi.waitFor(() => expect(answers[0]).toContain('Nothing was merged'), soon);
    expect(world.jobOf('Fix the flicker').mergedBy).toBeUndefined();
  });

  it.each(['stop the job', 'press “Ask me first”', 'write “don’t merge it yet”', 'write something else', 'write to the job'])('B-13: you can %s until the very moment GitHub gets the merge', async (what) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let look: () => void = () => undefined;
    world.lastLook = new Promise<void>((resolve) => { look = resolve; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await world.manager.send(chat, { text: 'Ready?' });
    // GitHub is being asked once more, which can take a second.
    await vi.waitFor(() => expect(world.github.merge).toHaveBeenCalled(), soon);
    if (what === 'stop the job') expect(await world.service.jobAction(job.id, 'stop')).toBe('Stopped. It will ask before it merges.');
    else if (what === 'press “Ask me first”') expect(await world.service.jobAction(job.id, 'ask')).toBe('It will ask you first');
    else if (what === 'write to the job') await world.manager.send(job.sessionIds[0]!, { text: 'Undo the migration first' });
    else await world.manager.send(chat, { text: what === 'write something else' ? 'The migration deletes data' : 'Don’t merge it yet', mode: 'queue' });
    look();
    await vi.waitFor(() => expect(answers[0]).toContain('Nothing was merged'), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.jobOf('Fix the flicker').mergedBy).toBeUndefined();
    expect([...world.prs.values()][0]!.state).toBe('open');
  });

  it('B-12: gives GitHub time to work out whether it can be merged, and asks you only if that never comes', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const preview = world.github.preview.getMockImplementation()!;
    world.github.preview.mockResolvedValue({ error: UNCONFIRMED });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const cards = async () => (await world.items(chat)).filter((item) => item.kind === 'info' && item.mergeRequest).length;
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[0]).toContain('looks again in a minute'), soon);
    expect(await cards()).toBe(0);
    world.github.preview.mockImplementation(preview);
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergedBy).toBe('bot'), soon);

    // Another one, which GitHub never makes up its mind about.
    world.github.preview.mockResolvedValue({ error: UNCONFIRMED });
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'more.txt', 'more\n'); world.openPr(world.jobOf('One more'), { checks: 'running' }); say('Opened another.'); };
    world.chat = async ({ text, call }) => {
      if (text.endsWith('One more')) await call('start_job', { project: 'repo', title: 'One more', brief: 'One more' });
      if (text.includes('Opened another.')) await call('request_merge', { job: world.jobOf('One more').id, summary: 'x' });
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'One more' });
    await vi.waitFor(() => expect(world.jobOf('One more').mergeRequest).toBeDefined(), soon);
    // Its checks alone take longer than GitHub gets for this, which doesn't count.
    const other = world.prs.get(world.jobOf('One more').pr!.url)!;
    const looked = world.github.preview.mock.calls.length;
    world.prs.set(other.url, { ...other, checks: 'passed' });
    world.clock.now += 11 * 60_000;
    await vi.waitFor(() => expect(world.github.preview.mock.calls.length).toBeGreaterThan(looked), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await cards()).toBe(0);
    world.clock.now += 11 * 60_000;
    await vi.waitFor(async () => expect(await cards()).toBe(1), soon);
  });

  it('B-13: a message that was never sent does not hold anything up for good', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    world.chat = async ({ text }) => { if (text.endsWith('Have a look')) await new Promise(() => undefined); };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    await world.manager.send(chat, { text: 'And another thing', mode: 'queue' });
    await world.manager.stop(chat);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[0]).toBe('Merged.'), soon);
  });

  it('B-13: editing what you wrote counts as writing it', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const mine = (await world.items(chat)).findLast((item) => item.kind === 'user' && item.text === 'Ready?')!;
    await world.manager.editAndResend(chat, mine.id, { text: 'Is it ready? Don’t merge it yet.' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mayMerge).toBe(false), soon);
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('passed'), soon);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: a merge cannot be asked for while the bot has not read your last message', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Is it ready?')) return;
      await new Promise<void>((resolve) => { go = resolve; });
      answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await vi.waitFor(() => expect(world.chatTurns.join()).toContain('Opened a pull request.'), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Is it ready?' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Is it ready?'), soon);
    await world.manager.send(chat, { text: 'It looks a bit off', mode: 'queue' });
    go();
    await vi.waitFor(() => expect(answers[0]).toContain('haven’t read yet'), soon);
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it.each([
    'stop the job', 'drop the job', 'turn a suggestion down for good', 'press “Ask me first”', 'write anything', 'write “don’t merge”', 'turn the switch off', 'tell the bot to remember something'
  ])('B-13: a merge doesn’t go through when you %s while GitHub is still answering', async (what) => {
    const world = await makeWorld();
    const { botId, chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const preview = world.github.preview.getMockImplementation()!;
    let answer: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    world.github.preview.mockImplementation(async (url) => { await answering; return preview(url); });
    const answers: string[] = [];
    let dropped: Promise<string> | undefined;
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Ready?')) return;
      await call('suggest', { project: 'repo', title: 'Publish the package', reason: 'x', brief: 'x' });
      answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Ready?', mode: 'queue' });
    await vi.waitFor(() => expect(world.github.preview).toHaveBeenCalled(), soon);
    if (what === 'stop the job') expect(await world.service.jobAction(job.id, 'stop')).toBe('Stopped. It will ask before it merges.');
    else if (what === 'press “Ask me first”') expect(await world.service.jobAction(job.id, 'ask')).toBe('It will ask you first');
    else if (what === 'turn the switch off') await world.service.update(botId, world.profile({ merge: 'ask' }));
    else if (what === 'tell the bot to remember something') await world.service.setMemory(botId, 'Never merge on a Friday.');
    else if (what === 'turn a suggestion down for good') await world.service.answerSuggestion(world.state().suggestions[0]!.id, 'never');
    else if (what === 'drop the job') dropped = world.service.jobAction(job.id, 'drop');
    else await world.manager.send(chat, { text: what === 'write anything' ? 'nice colour' : 'Don’t merge it yet', mode: 'queue' });
    answer();
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toContain('Nothing was merged');
    if (dropped) {
      expect(await dropped).toContain('Dropped and cleaned up');
      expect(world.jobOf('Fix the flicker').ended?.outcome).toBe('dropped');
    }
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: asking a second time does not bring back a merge you stopped meanwhile', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const ask = async () => { await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); await world.manager.send(chat, { text: 'Ready?' }); };
    await ask();
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    const facts = world.github.facts.getMockImplementation()!;
    let answer: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    world.github.facts.mockClear();
    world.github.facts.mockImplementation(async (target) => { await answering; return facts(target); });
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    await ask();
    await vi.waitFor(() => expect(world.github.facts).toHaveBeenCalled(), soon);
    expect(await world.service.jobAction(job.id, 'stop')).toContain('It will ask before it merges');
    answer();
    await vi.waitFor(() => expect(answers[1]).toContain('Nothing was merged'), soon);
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: a review the bot has not read puts a merge on hold as well', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const ask = async () => { await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); await world.manager.send(chat, { text: 'Ready?' }); };
    await ask();
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    // It comes in while the checks run.
    const mika = { id: 'c1', author: 'mika', body: 'This breaks the narrow layout.' };
    world.prs.set(pr.url, { ...pr, checks: 'passed', comments: [mika] });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('This breaks the narrow layout.'), soon);
    expect(world.chatTurns.join('\n')).toContain('Checks passed');
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    // It comes in just before the bot asks.
    world.prs.set(pr.url, { ...pr, checks: 'passed', comments: [mika, { id: 'c2', author: 'mika', body: 'Never mind, that was another branch.' }] });
    await ask();
    await vi.waitFor(() => expect(answers[1]).toContain('Never mind, that was another branch.'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    await ask();
    await vi.waitFor(() => expect(answers[2]).toBe('Merged.'), soon);
  });

  it('B-13: a review that waits for a busy bot is read before anything merges', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job);
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Have a look')) return;
      await new Promise<void>((resolve) => { go = resolve; });
      const ask = async () => (await call('request_merge', { job: job.id, summary: 'x' })).text;
      answers.push(...await Promise.all([ask(), ask()]));
      answers.push(await ask());
    };
    await vi.waitFor(() => expect(world.chatTurns.join()).toContain('Opened a pull request.'), soon);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'), soon).catch(() => undefined);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    // The app hears of the pull request, and of a comment on it, while the bot is in the middle of this turn.
    await world.service.jobAction(job.id, 'stop');
    await world.manager.send(job.sessionIds[0]!, { text: 'Look again' });
    world.prs.set(pr.url, { ...pr, comments: [{ id: 'c3', author: 'mika', body: 'This breaks the narrow layout.' }] });
    await vi.waitFor(() => expect(world.state().events.map((event) => event.text).join()).toContain('This breaks the narrow layout.'), soon);
    await world.service.jobAction(job.id, 'merge');
    go();
    await vi.waitFor(() => expect(answers).toHaveLength(3), soon);
    for (const answer of answers.slice(0, 2)) expect(answer, 'asked twice at once, before it could read either answer').toContain('This breaks the narrow layout.');
    expect(answers[2], 'it has read it now').toBe('Merged.');
    expect(world.github.merge).toHaveBeenCalledTimes(1);
  });

  it('B-13: commits somebody else pushed are looked at before they merge', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const ask = async () => { await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); await world.manager.send(chat, { text: 'Ready?' }); };
    await ask();
    await vi.waitFor(() => expect(answers[0]).toContain('still running'), soon);
    await world.service.jobAction(job.id, 'stop');
    await world.service.jobAction(job.id, 'merge');
    world.prs.set(pr.url, { ...pr, head: await world.commit(job.worktree!.path, 'theirs.txt', 'x\n'), checks: 'passed' });
    await ask();
    await vi.waitFor(() => expect(answers[1]).toContain('not what this job last reported'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    await ask();
    await vi.waitFor(() => expect(answers[2]).toBe('Merged.'), soon);
  });

  it.each([false, true])('B-13: somebody else’s commits count even when they were there before the app first saw the pull request (pulled in: %s)', async (pulled) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const tip = git(world.repo, 'rev-parse', job.worktree!.branch);
    const theirs = git(world.repo, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'Theirs');
    // Pulled into the job's own folder since, so its branch has it too.
    if (pulled) git(job.worktree!.path, 'merge', '-q', '--ff-only', theirs);
    world.openPr(job, { head: theirs });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    for (const expected of ['not what this job last reported', 'Merged.']) {
      await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
      await world.manager.send(chat, { text: 'Ready?' });
      await vi.waitFor(() => expect(answers.at(-1)).toContain(expected), soon);
    }
    expect(world.github.merge).toHaveBeenCalledTimes(1);
  });

  it('B-13: a “merge it” that never reached the bot allows nothing', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world);
    world.openPr(job);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Have a look')) await new Promise(() => undefined);
      if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    vi.spyOn(Reflect.get(world.manager, 'preamble') as { prepare: () => Promise<unknown> }, 'prepare').mockRejectedValueOnce(new Error('No room on the disk.'));
    await world.manager.send(chat, { text: 'Merge it', mode: 'steer' });
    await vi.waitFor(async () => expect((await world.items(chat)).some((item) => item.kind === 'info' && item.text.includes('No room on the disk'))).toBe(true), soon);
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[0]).toContain('The user was asked'), soon);
    expect(world.jobOf('Fix the flicker').mayMerge).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: dismissing a card stops a merge that is being prepared behind it', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const preview = world.github.preview.getMockImplementation()!;
    world.github.preview.mockResolvedValueOnce({ error: 'GitHub is blocking this merge.' });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const ask = async () => { await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); await world.manager.send(chat, { text: 'Ready?' }); };
    const card = async () => (await world.items(chat)).findLast((item) => item.kind === 'info' && !!item.mergeRequest) as Extract<TranscriptItem, { kind: 'info' }> | undefined;
    await ask();
    await vi.waitFor(async () => expect(await card()).toBeDefined(), soon);
    let answer: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    world.github.preview.mockClear();
    world.github.preview.mockImplementation(async (url) => { await answering; return preview(url); });
    await ask();
    await vi.waitFor(() => expect(world.github.preview).toHaveBeenCalled(), soon);
    world.manager.resolveMergeCard(chat, (await card()) as never, 'dismissed');
    answer();
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker')).toMatchObject({ sentBack: 1, mayMerge: false }), soon);
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers[1]).toContain('Nothing was merged');
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: “Ask me first” wins from a “merge it” that is still being handled', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world);
    world.openPr(job);
    const transcript = world.manager.transcript.bind(world.manager);
    let release: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => { release = resolve; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Merge it')) return;
      vi.spyOn(world.manager, 'transcript').mockImplementation(async (id) => { if (id === chat) await reading; return transcript(id); });
      answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Merge it' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('passed'), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await world.service.jobAction(job.id, 'ask');
    release();
    await vi.waitFor(() => expect(answers[0]).toContain('Nothing was merged'), soon);
    expect(world.jobOf('Fix the flicker')).toMatchObject({ mayMerge: false });
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: does not merge a job that is at work again, or that the bot has sent more work', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    const answers: string[] = [];
    let finish: () => void = () => undefined;
    world.job = ({ say }) => new Promise<void>((resolve) => { finish = () => { say('Renamed it.'); resolve(); }; });
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
      if (text.endsWith('Rename it too')) await call('message_job', { job: job.id, text: 'Rename it' });
    };
    const say = async (text: string) => { await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); await world.manager.send(chat, { text }); };
    await say('Ready?');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    await say('Rename it too');
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Rename it'), soon);
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    await say('Ready?');
    await vi.waitFor(() => expect(answers[1]).toContain('still working'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    // Told while it works, it goes through once it is ready.
    world.chat = async ({ text, call }) => { if (text.endsWith('Merge it when ready') || text.includes('Renamed it.')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await world.service.update(world.jobOf('Fix the flicker').botId, world.profile({ merge: 'ask' }));
    await say('Merge it when ready');
    await vi.waitFor(() => expect(answers[2]).toContain('without being asked again, but it isn’t ready'), soon);
    finish();
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergedBy).toBe('bot'), soon);
  });

  it('B-13: a report that could not be saved is tried again, and nothing merges until it is', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const update = BotStore.prototype.update;
    let full = true;
    vi.spyOn(BotStore.prototype, 'update').mockImplementation(async function (this: BotStore, change) {
      if (full) throw new Error('No room on the disk.');
      return update.call(this, change) as never;
    });
    world.job = ({ say }) => say('Don’t merge this: it deletes data.');
    await world.manager.send(job.sessionIds[0]!, { text: 'Check it again' });
    await vi.waitFor(() => { expect(world.jobTurns.at(-1)).toBe('Check it again'); expect(world.sessionOf(job).status).toBe('idle'); }, soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    full = false;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('it deletes data'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it.each(['finished', 'was stopped'])('B-13: after a restart nothing merges until the app knows how a job %s, even if it cannot save that at first', async (how) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const update = BotStore.prototype.update;
    let full = true;
    vi.spyOn(BotStore.prototype, 'update').mockImplementation(async function (this: BotStore, change) {
      if (full) throw new Error('No room on the disk.');
      return update.call(this, change) as never;
    });
    world.job = ({ say }) => { say('Don’t merge this: it deletes data.'); return how === 'finished' ? undefined : new Promise(() => undefined); };
    await world.manager.send(job.sessionIds[0]!, { text: 'Check it again' });
    await vi.waitFor(async () => expect((await world.items(job.sessionIds[0]!)).some((item) => item.kind === 'assistant' && item.text.includes('deletes data'))).toBe(true), soon);
    if (how === 'finished') await vi.waitFor(() => expect(world.sessionOf(job).status).toBe('idle'), soon);
    const again = await world.restart();
    const answers: string[] = [];
    again.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await new Promise((resolve) => setTimeout(resolve, 60));
    await again.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(again.github.merge).not.toHaveBeenCalled();
    full = false;
    // The bot is woken for both; what it hears first may be the next message.
    await vi.waitFor(() => expect(again.state().events.map((event) => event.text).join() + again.chatTurns.join()).toContain('it deletes data'), soon);
    await vi.waitFor(() => expect(again.manager.get(chat)?.status).toBe('idle'), soon);
    await again.manager.send(chat, { text: 'And now?' });
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('it deletes data'), soon);
    expect(again.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: does not merge on what it last saw while GitHub cannot be asked', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' }, undefined, { checks: 'none' });
    const [pr] = [...world.prs.values()] as [PrFacts];
    expect(world.jobOf('Fix the flicker').pr?.state).toBe('open');
    world.clock.now += 5 * 60_000;
    const facts = world.github.facts.getMockImplementation()!;
    world.github.facts.mockResolvedValue(undefined);
    world.prs.set(pr.url, { ...pr, comments: [{ id: 'c1', author: 'mika', body: 'It deletes data.' }] });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[0]).toContain('GitHub could not be asked'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    world.github.facts.mockImplementation(facts);
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('mika: It deletes data.'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: asks you when it could not read every comment', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job, { incomplete: true });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(async () => expect((await world.items(chat)).find((item) => item.kind === 'info' && !!item.mergeRequest)).toMatchObject({ mergeRequest: { reason: expect.stringContaining('comments could not be read') } }), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: a job that has just finished is heard before it merges', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let go: () => void = () => undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Have a look')) return;
      await new Promise<void>((resolve) => { go = resolve; });
      answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    // The bot asks in the very moment the job's turn is over, before the app has passed on what it said.
    world.job = ({ say }) => { say('Don’t merge this: it deletes data.'); };
    world.manager.subscribe(({ sessionId, event }) => { if (sessionId === job.sessionIds[0] && event.type === 'status' && event.status === 'idle' && world.jobTurns.at(-1) === 'Check it again') go(); });
    await world.manager.send(job.sessionIds[0]!, { text: 'Check it again' });
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toMatch(/still working|just finished|it deletes data/);
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('it deletes data'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: work you gave a job yourself is judged before it merges, however quickly it was done', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    let free: () => void = () => undefined;
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' });
      if (text.endsWith('Think about something else')) await new Promise<void>((resolve) => { free = resolve; });
    };
    const say = async (text: string) => { await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); await world.manager.send(chat, { text }); };
    await say('Think about something else');
    free();
    await say('Ready?');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    // Nothing typed to the bot from here on: only the job itself moves.
    world.job = ({ say: reply }) => reply('Renamed nothing after all.');
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    await world.manager.send(job.sessionIds[0]!, { text: 'Rename it if needed' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Renamed nothing after all.'), soon);
    world.clock.now += 60_000;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
  });

  it('B-13: a waiting merge is not forgotten when you cut the job off yourself', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job, { checks: 'none' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?') || text.includes('was stopped')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    world.job = () => new Promise<void>(() => undefined);
    await world.manager.send(job.sessionIds[0]!, { text: 'One more thing' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('One more thing'), soon);
    // The app looks at the pull request while it works, as it would within a minute.
    world.github.facts.mockClear();
    world.clock.now += 120_000;
    await vi.waitFor(() => expect(world.github.facts).toHaveBeenCalled(), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.github.merge).not.toHaveBeenCalled();
    await world.manager.interrupt(job.sessionIds[0]!);
    world.clock.now += 120_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergedBy).toBe('bot'), soon);
  });

  it('B-13: a restart makes the bot decide again about a merge that was waiting', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const again = await world.restart();
    await vi.waitFor(() => expect(again.github.facts).toHaveBeenCalled(), soon);
    // As many things happen as had happened when it asked, which must not make the old request count again.
    for (const text of ['Hello', 'Anything new?']) {
      await again.manager.send(chat, { text });
      await vi.waitFor(() => expect(again.chatTurns.at(-1)).toContain(text), soon);
      await vi.waitFor(() => expect(again.manager.get(chat)?.status).toBe('idle'), soon);
    }
    again.prs.set(pr.url, { ...pr, checks: 'passed' });
    again.clock.now += 60_000;
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('is ready to merge'), soon);
    expect(again.github.merge).not.toHaveBeenCalled();
    again.chat = async ({ text, call }) => { if (text.endsWith('Go on')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await vi.waitFor(() => expect(again.manager.get(chat)?.status).toBe('idle'), soon);
    await again.manager.send(chat, { text: 'Go on' });
    await vi.waitFor(() => expect(again.jobOf('Fix the flicker').mergedBy).toBe('bot'), soon);
  });

  it('B-13: does not merge underneath a job you sent more work yourself', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    let finish: () => void = () => undefined;
    world.job = ({ say }) => new Promise<void>((resolve) => { finish = () => { say('Also renamed it.'); resolve(); }; });
    await world.manager.send(job.sessionIds[0]!, { text: 'Rename it too' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Rename it too'), soon);
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('passed'), soon);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(world.github.merge).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Also renamed it.'), soon);
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it.each(['stopped', 'crashed'])('B-13: nothing merges behind your back when a job you wrote to yourself is %s and its harness says nothing about it', async (how) => {
    const world = await makeWorld();
    world.leavesOpen = true;
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => { expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    let crash: () => void = () => undefined;
    world.job = ({ ctx, say }) => { say('It deletes data, so'); return new Promise<void>(() => { crash = () => ctx.emit({ type: 'status', status: 'stopped', detail: 'pi exited (1)' }); }); };
    await world.manager.send(job.sessionIds[0]!, { text: 'Does the migration delete data?' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Does the migration delete data?'), soon);
    if (how === 'crashed') crash();
    else await world.manager.stop(job.sessionIds[0]!);
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 120_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain(how === 'crashed' ? 'Its session stopped with an error: pi exited (1)' : 'Its session was stopped.'), soon);
    expect(world.chatTurns.join('\n')).toContain('It deletes data, so');
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
  });

  it('B-13: a message for a job holds its merge back even if it never arrives, and the bot hears of that', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => { expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    vi.spyOn(Reflect.get(world.manager, 'preamble') as { prepare: () => Promise<unknown> }, 'prepare').mockImplementationOnce(async () => {
      // Its checks pass while the message is still on its way.
      world.prs.set(pr.url, { ...pr, checks: 'passed' });
      world.clock.now += 120_000;
      await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('passed'), soon);
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error('No room on the disk.');
    });
    await expect(world.manager.send(job.sessionIds[0]!, { text: 'Wait, check the migration' })).rejects.toThrow('No room');
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('that message could not be sent'), soon);
    world.clock.now += 120_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('If it still stands, call request_merge again'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: a job is at work from the moment you write to it, before its harness has the message', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const preamble = Reflect.get(world.manager, 'preamble') as { prepare: (id: string, ...rest: unknown[]) => Promise<unknown> };
    const prepare = preamble.prepare.bind(preamble);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(preamble, 'prepare').mockImplementation(async (id, ...rest) => { if (id === job.sessionIds[0]) await held; return prepare(id, ...rest); });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    const sending = world.manager.send(job.sessionIds[0]!, { text: 'Undo the migration first' });
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[0]).toContain('still working'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    release();
    await sending;
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Undo the migration first'), soon);
  });

  it('B-13: “don’t merge” counts in a job’s own session too', async () => {
    const world = await makeWorld();
    const { job } = await withPr(world, { merge: 'auto' });
    await world.manager.send(job.sessionIds[0]!, { text: 'Don’t merge this before Monday' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mayMerge).toBe(false), soon);
  });

  it('B-13: a message that waited when the app closed is read after the restart, before anything merges', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' });
      if (text.endsWith('What else is open?')) await new Promise(() => undefined);
    };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => { expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    await world.manager.send(chat, { text: 'What else is open?' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('What else is open?'), soon);
    await world.manager.send(chat, { text: 'The migration deletes customer data', mode: 'queue' });
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    const again = await world.restart();
    const answers: string[] = [];
    again.chat = async ({ call }) => { answers.push((await call('start_job', { project: 'repo', title: 'Undo it', brief: 'x' })).text); };
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('The migration deletes customer data'), soon);
    await vi.waitFor(() => expect(answers[0], 'it is news by now, not an order').toContain('Only the user starts work'), soon);
    expect((await again.items(chat)).some((item) => item.kind === 'info' && item.text.includes('got your last message'))).toBe(true);
    await vi.waitFor(() => expect(again.state().unread).toEqual([]), soon);
    expect(again.github.merge).not.toHaveBeenCalled();
  });

  it.each(['on its way', 'waiting for a place'])('B-13: a merge does not overtake a follow-up that is %s', async (where) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const answers: string[] = [];
    let finish: () => void = () => undefined;
    if (where === 'waiting for a place') {
      // Three others take every place.
      world.job = () => new Promise<void>((resolve) => { const before = finish; finish = () => { before(); resolve(); }; });
      world.chat = async ({ text, call }) => { if (text.endsWith('Three more')) for (const n of [1, 2, 3]) await call('start_job', { project: 'repo', title: `Other ${n}`, brief: `Other ${n}` }); };
      await world.manager.send(chat, { text: 'Three more' });
      await vi.waitFor(() => expect(world.jobTurns.filter((text) => text.startsWith('Other'))).toHaveLength(3), soon);
      await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    }
    const preamble = Reflect.get(world.manager, 'preamble') as { prepare: (id: string, ...rest: unknown[]) => Promise<unknown> };
    const prepare = preamble.prepare.bind(preamble);
    vi.spyOn(preamble, 'prepare').mockImplementation(async (id, ...rest) => { if (id === job.sessionIds[0]) await new Promise((resolve) => setTimeout(resolve, 150)); return prepare(id, ...rest); });
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Go')) return;
      const both = await Promise.all([call('message_job', { job: job.id, text: 'Review it before it merges' }), call('request_merge', { job: job.id, summary: 'x' })]);
      answers.push(...both.map((answer) => answer.text));
      if (where === 'waiting for a place') answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
      answers.push((await call('finish_job', { job: job.id, outcome: 'done', summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Go' });
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(2), soon);
    for (const answer of answers.slice(1, -1)) expect(answer).toMatch(/still working|Nothing was merged/);
    expect(answers.at(-1), 'nor is it called done').toMatch(/still working|still open/);
    expect(world.github.merge).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(world.jobTurns).toContain('Review it before it merges'), soon);
  });

  it('B-13: nothing merges while another pair of eyes still waits to be told what to look at', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let finish: () => void = () => undefined;
    world.job = ({ text }) => text.startsWith('Other') ? new Promise<void>((resolve) => { const before = finish; finish = () => { before(); resolve(); }; }) : undefined;
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Three more')) for (const n of [1, 2, 3]) await call('start_job', { project: 'repo', title: `Other ${n}`, brief: `Other ${n}` });
      if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text);
    };
    await world.manager.send(chat, { text: 'Three more' });
    await vi.waitFor(() => { expect(world.jobTurns.filter((text) => text.startsWith('Other'))).toHaveLength(3); expect(world.manager.get(chat)?.status).toBe('idle'); }, soon);
    // As after a restart in the moment a reviewer was added: every place is taken, and it waits for one.
    await (Reflect.get(world.service, 'ctx') as { editJob(id: string, change: (draft: { briefs?: object }) => void): Promise<void> }).editJob(job.id, (draft) => { draft.briefs = { [job.sessionIds[0]!]: 'Review it' }; });
    expect(status(world, 'Fix the flicker')).toBe('queued');
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers[0]).toContain('still working'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(world.jobTurns).toContain('Review it'), soon);
  });

  it.each(['works', 'cannot start'])('B-13: asking for another pair of eyes puts a waiting merge on hold, also when that session %s', async (how) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    let go: () => void = () => undefined;
    world.job = ({ say }) => say('Reviewed: it deletes data.');
    world.chat = async ({ text, call }) => {
      if (!text.endsWith('Ready?')) return;
      await call('request_merge', { job: job.id, summary: 'x' });
      if (how === 'cannot start') world.jobRefuses = () => 'Please sign in';
      await call('add_session', { job: job.id, brief: 'Review it before it merges' });
      await new Promise<void>((resolve) => { go = resolve; });
    };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').sessionIds).toHaveLength(2), soon);
    // What came of it is on file, but the bot is still in the middle of its turn.
    await vi.waitFor(() => expect(world.state().events.map((event) => event.text).join()).toContain(how === 'works' ? 'it deletes data' : 'Please sign in'), soon);
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.checks).toBe('passed'), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    go();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain(how === 'works' ? 'it deletes data' : 'Please sign in'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: a card counts as dismissed even in the moment before the app has noted it down', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world);
    world.openPr(job);
    const post = world.manager.postCard.bind(world.manager);
    vi.spyOn(world.manager, 'postCard').mockImplementation((id, card) => {
      const item = post(id, card);
      if (card.mergeRequest) world.manager.resolveMergeCard(chat, { id: item, kind: 'info', ts: 1, level: 'info', text: '', mergeRequest: card.mergeRequest }, 'dismissed');
      return item;
    });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker')).toMatchObject({ sentBack: 1, mayMerge: false }), soon);
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
  });

  it('B-13: a card you dismissed is not followed by a merge without one', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const preview = world.github.preview.getMockImplementation()!;
    world.github.preview.mockResolvedValueOnce({ error: 'GitHub is blocking this merge.' });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    const cards = async () => (await world.items(chat)).filter((item) => item.kind === 'info' && !!item.mergeRequest) as Extract<TranscriptItem, { kind: 'info' }>[];
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(async () => expect(await cards()).toHaveLength(1), soon);
    world.manager.resolveMergeCard(chat, (await cards())[0] as never, 'dismissed');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').sentBack).toBe(1), soon);
    world.github.preview.mockImplementation(preview);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(async () => expect((await cards()).at(-1)?.mergeRequest?.reason).toBe('This job asks before it is merged.'), soon);
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('B-13: promises nothing about a merge that GitHub already has', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    const merge = world.github.merge.getMockImplementation()!;
    let answer: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    world.github.merge.mockImplementation(async (request, wanted) => { expect(wanted()).toBe(true); await answering; return merge(request, () => true); });
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' }); };
    await world.manager.send(chat, { text: 'Ready?', mode: 'queue' });
    await vi.waitFor(() => expect(world.github.merge).toHaveBeenCalled(), soon);
    expect(await world.service.jobAction(job.id, 'ask')).toContain('GitHub already has its merge');
    expect(await world.service.jobAction(job.id, 'stop')).toBe('Stopped, but GitHub already has its merge');
    const dropped = world.service.jobAction(job.id, 'drop');
    answer();
    expect(await dropped).toContain('already ended: Pull request 1 was merged');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker')).toMatchObject({ mergedBy: 'bot', ended: { outcome: 'landed' } }), soon);
  });

  it('B-13: a merge that GitHub refuses after you stopped the job asks you nothing', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    world.openPr(job);
    let answer: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    world.github.merge.mockImplementation(async (_request, wanted) => { expect(wanted()).toBe(true); await answering; return { ok: false, output: 'GitHub is blocking this merge.' }; });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(world.github.merge).toHaveBeenCalled(), soon);
    await world.service.jobAction(job.id, 'stop');
    answer();
    await vi.waitFor(() => expect(answers[0]).toContain('Nothing was merged'), soon);
    expect((await world.items(chat)).filter((item) => item.kind === 'info' && item.mergeRequest)).toEqual([]);
  });

  it.each(['the bot', 'you'])('B-13: stopping a job also stops a merge that waits for its checks, whether %s did it', async (who) => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job, { checks: 'running' });
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (text.endsWith('Ready?')) await call('request_merge', { job: job.id, summary: 'x' });
      if (text.endsWith('I’d rather see it on Monday')) answers.push((await call('stop_job', { job: job.id })).text);
    };
    const say = async (text: string) => { await world.manager.send(chat, { text }); await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon); };
    await say('Ready?');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').mergeRequest).toBeDefined(), soon);
    if (who === 'you') expect(await world.service.jobAction(job.id, 'stop')).toBe('Stopped. It will ask before it merges.');
    else {
      await say('I’d rather see it on Monday');
      expect(answers).toEqual(['Stopped. It won’t be merged without asking the user. Its work is still there.']);
    }
    expect(world.jobOf('Fix the flicker')).toMatchObject({ mayMerge: false });
    expect(world.jobOf('Fix the flicker').mergeRequest).toBeUndefined();
    world.prs.set(pr.url, { ...pr, checks: 'passed' });
    world.clock.now += 10 * 60_000;
    // The job's own report may come before or after this one.
    const heard = () => world.chatTurns.filter((text) => text.startsWith('Updates from Vocs Code')).join('\n');
    await vi.waitFor(() => expect(heard()).toContain('Checks passed'), soon);
    expect(heard().includes('The user wants to be asked before this one is merged.')).toBe(who === 'you');
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('never saves what it saw on GitHub without the news of it', async () => {
    const world = await makeWorld();
    const { job } = await withPr(world);
    const pr = world.openPr(job);
    world.clock.now += 1;
    const seen: [string | undefined, number, boolean][] = [];
    const update = BotStore.prototype.update;
    vi.spyOn(BotStore.prototype, 'update').mockImplementation(async function (this: BotStore, change) {
      const result = await update.call(this, change);
      const saved = this.current.jobs[0];
      seen.push([saved?.pr?.checks, saved?.seenReview?.comments.length ?? 0, this.current.events.some((event) => event.text.includes('Checks failed') && event.text.includes(pr.url))]);
      return result as never;
    });
    world.prs.set(pr.url, { ...pr, checks: 'failed', comments: [{ id: 'c4', author: 'mika', body: 'Please rename this.' }] });
    world.chat = () => new Promise(() => undefined);
    await world.service.jobAction(job.id, 'stop');
    await world.manager.send(job.sessionIds[0]!, { text: 'Look again' });
    await vi.waitFor(() => expect(seen.some(([checks]) => checks === 'failed')).toBe(true), soon);
    expect(seen.find(([checks]) => checks === 'failed')).toEqual(['failed', 1, true]);
    expect(world.state().events.map((event) => event.key.split(/[.:]/)[0])).toEqual(expect.arrayContaining(['checks', 'review']));
  });

  it('B-10: gives up on checks that fail three times in a row', async () => {
    const world = await makeWorld();
    const { job } = await withPr(world, {}, undefined, { checks: 'failed' });
    let [pr] = [...world.prs.values()] as [PrFacts];
    for (const n of [1, 2, 3]) {
      world.clock.now += 10 * 60_000;
      await vi.waitFor(() => expect(world.jobOf('Fix the flicker').checkFailures).toBe(n), soon);
      if (n < 3) world.prs.set(pr.url, pr = { ...pr, head: await world.commit(job.worktree!.path, `try${n}.txt`, `${n}\n`) });
    }
    await vi.waitFor(() => expect(status(world, 'Fix the flicker')).toBe('needs-you'), soon);
    expect(world.jobOf('Fix the flicker').attention?.text).toContain('3 times in a row');
  });

  it('hides no comment: one that looks like the job’s own only does not wake the bot, and is read before a merge', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job);
    const own = 'Rebased onto main, and checked the narrow layout, the wide one and "print".';
    world.job = ({ ran, say }) => {
      ran('cat > note.md <<EOF\nAll 214 tests pass.\n\nThe narrow layout too.\nEOF');
      ran('gh pr comment 1 --body-file note.md');
      ran(`gh pr comment 1 --body "${own.replaceAll('"', '\\"')}"`);
      say('Commented.');
    };
    await world.manager.send(job.sessionIds[0]!, { text: 'Leave a comment' });
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Commented.'), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const at = Date.now();
    const look = (comments: PrFacts['comments']) => { world.prs.set(pr.url, { ...pr, comments }); world.clock.now += 10 * 60_000; };
    const heard = () => world.chatTurns.join('\n');
    const mine = [{ id: 'c5', author: 'me', body: own, createdAt: at }, { id: 'c10', author: 'me', body: 'All 214 tests pass.\n\nThe narrow layout too.', createdAt: at }];
    const turns = world.chatTurns.length;
    look(mine);
    await vi.waitFor(() => expect(world.state().events.map((event) => event.text).join()).toContain(own), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.chatTurns, 'nothing to wake up for').toHaveLength(turns);

    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.startsWith('Updates from') && text.includes('Comment on it')) for (let i = 0; i < 2; i++) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    // Anybody else's wakes it, and so do the owner's words under the job's own.
    look([...mine, { id: 'c6', author: 'mika', body: own, createdAt: at }]);
    await vi.waitFor(() => expect(heard()).toContain(`mika: ${own}`), soon);
    expect(heard()).toContain(`me, probably the job itself: ${own}`);
    look([{ ...mine[0]!, body: `${own}\n\nEdit: the wide one is still wrong.` }, mine[1]!, { id: 'c6', author: 'mika', body: own, createdAt: at }]);
    await vi.waitFor(() => expect(heard()).toContain('me (edited): '), soon);
    expect(heard()).toContain('Edit: the wide one is still wrong.');
    expect(heard().split(`mika: ${own}`)).toHaveLength(2);
  });

  it('passes on every review that came in while the bot was busy, not only the last', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, {}, undefined, {});
    const [pr] = [...world.prs.values()] as [PrFacts];
    let go: () => void = () => undefined;
    world.chat = async ({ text }) => { if (text.endsWith('Have a look')) await new Promise<void>((resolve) => { go = resolve; }); };
    await world.manager.send(chat, { text: 'Have a look' });
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('Have a look'), soon);
    const comments = [{ id: 'c1', author: 'mika', body: 'The first thing.' }, { id: 'c2', author: 'mika', body: 'The second thing.' }];
    for (const upTo of [1, 2]) {
      world.prs.set(pr.url, { ...pr, comments: comments.slice(0, upTo) });
      world.clock.now += 10 * 60_000;
      await vi.waitFor(() => expect(world.jobOf('Fix the flicker').seenReview?.comments).toHaveLength(upTo), soon);
    }
    go();
    await vi.waitFor(() => expect(world.chatTurns.at(-1)).toContain('The second thing.'), soon);
    expect(world.chatTurns.at(-1)).toContain('The first thing.');
    expect(world.jobOf('Fix the flicker').id).toBe(job.id);
  });

  it('shows the bot a comment that looked like the job’s own before it can merge', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, { merge: 'auto' });
    const pr = world.openPr(job);
    world.job = ({ ran, say }) => { ran('gh pr comment 1 --body "Do not merge this; it deletes existing customer data."'); say('Commented.'); };
    await world.manager.send(job.sessionIds[0]!, { text: 'Leave a comment' });
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Commented.'), soon);
    const answers: string[] = [];
    world.chat = async ({ text, call }) => { if (text.endsWith('Ready?')) for (let i = 0; i < 2; i++) answers.push((await call('request_merge', { job: job.id, summary: 'x' })).text); };
    world.prs.set(pr.url, { ...pr, comments: [{ id: 'c1', author: 'me', body: 'Do not merge this; it deletes existing customer data.', createdAt: Date.now() }] });
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answers).toHaveLength(2), soon);
    expect(answers[0]).toContain('probably the job itself: Do not merge this; it deletes existing customer data.');
    expect(answers[1]).toBe('Merged.');
  });

  it('names the line a comment is about, and does not call it new after GitHub failed to list it once', async () => {
    const world = await makeWorld();
    const { job } = await withPr(world, {}, undefined, {});
    const [pr] = [...world.prs.values()] as [PrFacts];
    const [summary, line] = [{ id: 'PRR_1', author: 'mika', body: 'Two things.' }, { id: 'line-1', author: 'review-bot', body: 'This can be null here.', where: 'src/sidebar.ts:12' }];
    const look = async (comments: PrFacts['comments']) => { world.prs.set(pr.url, { ...pr, comments }); world.clock.now += 10 * 60_000; await vi.waitFor(() => { const seen = world.jobOf('Fix the flicker').seenReview?.comments ?? []; for (const { id } of comments) expect(seen.some((entry) => entry.startsWith(`${id}:`))).toBe(true); }, soon); };
    await look([summary, line]);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('review-bot on src/sidebar.ts:12: This can be null here.'), soon);
    await look([summary]);
    await look([summary, line, { id: 'c9', author: 'mika', body: 'Thanks.' }]);
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Thanks.'), soon);
    expect(world.chatTurns.join('\n').split('This can be null here.')).toHaveLength(2);
    expect(world.jobOf('Fix the flicker').id).toBe(job.id);
    // What it says now may be the opposite of what the bot read.
    world.prs.set(pr.url, { ...pr, comments: [{ ...summary, body: 'Two things. Don’t merge this: it deletes data.' }, line] });
    world.clock.now += 10 * 60_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('mika (edited): Two things. Don’t merge this: it deletes data.'), soon);
    expect(world.chatTurns.join('\n').split('This can be null here.')).toHaveLength(2);
  });

  it('ignores an old merged pull request that happens to share the branch name', async () => {
    const world = await makeWorld();
    const old = git(world.repo, 'rev-parse', 'main');
    const { job } = await withPr(world);
    world.openPr(job, { state: 'merged', head: old });
    world.clock.now += 10 * 60_000;
    await expect(world.service.jobAction(job.id, 'clean')).rejects.toThrow();
    await world.manager.send(job.sessionIds[0]!, { text: 'Look again' });
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.jobOf('Fix the flicker').ended).toBeUndefined();
    expect(await there(job.worktree!.path)).toBe(true);
  });
});

describe('ending a job', () => {
  it('B-14: ends a job whose pull request was merged while it worked, even if GitHub could not be asked when it finished', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); world.openPr(world.jobOf('Fix the flicker')); say('PR is up.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'), soon);
    let finish: () => void = () => undefined;
    world.job = ({ say }) => new Promise<void>((resolve) => { finish = () => { say('Looked once more.'); resolve(); }; });
    await world.manager.send(job.sessionIds[0]!, { text: 'Look once more' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Look once more'), soon);
    const [pr] = [...world.prs.values()] as [PrFacts];
    git(world.repo, 'merge', '--squash', '-q', pr.head!);
    git(world.repo, 'commit', '-qm', 'Squashed');
    world.prs.set(pr.url, { ...pr, state: 'merged' });
    world.clock.now += 10 * 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('merged'), soon);
    const facts = world.github.facts.getMockImplementation()!;
    world.github.facts.mockResolvedValue(undefined);
    finish();
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Looked once more.'), soon);
    expect(world.jobOf('Fix the flicker').ended).toBeUndefined();
    world.github.facts.mockImplementation(facts);
    world.clock.now += 10 * 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker')).toMatchObject({ ended: { outcome: 'landed' }, cleanup: { state: 'done' } }), soon);
  });

  it('B-14: a job that changed nothing is cleaned up as soon as the bot says it is done', async () => {
    const world = await makeWorld();
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.includes('finished a turn')) answer = (await call('finish_job', { job: world.jobOf('Look into it').id, outcome: 'done', summary: 'Nothing to fix.' })).text; };
    const { job } = await withJob(world, 'Look into it');
    await vi.waitFor(() => expect(answer).toContain('cleaned up'), soon);
    expect(world.jobOf('Look into it')).toMatchObject({ ended: { outcome: 'finished' }, cleanup: { state: 'done' } });
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('B-16: keeps uncommitted and unlanded work, says why, and lets the bot settle it', async () => {
    const world = await makeWorld();
    const answers: string[] = [];
    world.job = async ({ text, meta, say }) => {
      if (text.startsWith('Brief')) {
        await world.commit(meta.cwd, 'fix.txt', 'fixed\n');
        await fs.writeFile(path.join(meta.cwd, 'notes.md'), 'draft\n');
      } else {
        await fs.rm(path.join(meta.cwd, 'notes.md'));
        git(world.repo, 'merge', '--squash', '-q', meta.worktreeBranch!);
        git(world.repo, 'commit', '-qm', 'Landed by hand');
      }
      say('Done.');
    };
    world.chat = async ({ text, call }) => {
      const { id } = world.jobOf('Fix it');
      if (text.includes('Finish it')) {
        answers.push((await call('finish_job', { job: id, outcome: 'done', summary: 'Fixed.' })).text);
        if (answers.length === 1) await call('message_job', { job: id, text: 'Tidy up and land it' });
      } else if (text.includes('finished a turn') && answers.length) answers.push((await call('finish_job', { job: id, outcome: 'done', summary: 'Fixed.' })).text);
    };
    const { chat, job } = await withJob(world, 'Fix it');
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix it').seenTurns)).toHaveLength(1), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(chat, { text: 'Finish it' });
    await vi.waitFor(() => expect(answers[0]).toContain('Its card says: “1 file was never committed: notes.md. Choose whether to keep or remove it.”'), soon);
    expect(world.jobOf('Fix it').keep).toBeUndefined();
    await vi.waitFor(() => expect(answers[1]).toContain('cleaned up'), soon);
    expect(await there(job.worktree!.path)).toBe(false);
    expect(world.jobOf('Fix it').ended?.outcome).toBe('landed');
  });

  it('B-15: keeps every branch the job left commits on, not only the one that is checked out', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => {
      await world.commit(meta.cwd, 'first.txt', 'first\n');
      git(meta.cwd, 'checkout', '-q', '-b', 'second-try', 'main');
      await world.commit(meta.cwd, 'second.txt', 'second\n');
      await fs.writeFile(path.join(meta.cwd, 'draft.txt'), 'draft\n');
      say('Tried twice.');
    };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    await world.service.jobAction(job.id, 'drop');
    expect(git(world.repo, 'branch', '--format=%(refname:short)')).toBe('main');
    const points = world.service.snapshot().restore;
    expect(new Set(points.map((point) => [point.branch, point.jobId, point.uncommitted]))).toEqual(new Set([['second-try', job.id, true], [job.worktree!.branch, job.id, false]]));
    for (const point of points) await world.service.restore(point.id);
    expect(git(world.repo, 'show', '--format=', '--name-only', job.worktree!.branch)).toBe('first.txt');
    expect(git(world.repo, 'show', 'second-try:second.txt')).toBe('second');
    expect(git(world.repo, 'show', 'second-try:draft.txt')).toBe('draft');
  });

  it('B-15: keeps what was added after a first try at cleaning up', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'first.txt', 'first\n'); say('Done.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const folder = job.worktree!.path;
    // The first try gets as far as its restore point.
    const inner = path.join(folder, 'node_modules', 'inner');
    git(world.repo, 'worktree', 'add', '-q', '--detach', inner);
    expect(await world.service.jobAction(job.id, 'drop')).toContain('not cleaned up: Another copy of the project lies inside');
    expect(world.service.snapshot().restore).toHaveLength(1);
    git(world.repo, 'worktree', 'remove', inner);
    const later = await world.commit(folder, 'later.txt', 'later\n');
    // Nobody agreed to lose that one yet.
    await world.service.jobAction(job.id, 'clean');
    expect(world.jobOf('Fix the flicker').cleanup).toMatchObject({ state: 'blocked', reason: expect.stringContaining('Something was added after you chose to remove this') });
    expect(await there(folder)).toBe(true);
    await world.service.jobAction(job.id, 'remove');
    expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done');
    const point = world.service.snapshot().restore.find((entry) => entry.sha === later);
    expect(point, 'the newest commit has a restore point').toBeDefined();
    const branch = await world.service.restore(point!.id);
    expect(git(world.repo, 'show', `${branch}:later.txt`)).toBe('later');
    expect(git(world.repo, 'show', `${branch}:first.txt`)).toBe('first');
  });

  it('B-15: counts the 30 days from the last try at cleaning up, not from the first', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'first.txt', 'first\n'); say('Done.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const inner = path.join(job.worktree!.path, 'node_modules', 'inner');
    git(world.repo, 'worktree', 'add', '-q', '--detach', inner);
    await world.service.jobAction(job.id, 'drop');
    expect(world.service.snapshot().restore).toHaveLength(1);
    git(world.repo, 'worktree', 'remove', inner);
    const day = 24 * 60 * 60_000;
    world.clock.now += 29 * day;
    expect(await world.service.jobAction(job.id, 'clean')).toContain('kept for 30 days');
    expect(world.service.snapshot().restore.map(({ expiresAt }) => expiresAt)).toEqual([world.clock.now + 30 * day]);
  });

  it('never takes the folder from another session that works in it', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const mine = await world.manager.create({ title: 'My own look', config: { harness: 'claude', projectRoot: world.repo, permissionMode: 'ask' }, checkoutBranch: job.worktree!.branch });
    expect(mine.cwd).toBe(job.worktree!.path);
    expect(await world.service.jobAction(job.id, 'drop')).toContain('“My own look” still uses its folder. Archive that session');
    expect(await there(job.worktree!.path)).toBe(true);
    expect(status(world, 'Fix the flicker')).toBe('needs-you');
    await world.manager.setArchived(mine.id, true);
    await world.service.jobAction(job.id, 'clean');
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('ends what the job’s own sessions left running, but only when its folder really goes', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const file = path.join(job.worktree!.path, 'draft.txt');
    await fs.writeFile(file, 'x');
    world.chat = async ({ text, call }) => { if (text.endsWith('Finish it')) await call('finish_job', { job: job.id, outcome: 'done', summary: 'Done.' }); };
    await world.manager.send(world.service.snapshot().bots[0]!.chatSessionId!, { text: 'Finish it' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('blocked'), soon);
    expect(world.endProcesses).not.toHaveBeenCalled();
    await fs.rm(file);
    await world.service.jobAction(job.id, 'clean');
    expect(world.endProcesses).toHaveBeenCalledExactlyOnceWith(job.sessionIds);
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('B-15: dropping keeps a way back, uncommitted files included', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => {
      await world.commit(meta.cwd, 'half.txt', 'half done\n');
      await fs.writeFile(path.join(meta.cwd, 'idea.md'), 'an idea\n');
      say('Not finished.');
    };
    const { job } = await withJob(world, 'Try something');
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Try something').seenTurns)).toHaveLength(1), soon);
    await world.service.jobAction(job.id, 'drop');
    expect(world.jobOf('Try something')).toMatchObject({ ended: { outcome: 'dropped' }, cleanup: { state: 'done' } });
    expect(await there(job.worktree!.path)).toBe(false);
    expect(git(world.repo, 'branch', '--format=%(refname:short)')).toBe('main');
    const [point] = world.service.snapshot().restore;
    expect(point).toMatchObject({ branch: job.worktree!.branch, uncommitted: true });
    expect(await world.service.restore(point!.id)).toBe(job.worktree!.branch);
    expect(git(world.repo, 'show', `${job.worktree!.branch}:idea.md`)).toBe('an idea');
    expect(git(world.repo, 'show', `${job.worktree!.branch}:half.txt`)).toBe('half done');
    expect(world.service.snapshot().restore).toEqual([]);
  });

  it('lets only the user drop a job that has work in it', async () => {
    const world = await makeWorld();
    const answers: string[] = [];
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'half.txt', 'half\n'); say('Half done.'); };
    world.chat = async ({ call }) => { answers.push((await call('finish_job', { job: world.jobOf('Fix the flicker').id, outcome: 'dropped', summary: 'Gave up' })).text); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(answers).toHaveLength(1), soon);
    expect(answers[0]).toContain('only the user can drop it');
    expect(await there(job.worktree!.path)).toBe(true);
  });

  it('B-15: a pull request closed on GitHub ends the job with a restore point', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); world.openPr(world.jobOf('Fix the flicker')); say('PR is up.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'), soon);
    const [pr] = [...world.prs.values()] as [PrFacts];
    world.prs.set(pr.url, { ...pr, head: git(world.repo, 'rev-parse', job.worktree!.branch), state: 'closed' });
    world.clock.now += 10 * 60_000;
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(world.jobOf('Fix the flicker').ended?.outcome).toBe('dropped');
    expect(world.service.snapshot().restore).toHaveLength(1);
  });

  it('B-18: cleans a worktree the job made itself when its transcript names it, and leaves others for review', async () => {
    const world = await makeWorld();
    const mine = path.join(world.repo, '.vocs-code', 'worktrees', 'flicker-builder');
    const stray = path.join(world.repo, '.vocs-code', 'worktrees', 'somebody-else');
    world.job = async ({ ran, say }) => {
      git(world.repo, 'worktree', 'add', '-q', '-b', 'builder/flicker', mine);
      git(world.repo, 'worktree', 'add', '-q', '-b', 'someone/else', stray);
      ran(`git worktree add -b builder/flicker ${mine}`);
      // It only looked around: that somebody made one meanwhile doesn't make it this job's.
      ran('git worktree list', git(world.repo, 'worktree', 'list'));
      say('Done with a builder. I left someone/else alone.');
    };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').extras).toEqual([{ path: mine, branch: 'builder/flicker' }]), soon);
    await world.service.jobAction(job.id, 'drop');
    expect([await there(mine), await there(stray)]).toEqual([false, true]);
    expect(git(world.repo, 'branch', '--format=%(refname:short)').split('\n')).toEqual(['main', 'someone/else']);
    const scan = await world.service.scanLeftovers(world.repo);
    expect(scan.items.map((item) => item.branch)).toEqual(['someone/else']);
  });
});

describe('after a restart', () => {
  it('B-17: finishes a cleanup that was cut off, whatever step it reached', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    await world.close();
    // As if the app died right after the folder was moved aside.
    const parent = path.join(path.dirname(job.worktree!.path), '.vocs-removing-abc');
    await fs.mkdir(parent);
    git(world.repo, 'worktree', 'move', job.worktree!.path, path.join(parent, path.basename(job.worktree!.path)));
    const file = path.join(world.dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { jobs: object[] };
    Object.assign(saved.jobs[0]!, { ended: { outcome: 'finished', summary: 'Done.', at: 1 }, cleanup: { state: 'pending', at: 1 } });
    await fs.writeFile(file, JSON.stringify(saved));

    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(git(again.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(await there(parent)).toBe(false);
    expect(git(again.repo, 'branch', '--format=%(refname:short)')).toBe('main');
  });

  it('B-17: carries on with a removal that was cut off halfway, and keeps the restore point it had made', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'work.txt', 'work\n'); await fs.writeFile(path.join(meta.cwd, 'draft.txt'), 'draft\n'); say('Halfway.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const folder = job.worktree!.path;
    const saved = await saveRestorePoint({ root: world.repo, head: git(folder, 'rev-parse', 'HEAD'), branch: job.worktree!.branch, label: job.title, jobId: job.id, checkout: folder, changed: ['draft.txt'] });
    await world.close();
    const parent = path.join(path.dirname(folder), '.vocs-removing-abc');
    await fs.mkdir(parent);
    git(world.repo, 'worktree', 'move', folder, path.join(parent, path.basename(folder)));
    await fs.writeFile(path.join(parent, '.vocs-checked'), '');
    for (const name of ['work.txt', 'draft.txt']) await fs.rm(path.join(parent, path.basename(folder), name));
    const file = path.join(world.dir, 'data', 'bots.json');
    const state = JSON.parse(await fs.readFile(file, 'utf8')) as { jobs: object[]; restore: object[] };
    Object.assign(state.jobs[0]!, { ended: { outcome: 'dropped', summary: 'Dropped.', at: 1 }, cleanup: { state: 'pending', at: 1 } });
    state.restore = [saved.point];
    await fs.writeFile(file, JSON.stringify(state));

    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(await there(parent)).toBe(false);
    const [point] = again.service.snapshot().restore;
    expect(point).toMatchObject({ jobId: job.id, uncommitted: true });
    await again.service.restore(point!.id);
    expect(git(again.repo, 'show', `${job.worktree!.branch}:draft.txt`)).toBe('draft');
  });

  it('B-17: finds a checkout that had been switched to another branch and moved aside', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { git(meta.cwd, 'checkout', '-q', '-b', 'second-try'); await world.commit(meta.cwd, 'second.txt', 'second\n'); say('Halfway.'); };
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const folder = job.worktree!.path;
    await world.close();
    const staged = path.join(path.dirname(folder), '.vocs-removing-abc', path.basename(folder));
    await fs.mkdir(path.dirname(staged));
    git(world.repo, 'worktree', 'move', folder, staged);
    const file = path.join(world.dir, 'data', 'bots.json');
    const state = JSON.parse(await fs.readFile(file, 'utf8')) as { jobs: object[] };
    Object.assign(state.jobs[0]!, { ended: { outcome: 'dropped', summary: 'Dropped.', at: 1 }, cleanup: { state: 'pending', at: 1 }, moved: [staged] });
    await fs.writeFile(file, JSON.stringify(state));
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(await there(staged)).toBe(false);
    expect(git(again.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(again.repo, 'branch', '--format=%(refname:short)')).toBe('main');
    expect(again.service.snapshot().restore.map((point) => point.branch)).toEqual(['second-try']);
  });

  it('tells the bot once about a turn that was cut off, and about one that finished unheard', async () => {
    const world = await makeWorld();
    world.job = ({ text, say }) => { say(text.includes('Hangs') ? 'Looking.' : 'Finished fine.'); return text.includes('Hangs') ? new Promise<void>(() => undefined) : undefined; };
    const bot = await world.service.create(world.profile());
    world.chat = async ({ text, call }) => {
      if (!text.includes('Start both')) return;
      await call('start_job', { project: 'repo', title: 'Hangs', brief: 'Hangs' });
      await call('start_job', { project: 'repo', title: 'Finishes', brief: 'Finishes' });
      // Still talking when the app goes away, so neither job has been heard from yet.
      await new Promise(() => undefined);
    };
    await world.manager.send(bot.chatSessionId!, { text: 'Start both' });
    await vi.waitFor(() => {
      expect(Object.keys(world.jobOf('Finishes').seenTurns)).toHaveLength(1);
      // The two start in either order.
      expect(world.jobTurns).toContain('Hangs');
    }, soon);
    expect(world.chatTurns).toHaveLength(1);
    void world.service.close();
    const hanging = world.jobOf('Hangs').sessionIds[0]!;
    await world.manager.flushPendingPersists();
    const again = await makeWorld({ dir: world.dir, files: world.prs, clock: world.clock });
    await vi.waitFor(() => {
      expect(again.chatTurns.join('\n')).toContain('Vocs Code closed while its session was working');
      expect(again.chatTurns.join('\n')).toContain('Finished fine.');
    }, soon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const told = again.chatTurns.join('\n');
    expect(told.match(/Vocs Code closed while its session was working/g)).toHaveLength(1);
    expect(told.match(/Finished fine\./g)).toHaveLength(1);
    expect(again.jobTurns).toEqual([]);
    expect(again.manager.get(hanging)?.status).toBe('idle');
  });

  it.each([false, true])('wakes the bot for a job that was at work when the app closed, with what you still wrote to it (its harness says nothing: %s)', async (silent) => {
    const world = await makeWorld();
    world.leavesOpen = silent;
    world.job = ({ say }) => { say('Half done.'); return new Promise<void>(() => undefined); };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Leave the header alone', mode: 'queue' });
    const again = await world.restart();
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('Vocs Code closed while its session was working'), soon);
    expect(again.chatTurns.join('\n')).toContain('Half done.');
    expect(again.chatTurns.join('\n')).toMatch(/closed before it got there:\nLeave the header alone/);
    expect(again.chatTurns.join('\n').match(/Leave the header alone/g), 'once is enough').toHaveLength(1);
    await vi.waitFor(() => { expect(again.manager.get(chat)?.status).toBe('idle'); expect(again.state().events).toEqual([]); }, soon);
    const third = await again.restart();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(third.chatTurns, 'and only once').toEqual([]);
  });

  const STOPS = [['the job', 'nothing'], ['its session', 'nothing'], ['its session', 'an error'], ['both its sessions', 'nothing'], ['its session, which asked you something,', 'nothing'], ['its session, which asked you something,', 'an error']] as const;
  /** A job that was stopped in the middle of a turn, and the app closed before its bot was told. */
  async function justStopped(what: typeof STOPS[number][0], says: typeof STOPS[number][1]): Promise<{ world: World; chat: string }> {
    const world = await makeWorld();
    world.leavesOpen = says === 'nothing';
    world.stopsFail = says === 'an error';
    const asks = what === 'its session, which asked you something,';
    world.job = async ({ say, ctx }) => {
      say('Half done.');
      if (asks) await ctx.requestApproval({ kind: 'command', title: 'Delete the folder?', options: [{ id: 'deny', label: 'No', kind: 'deny' }] });
      await new Promise(() => undefined);
    };
    const { chat, job } = await withJob(world);
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    if (asks) await eventually(() => expect(world.manager.get(job.sessionIds[0]!)?.status).toBe('awaiting'));
    if (what === 'both its sessions') {
      world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) await call('add_session', { job: job.id, brief: 'Review it' }); };
      await world.manager.send(chat, { text: 'Get it reviewed' });
      await eventually(() => expect(world.jobTurns.at(-1)).toBe('Review it'));
      // The first stop has been told by the time of the second.
      await world.manager.stop(world.jobOf('Fix the flicker').sessionIds[1]!);
      await eventually(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1));
      await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    }
    // Closed before the app has got round to telling the bot.
    vi.spyOn(Reflect.get(world.service, 'jobs') as { onTurn(): void }, 'onTurn').mockImplementation(() => undefined);
    if (what === 'the job') await world.service.jobAction(job.id, 'stop');
    else await world.manager.stop(job.sessionIds[0]!);
    return { world, chat };
  }
  /** What the bot is told of it. */
  const STOPPED = /^Its session was stopped\.[^]*Half done\./;
  const isFiled = (world: World) => eventually(() => expect(world.state().events.map(({ text, quiet }) => ({ text, quiet }))).toContainEqual({ text: expect.stringMatching(STOPPED), quiet: true }));

  it.each(STOPS)('does not have a job carried on after a restart when you had just stopped %s (its harness says %s about it)', async (what, says) => {
    const { world, chat } = await justStopped(what, says);
    const again = await world.restart();
    await isFiled(again);
    // News that wakes a bot does so a few milliseconds after it is on file.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(again.chatTurns, 'no reason to wake it').toEqual([]);
    expect(again.jobTurns).toEqual([]);
    await again.manager.send(chat, { text: 'What happened?' });
    await eventually(() => expect(again.chatTurns).toHaveLength(1));
    expect(again.chatTurns[0]).toMatch(/Its session was stopped\.[^]*Half done\.[^]*What happened\?$/);
    expect(again.chatTurns[0]).not.toContain('Vocs Code closed');
  });

  it.each(STOPS)('says that you had just stopped %s when you write before the app has caught up after a restart (its harness says %s about it)', async (what, says) => {
    const { world, chat } = await justStopped(what, says);
    let found = () => {};
    const wait = new Promise<void>((resolve) => { found = resolve; });
    const again = await world.restart({ looking: () => wait });
    again.chat = async ({ text, call }) => { if (text.endsWith('What happened?')) again.chatTurns.push((await call('list_jobs')).text); };
    await again.manager.send(chat, { text: 'What happened?' });
    await eventually(() => expect(again.chatTurns).toHaveLength(2));
    expect(again.state().events.some(({ text }) => STOPPED.test(text)), 'that takes longer').toBe(false);
    // Of two, the app may not have found out yet which one is still to be told.
    const line = what === 'both its sessions' ? /"Fix the flicker" in repo: (?:It|One of its sessions) was stopped\./ : /"Fix the flicker" in repo: It was stopped\./;
    for (const seen of again.chatTurns) expect(seen).toMatch(line);
    found();
    await isFiled(again);
    await eventually(() => expect(again.manager.get(chat)?.status).toBe('idle'));
    // What it said until then is no reason to wake the bot, and comes with the next message.
    await again.manager.send(chat, { text: 'And now?' });
    await eventually(() => expect(again.chatTurns).toHaveLength(3));
    expect(again.chatTurns[2]).toMatch(/Its session was stopped\.[^]*Half done\.[^]*And now\?$/);
    expect(again.chatTurns[2]).toContain('"Fix the flicker" in repo: It was stopped. Nothing is running');
    expect(again.jobTurns).toEqual([]);
  });

  it('says so until the last of its sessions is on file, and not again for one that just finishes', async () => {
    const world = await makeWorld();
    world.leavesOpen = true;
    let done = () => {};
    world.job = ({ text, say }) => { say(`${text}: half done.`); return new Promise<void>((resolve) => { done = resolve; }); };
    const { chat, job } = await withJob(world);
    world.chat = async ({ text, call }) => { if (text.endsWith('Get it reviewed')) await call('add_session', { job: job.id, brief: 'Review it' }); };
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    await world.manager.send(chat, { text: 'Get it reviewed' });
    await eventually(() => expect(world.jobTurns.at(-1)).toBe('Review it'));
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    vi.spyOn(Reflect.get(world.service, 'jobs') as { onTurn(): void }, 'onTurn').mockImplementation(() => undefined);
    await world.service.jobAction(job.id, 'stop');
    // GitHub answers for the first of the two, and then for a while no more.
    let looks = 0;
    let found = () => {};
    const never = new Promise<void>((resolve) => { found = resolve; });
    const again = await world.restart({ looking: async () => { if (looks++) await never; } });
    await eventually(() => expect(again.state().events).toHaveLength(1));
    await again.manager.send(chat, { text: 'What happened?' });
    await eventually(() => expect(again.chatTurns).toHaveLength(1));
    expect(again.chatTurns[0]).toMatch(/in repo: One of its sessions was stopped\.[^]*Its session was stopped\./);
    found();
    await eventually(() => expect(again.state().events.map(({ text }) => text)).toContainEqual(expect.stringMatching(/^Session 2 was stopped\./)));

    // One is stopped and told, and the other finishes by itself.
    await eventually(() => expect(again.manager.get(chat)?.status).toBe('idle'));
    const [first, second] = job.sessionIds.concat(again.jobOf('Fix the flicker').sessionIds[1]!);
    again.job = world.job;
    await again.manager.send(first!, { text: 'Go on' });
    await eventually(() => expect(again.jobTurns.at(-1)).toBe('Go on'));
    // The other one has nothing to stop, so nothing more is to come of that.
    await again.service.jobAction(job.id, 'stop');
    await eventually(() => expect(again.state().events.some(({ text }) => text.includes('Go on: half done.'))).toBe(true));
    expect(again.jobOf('Fix the flicker').halted).toBeUndefined();
    await again.manager.send(second!, { text: 'Go on too' });
    await eventually(() => expect(again.jobTurns.at(-1)).toBe('Go on too'));
    // This turn is over sooner than the start of it is saved, which no real one is.
    await eventually(() => expect(again.jobOf('Fix the flicker').stopped).toBeUndefined());
    const wait = new Promise<void>((resolve) => { found = resolve; });
    again.looking = () => wait;
    done();
    await eventually(() => expect(again.manager.get(second!)?.status).toBe('idle'));
    await again.manager.send(chat, { text: 'And now?' });
    await eventually(() => expect(again.chatTurns.at(-1)).toMatch(/And now\?$/));
    expect(again.chatTurns.at(-1)).toContain('in repo: Nothing is running');
    found();
  });

  it('says so for a job you stopped again, when only the first stop is on file by then', async () => {
    const { world, chat } = await justStopped('its session', 'nothing');
    const waits: (() => void)[] = [];
    const again = await world.restart({ looking: () => new Promise((resolve) => { waits.push(resolve); }) });
    await eventually(() => expect(waits).toHaveLength(1));
    const session = again.jobOf('Fix the flicker').sessionIds[0]!;
    again.job = ({ say }) => { say('Further on.'); return new Promise<void>(() => undefined); };
    await again.manager.send(session, { text: 'Go on' });
    await eventually(() => expect(again.jobTurns).toHaveLength(1));
    await again.manager.stop(session);
    // GitHub answers what was asked for the first stop, and nothing after that.
    waits[0]!();
    await isFiled(again);
    await again.manager.send(chat, { text: 'What happened?' });
    await eventually(() => expect(again.chatTurns).toHaveLength(1));
    expect(again.chatTurns[0]).toMatch(/in repo: It was stopped\.[^]*Half done\./);
    expect(again.jobOf('Fix the flicker').halted, 'the second is saved as well').toBe(true);
    again.looking = undefined;
    for (const go of waits) go();
    await eventually(() => expect(again.state().events.some(({ text }) => text.includes('Further on.'))).toBe(true));
    expect(again.jobOf('Fix the flicker').halted).toBeUndefined();
  });

  it('says that you just stopped a job when you write before that is on file, without a restart too', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => { say('Half done.'); return new Promise<void>(() => undefined); };
    const { chat, job } = await withJob(world);
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    let found = () => {};
    const wait = new Promise<void>((resolve) => { found = resolve; });
    world.looking = () => wait;
    await world.manager.stop(job.sessionIds[0]!);
    await world.manager.send(chat, { text: 'What happened?' });
    await eventually(() => expect(world.chatTurns.at(-1)).toMatch(/It was stopped\.[^]*What happened\?$/));
    found();
    await isFiled(world);
  });

  it.each([false, true])('has a job carried on after a restart when you had cut in with a message, which is no stop (its harness says nothing: %s)', async (silent) => {
    const world = await makeWorld();
    world.leavesOpen = silent;
    world.job = ({ text, say }) => { say(text === 'Leave the header alone' ? 'Leaving it.' : 'Half done.'); return new Promise<void>(() => undefined); };
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Leave the header alone', mode: 'steer' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Leave the header alone'), soon);
    const again = await world.restart();
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toMatch(/Vocs Code closed while its session was working[^]*themselves:\nLeave the header alone[^]*Leaving it\./), soon);
  });

  it('tells the bot what you wrote to a job that had not said a word yet when the app closed', async () => {
    const world = await makeWorld();
    world.job = () => new Promise<void>(() => undefined);
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    await world.manager.send(job.sessionIds[0]!, { text: 'Leave the header alone', mode: 'steer' });
    await vi.waitFor(() => expect(world.jobTurns.at(-1)).toBe('Leave the header alone'), soon);
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobTurns).toEqual(['Brief for Fix the flicker']), soon);
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toMatch(/themselves:\nLeave the header alone[^]*Done\./), soon);
  });

  it('starts a job again that had not said a word when the app closed, since it may not have got its brief', async () => {
    const world = await makeWorld();
    world.job = () => new Promise<void>(() => undefined);
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobTurns).toEqual(['Brief for Fix the flicker']), soon);
    await vi.waitFor(() => expect(again.chatTurns.join('\n')).toContain('Done.'), soon);
    expect(again.chatTurns.join('\n')).not.toContain('Vocs Code closed');
  });

  it('tells the bot once about a follow-up that was cut off, with what it had said by then', async () => {
    const world = await makeWorld();
    const { chat, job } = await withJob(world);
    await vi.waitFor(() => { expect(world.chatTurns.join('\n')).toContain('Done.'); expect(world.manager.get(chat)?.status).toBe('idle'); expect(world.state().events).toEqual([]); }, soon);
    await world.close();
    const id = job.sessionIds[0]!;
    const items = await world.items(id);
    const at = items.findLastIndex((item) => item.kind === 'turn');
    const end = items[at]!;
    // It had waited for that turn, so it stands before the end of it.
    await world.store.rewriteTranscript(id, [
      ...items.slice(0, at), { id: 'u_next', kind: 'user', ts: end.ts, text: 'And rename it' }, end, { id: 'a_next', kind: 'assistant', ts: end.ts + 1, text: 'Halfway there' }, ...items.slice(at + 1)
    ]);
    const again = await world.restart();
    await vi.waitFor(() => { expect(again.chatTurns).toHaveLength(1); expect(again.manager.get(chat)?.status).toBe('idle'); expect(again.state().events).toEqual([]); }, soon);
    expect(again.chatTurns[0]).toContain('Vocs Code closed while its session was working');
    expect(again.chatTurns[0]).toContain('Halfway there');
    expect(again.chatTurns[0]).not.toContain('Done.');
    const third = await again.restart();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(third.chatTurns).toEqual([]);
    third.job = ({ say }) => say('Renamed it.');
    await third.manager.send(id, { text: 'Carry on' });
    await vi.waitFor(() => expect(third.chatTurns.at(-1)).toContain('Renamed it.'), soon);
    expect(third.chatTurns.at(-1), 'and nothing it was told before').not.toMatch(/Done\.|Halfway there|And rename it/);
  });

  it('is only closed once what you just typed is saved', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    world.chat = () => new Promise(() => undefined);
    await world.manager.send(bot.chatSessionId!, { text: 'First' });
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(1), soon);
    await world.manager.send(bot.chatSessionId!, { text: 'Second', mode: 'queue' });
    await world.service.close();
    const saved = JSON.parse(await fs.readFile(path.join(world.dir, 'data', 'bots.json'), 'utf8')) as { unread: object[] };
    expect(saved.unread).toEqual([{ botId: bot.id, item: expect.any(String), text: 'Second' }]);
  });

  it('adopts a session that was opened just before a crash, instead of opening a second', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    await world.close();
    const file = path.join(world.dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { jobs: Record<string, unknown>[] };
    saved.jobs[0]!.sessionIds = [];
    delete saved.jobs[0]!.worktree;
    await fs.writeFile(file, JSON.stringify(saved));
    const again = await world.restart();
    expect(again.jobOf('Fix the flicker')).toMatchObject({ sessionIds: job.sessionIds, worktree: { path: job.worktree!.path } });
    expect(git(again.repo, 'worktree', 'list').split('\n')).toHaveLength(2);
  });
});
