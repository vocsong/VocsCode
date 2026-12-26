/** Bots end to end below the window: jobs, updates, merging and cleanup (spec 2026-12-26, B-01 to B-18). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobStatus } from '../src/shared/bots';
import type { TranscriptItem } from '../src/shared/types';
import { closeWorlds, git, makeWorld, there, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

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
      await expect(world.manager.moveTo(id, world.repo)).rejects.toThrow(/bot/i);
      await expect(world.manager.patch(id, { bot: undefined })).rejects.toThrow('host-owned');
    }
    expect(await world.manager.deleteMany([chat, job.sessionIds[0]!])).toBe(0);
    expect(world.manager.canHousekeep(job.sessionIds[0]!)).toBe(false);
    await expect(world.manager.fork(chat)).rejects.toThrow('settings');
    expect((await world.manager.fork(job.sessionIds[0]!))?.bot).toBeUndefined();
  });
});

describe('starting work', () => {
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

  it('gives the brief again when the session was there but its harness would not start', async () => {
    const world = await makeWorld();
    world.jobRefuses = 'Please sign in';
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
    world.chat = async ({ call }) => { answers.push((await call('nothing_to_report')).ok); };
    const { chat } = await withJob(world);
    await vi.waitFor(() => expect(answers).toEqual([true]), soon);
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), soon);
    const quiet = world.notify.mock.calls.filter(([id]) => id === chat).length;
    const unseen = world.manager.get(chat)?.unseenAt;
    await world.manager.send(chat, { text: 'Anything new?' });
    await vi.waitFor(() => expect(answers).toEqual([true, false]), soon);
    await vi.waitFor(() => expect(world.notify.mock.calls.filter(([id]) => id === chat).length).toBe(quiet + 1), soon);
    expect(unseen === undefined || unseen <= Date.now()).toBe(true);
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
  async function withPr(world: World, profile = {}, ask?: string) {
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); say('Opened a pull request.'); };
    const made = await withJob(world, 'Fix the flicker', profile, ask);
    await vi.waitFor(() => expect(git(world.repo, 'rev-list', '--count', `main..${made.job.worktree!.branch}`)).toBe('1'), soon);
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
    await world.github.merge({ url: pr.url } as never);
    world.manager.resolveMergeCard(chat, card as never, 'merged', 'SQUASH');
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(world.jobOf('Fix the flicker')).toMatchObject({ ended: { outcome: 'landed' }, mergedBy: 'you' });
    expect(await there(job.worktree!.path)).toBe(false);
    expect(git(world.repo, 'branch', '--format=%(refname:short)')).toBe('main');
    expect(world.sessionOf(job).archived).toBe(true);
    expect(world.service.snapshot().restore).toEqual([]);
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
    expect(world.github.merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: pr.url, head: pr.head, base: 'main' }));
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
    answer = '';
    await world.manager.send(chat, { text: 'Ready?' });
    await vi.waitFor(() => expect(answer).toContain('may not have started'), soon);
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
    world.chat = async ({ text, call }) => { if (text.includes('Yes')) answer = (await call('request_merge', { job: job.id, summary: 'Fixes it', user_instruction: 'merge it' })).text; };
    await world.manager.send(chat, { text: 'Yes, merge it' });
    await vi.waitFor(() => expect(answer).toBe('Merged.'), soon);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect((await card())?.mergeRequest?.outcome).toBe('merged');
    expect((await world.items(chat)).filter((item) => item.kind === 'info' && item.mergeRequest)).toHaveLength(1);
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

  it('B-13: merges on your word only when you really wrote it', async () => {
    const world = await makeWorld();
    const { chat, job } = await withPr(world, {}, 'Fix the flicker, and merge it when the checks pass. Don’t merge anything else.');
    world.openPr(job);
    const answers: string[] = [];
    const quotes = ['merge everything you like', 'merge anything else', 'fix the flicker', 'merge it when the checks pass'];
    world.chat = async ({ text, call }) => {
      if (!text.includes('Go on')) return;
      for (const quote of quotes) answers.push((await call('request_merge', { job: job.id, summary: 'Fixes it', user_instruction: quote })).text);
    };
    await world.manager.send(chat, { text: 'Go on' });
    await vi.waitFor(() => expect(answers).toHaveLength(4), soon);
    expect(answers.slice(0, 3).every((answer) => answer.includes('aren’t words the user typed'))).toBe(true);
    expect(answers[3]).toBe('Merged.');
    expect(world.github.merge).toHaveBeenCalledTimes(1);
  });

  it('B-10: gives up on checks that fail three times in a row', async () => {
    const world = await makeWorld();
    const { job } = await withPr(world);
    let pr = world.openPr(job, { checks: 'failed' });
    for (const n of [1, 2, 3]) {
      world.clock.now += 10 * 60_000;
      await vi.waitFor(() => expect(world.jobOf('Fix the flicker').checkFailures).toBe(n), soon);
      if (n < 3) world.prs.set(pr.url, pr = { ...pr, head: await world.commit(job.worktree!.path, `try${n}.txt`, `${n}\n`) });
    }
    await vi.waitFor(() => expect(status(world, 'Fix the flicker')).toBe('needs-you'), soon);
    expect(world.jobOf('Fix the flicker').attention?.text).toContain('3 times in a row');
  });

  it('tells the bot about a review comment once, and not about comments the job wrote', async () => {
    const world = await makeWorld();
    const { job } = await withPr(world);
    const pr = world.openPr(job);
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'), soon).catch(() => undefined);
    world.job = ({ ran, say }) => { ran('gh pr comment 1 --body "Rebased onto main."'); say('Commented.'); };
    await world.service.jobAction(job.id, 'stop');
    await world.manager.send(job.sessionIds[0]!, { text: 'Leave a comment' });
    await vi.waitFor(() => expect(world.jobTurns).toContain('Leave a comment'), soon);
    world.prs.set(pr.url, { ...pr, comments: [{ author: 'me', body: 'Rebased onto main.' }, { author: 'you', body: 'Please rename the helper.' }] });
    world.clock.now += 10 * 60_000;
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('Please rename the helper.'), soon);
    expect(world.chatTurns.join('\n')).not.toContain('Rebased onto main.');
    expect(world.chatTurns.filter((text) => text.includes('Please rename the helper.'))).toHaveLength(1);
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
    await vi.waitFor(() => expect(answers[0]).toContain('nothing was removed: 1 uncommitted file'), soon);
    expect(answers[0]).toContain('notes.md');
    await vi.waitFor(() => expect(answers[1]).toContain('cleaned up'), soon);
    expect(await there(job.worktree!.path)).toBe(false);
    expect(world.jobOf('Fix it').ended?.outcome).toBe('landed');
  });

  it('ends what the job’s own sessions left running, but only when its folder really goes', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    await vi.waitFor(() => expect(Object.keys(world.jobOf('Fix the flicker').seenTurns)).toHaveLength(1), soon);
    const file = path.join(job.worktree!.path, 'draft.txt');
    await fs.writeFile(file, 'x');
    world.chat = async ({ call }) => { await call('finish_job', { job: job.id, outcome: 'done', summary: 'Done.' }); };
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
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); say('PR is up.'); };
    const { job } = await withJob(world);
    const pr = world.openPr(job);
    await world.manager.send(job.sessionIds[0]!, { text: 'Look again' });
    await vi.waitFor(() => expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'), soon);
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
      say('Done with a builder.');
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

  it('tells the bot once about a turn that was cut off, and about one that finished unheard', async () => {
    const world = await makeWorld();
    world.job = ({ text, say }) => text.includes('Hangs') ? new Promise(() => undefined) : say('Finished fine.');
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
    world.service.close();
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
