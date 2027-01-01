/** What an ended job still holds: whether the user has to do anything about it, what the card and the bot say, and how it goes. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explain } from '../src/main/bots/cleanup';
import { Stuck } from '../src/main/bots/steps';
import { Held } from '../src/main/bots/worktrees';
import { attentionText, BOT_HELD, isOverJob, jobDetail, jobPhase, jobStatus, type BotHeld, type BotJob } from '../src/shared/bots';
import { closeWorlds, eventually, git, makeWorld, there, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const TITLE = 'Combine ready work';
/** What the card says. */
const card = (world: World, title = TITLE) => {
  const job = world.jobOf(title);
  const sessions = job.sessionIds.map((id) => world.manager.get(id)!);
  const status = jobStatus(job, sessions);
  return { status, over: isOverJob(job), text: jobDetail(job, status, sessions), word: jobPhase(job, status, sessions) };
};

interface Ended { world: World; job: BotJob; chat: string; answers: string[]; finish(args?: object): Promise<string> }

/** A job that did `work`, which its bot then ends with these words. */
async function ended(work: (cwd: string, world: World) => Promise<void>, args: object | null = {}, over: Parameters<typeof makeWorld>[0] = {}): Promise<Ended> {
  const world = await makeWorld(over);
  const answers: string[] = [];
  let next: object | undefined;
  world.job = async ({ meta, say }) => { await work(meta.cwd, world); say('Built.'); };
  world.chat = async ({ text, call }) => {
    if (!text.endsWith('End it')) return;
    answers.push((await call('finish_job', { job: world.jobOf(TITLE).id, outcome: 'done', summary: 'It runs.', ...next })).text);
  };
  const { chat, job } = await withJob(world, TITLE);
  await eventually(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1));
  const finish = async (more: object = {}) => {
    next = more;
    const before = answers.length;
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    await world.manager.send(chat, { text: 'End it' });
    await eventually(() => expect(answers.length).toBeGreaterThan(before));
    return answers.at(-1)!;
  };
  if (args) await finish(args);
  return { world, job, chat, answers, finish };
}
const commits = (n: number) => async (cwd: string, world: World) => { for (let i = 1; i <= n; i++) await world.commit(cwd, `part${i}.txt`, `${i}\n`); };
const draft = (cwd: string) => fs.writeFile(path.join(cwd, 'notes.md'), 'draft\n');

describe('work that was never merged', () => {
  it('is kept without asking for anything, and the bot hears what the card says', async () => {
    const { world, job, answers, chat } = await ended(commits(11));
    expect(card(world)).toEqual({ status: 'kept', over: true, text: 'Finished · Not merged: 11 commits are kept in its folder and branch.', word: undefined });
    expect(answers[0]).toContain('Not merged: 11 commits are kept in its folder and branch. Its card says “Work kept”, and nothing is asked of the user.');
    expect(answers[0]).toContain('If they expect this to be merged');
    expect(await there(job.worktree!.path)).toBe(true);
    expect(git(world.repo, 'rev-list', '--count', `main..${job.worktree!.branch}`)).toBe('11');
    // It is no open job any more, in what the bot is told with every message either, but the bot still finds it.
    let list = '';
    world.chat = async ({ text, call }) => { if (text.endsWith('Which jobs?')) list = (await call('list_jobs')).text; };
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    await world.manager.send(chat, { text: 'Which jobs?' });
    await eventually(() => expect(list).toContain('nothing needed from the user: Finished · Not merged: 11 commits'));
    expect(world.chatTurns.findLast((text) => text.endsWith('Which jobs?'))).not.toContain('Open jobs');
    // Nothing of that changes with a restart.
    const again = await world.restart();
    expect(card(again).status).toBe('kept');
    expect(await there(job.worktree!.path)).toBe(true);
  });

  it('goes with everything once the user says so, and can be brought back', async () => {
    const { world, job } = await ended(async (cwd, w) => { await commits(2)(cwd, w); await draft(cwd); }, { keep: true });
    expect(card(world)).toMatchObject({ status: 'kept', text: 'Finished · Not merged: 2 commits and 1 uncommitted file are kept in its folder and branch.' });
    expect(await world.service.jobWork(job.id)).toEqual({ folders: [job.worktree!.path], branches: [job.worktree!.branch], commits: 2, files: ['notes.md'], agreed: expect.any(Array) });
    expect(await there(job.worktree!.path), 'looking removes nothing').toBe(true);

    expect(await world.service.jobAction(job.id, 'remove')).toBe('Removed. What it had is kept for 30 days.');
    expect(card(world)).toMatchObject({ status: 'done', text: 'Finished · cleaned up' });
    expect(await there(job.worktree!.path)).toBe(false);
    expect(git(world.repo, 'branch', '--format=%(refname:short)')).toBe('main');
    const [point] = world.service.snapshot().restore;
    expect(point).toMatchObject({ jobId: job.id, uncommitted: true, expiresAt: world.clock.now + 30 * 24 * 60 * 60_000 });
    const branch = await world.service.restore(point!.id);
    expect([git(world.repo, 'show', `${branch}:part2.txt`), git(world.repo, 'show', `${branch}:notes.md`)]).toEqual(['2', 'draft']);
  });

  it('is asked about when the user had let it merge, or when it came after the merge', async () => {
    const { world, job, finish } = await ended(commits(1), null);
    await world.service.jobAction(job.id, 'merge');
    expect(await finish()).toContain('needs the user');
    expect(card(world)).toMatchObject({ status: 'needs-you', over: false, text: 'This was to be merged, but 1 commit is not in main. Ask the bot to merge it, or choose to keep or remove it.' });
    await world.service.jobAction(job.id, 'keep');
    expect(card(world).status).toBe('kept');

    const other = await makeWorld();
    other.job = async ({ meta, say }) => { await other.commit(meta.cwd, 'fix.txt', 'fixed\n'); other.openPr(other.jobOf(TITLE)); await other.commit(meta.cwd, 'late.txt', 'late\n'); say('PR is up.'); };
    await withJob(other, TITLE);
    await eventually(() => expect(other.jobOf(TITLE).pr?.state).toBe('open'));
    const [pr] = [...other.prs.values()];
    git(other.repo, 'merge', '--squash', '-q', pr!.head!);
    git(other.repo, 'commit', '-qm', 'Squashed');
    other.prs.set(pr!.url, { ...pr!, state: 'merged' });
    other.clock.now += 10 * 60_000;
    await eventually(() => expect(other.jobOf(TITLE).cleanup?.state).toBe('blocked'));
    expect(card(other)).toMatchObject({ status: 'needs-you', text: '1 commit came after the merge and is not in main. Choose whether to keep or remove it.' });
  });
});

describe('files nobody committed', () => {
  it('are asked about by name, until the bot says that they are meant to stay', async () => {
    const { world, answers, finish, job } = await ended(draft);
    const said = '1 file was never committed: notes.md. Choose whether to keep or remove it.';
    expect(card(world)).toMatchObject({ status: 'needs-you', over: false, text: said });
    expect(answers[0]).toContain(`Its card says: “${said}”`);
    expect(answers[0]).toContain('call finish_job again with keep');
    expect(await finish({ keep: true })).toContain('Not merged: 1 uncommitted file is kept in its folder.');
    expect(card(world)).toMatchObject({ status: 'kept', over: true });
    expect(await fs.readFile(path.join(job.worktree!.path, 'notes.md'), 'utf8')).toBe('draft\n');
  });

  it('are cleaned up as ever once there is nothing left to keep', async () => {
    const { world, job } = await ended(async () => undefined, { keep: true });
    expect(card(world).status).toBe('done');
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('cannot be kept by a bot that drops the job', async () => {
    const { finish, world } = await ended(draft, null);
    expect(await finish({ outcome: 'dropped', keep: true })).toContain('keep goes with done');
    expect(world.jobOf(TITLE).ended).toBeUndefined();
  });
});

describe('a program that holds the folder', () => {
  const held = () => Promise.reject(new Held('open', 'A program still has a file open in this worktree.'));
  const names = 'A program still has its folder open. Still running: code, the terminal tab “PowerShell” in its session. Close what uses it';
  const holds = (world: World, job: BotJob) => {
    world.outlived.set(job.sessionIds[0]!, ['code']);
    world.openTabs.set(job.sessionIds[0]!, ['PowerShell']);
    world.endProcesses.mockImplementation(held);
  };

  it('is named while the app still tries, and the folder goes by itself once it is closed', async () => {
    const { world, job, finish } = await ended(async () => undefined, null, { waits: { tidyMs: [1500] } });
    holds(world, job);
    expect(await finish()).toContain(`${names}. The app tries again by itself.`);
    expect(card(world)).toMatchObject({ status: 'cleaning', text: `Cleaning up · ${names}. The app tries again by itself.` });
    world.endProcesses.mockImplementation(() => Promise.resolve());
    await eventually(() => expect(card(world)).toMatchObject({ status: 'done', text: 'Finished · cleaned up' }));
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('is no longer named once the next try runs into something else', async () => {
    const { world, job, finish } = await ended(async () => undefined, null, { waits: { tidyMs: [300, 60_000] } });
    holds(world, job);
    await finish();
    expect(card(world).text).toContain('Still running: code');
    world.endProcesses.mockImplementation(() => Promise.reject(new Error('The disk is busy')));
    await eventually(() => expect(card(world)).toMatchObject({ status: 'cleaning', text: 'Cleaning up' }));
  });

  it('is named when kept work is to be removed, with everything still there, and the removal goes on by the same rule after a restart', async () => {
    const { world, job } = await ended(async (cwd, w) => { await commits(1)(cwd, w); await draft(cwd); }, { keep: true });
    holds(world, job);
    await world.service.jobAction(job.id, 'remove');
    await eventually(() => expect(card(world)).toMatchObject({ status: 'needs-you', text: `${names}, then choose “Clean up again”.` }));
    expect(await fs.readFile(path.join(job.worktree!.path, 'notes.md'), 'utf8')).toBe('draft\n');
    // By then nothing holds it any more.
    const again = await world.restart();
    await eventually(() => expect(again.jobOf(TITLE).cleanup?.state).toBe('done'));
    expect(again.endStarted).toHaveBeenCalledWith(job.sessionIds, expect.any(Function), expect.any(Function));
    expect(again.service.snapshot().restore).toHaveLength(1);
  });
});

describe('what the app settles by itself', () => {
  it('tries again a few times before it says anything, then asks once', async () => {
    const { world, finish, job } = await ended(async () => undefined, null);
    const busy = () => Promise.reject(new Error('The disk is busy'));
    world.endProcesses.mockImplementationOnce(busy).mockImplementationOnce(busy);
    expect(await finish()).toContain('the app tries again by itself');
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'));
    expect(world.endProcesses).toHaveBeenCalledTimes(3);
    expect(world.chatTurns.join('\n')).not.toContain('needs the user');
    expect(await there(job.worktree!.path)).toBe(false);

    const second = await ended(async () => undefined, null);
    second.world.endProcesses.mockImplementation(busy);
    await second.finish();
    await eventually(() => expect(second.world.jobOf(TITLE).cleanup?.state).toBe('blocked'));
    expect(second.world.endProcesses).toHaveBeenCalledTimes(4);
    expect(card(second.world)).toMatchObject({ status: 'needs-you', text: 'It could not be cleaned up: The disk is busy. Choose “Clean up again”, or ask the bot.' });
    await eventually(() => expect(second.world.chatTurns.filter((text) => text.includes('needs the user'))).toHaveLength(1));
    // Whatever was in the way is mostly gone after a restart, and then nobody has to click.
    const again = await second.world.restart();
    await eventually(() => expect(again.jobOf(TITLE).cleanup?.state).toBe('done'));
  });

  it('waits for a session that uses the folder, and cleans up once that is archived', async () => {
    const { world, job, finish } = await ended(async () => undefined, null);
    const guest = await world.manager.create({ title: 'My own look', config: { harness: 'claude', projectRoot: world.repo, permissionMode: 'ask' }, checkoutBranch: job.worktree!.branch });
    await finish();
    expect(card(world)).toEqual({ status: 'kept', over: true, text: 'Finished · The session “My own look” still uses its folder. It is cleaned up once that session is archived.', word: 'Still in use' });
    await world.manager.setArchived(guest.id, true);
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'));
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('never takes what was added since the user asked for the removal without another word from them', async () => {
    const { world, job } = await ended(commits(1));
    const guest = await world.manager.create({ title: 'My own look', config: { harness: 'claude', projectRoot: world.repo, permissionMode: 'ask' }, checkoutBranch: job.worktree!.branch });
    expect(await world.service.jobAction(job.id, 'remove')).toBe('The session “My own look” still uses its folder. Archive that session, then choose “Clean up again”.');
    expect(card(world).status).toBe('needs-you');
    await world.manager.setArchived(guest.id, true);
    world.clock.now += 10 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await there(job.worktree!.path)).toBe(true);
    await world.service.jobAction(job.id, 'clean');
    expect(card(world).status).toBe('done');
  });

  it('asks again when something was added after the user chose to remove the work, also across a restart', async () => {
    const { world, job } = await ended(commits(1));
    world.endProcesses.mockImplementation(() => Promise.reject(new Error('The disk is busy')));
    await world.service.jobAction(job.id, 'remove');
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('blocked'));
    expect(card(world).text).toContain('The disk is busy');
    await draft(job.worktree!.path);
    const again = await world.restart();
    await eventually(() => expect(card(again)).toMatchObject({ status: 'needs-you', text: 'Something was added after you chose to remove this. Choose again whether to keep or remove it.' }));
    expect(await fs.readFile(path.join(job.worktree!.path, 'notes.md'), 'utf8')).toBe('draft\n');
    await again.service.jobAction(job.id, 'keep');
    expect(card(again)).toMatchObject({ status: 'kept', text: 'Finished · Not merged: 1 commit and 1 uncommitted file are kept in its folder and branch.' });
    expect(await again.service.jobAction(job.id, 'remove')).toBe('Removed. What it had is kept for 30 days.');
  });

  it('finishes a removal by itself after a restart when nothing was added', async () => {
    const { world, job } = await ended(async (cwd, w) => { await commits(1)(cwd, w); await draft(cwd); });
    world.endProcesses.mockImplementation(() => Promise.reject(new Error('The disk is busy')));
    await world.service.jobAction(job.id, 'remove');
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('blocked'));
    const again = await world.restart();
    await eventually(() => expect(again.jobOf(TITLE).cleanup?.state).toBe('done'));
    expect(again.service.snapshot().restore).toHaveLength(1);
  });

  it('never cuts short a session of the job that the user carried on in', async () => {
    const { world, job, finish } = await ended(async () => undefined, null);
    const guest = await world.manager.create({ title: 'My own look', config: { harness: 'claude', projectRoot: world.repo, permissionMode: 'ask' }, checkoutBranch: job.worktree!.branch });
    await finish();
    let done: () => void = () => undefined;
    world.job = ({ say }) => new Promise<void>((resolve) => { done = () => { say('Looked.'); resolve(); }; });
    await world.manager.send(job.sessionIds[0]!, { text: 'Look once more' });
    await eventually(() => expect(world.jobTurns.at(-1)).toBe('Look once more'));
    await world.manager.setArchived(guest.id, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.manager.get(job.sessionIds[0]!)).toMatchObject({ status: 'running' });
    expect(await there(job.worktree!.path)).toBe(true);
    done();
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'));
  });

  it('never takes a folder of the user’s that has the job’s branch open', async () => {
    const { world, job } = await ended(commits(1), null);
    const mine = path.join(world.dir, 'mine');
    git(job.worktree!.path, 'switch', '-q', '--detach');
    git(world.repo, 'worktree', 'add', '-q', mine, job.worktree!.branch);
    await draft(mine);
    for (const action of ['drop', 'clean', 'clean'] as const) {
      await world.service.jobAction(job.id, action);
      await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('blocked'));
    }
    expect(card(world).text).toContain('Its branch is open in another folder. Switch that folder to another branch');
    expect(await fs.readFile(path.join(mine, 'notes.md'), 'utf8')).toBe('draft\n');
  });

  it('tells the bot how a second try went when it was promised that', async () => {
    const { world, job, finish } = await ended(draft, {}, { waits: { answerMs: 400 } });
    await eventually(() => expect(card(world).status).toBe('needs-you'));
    await fs.rm(path.join(job.worktree!.path, 'notes.md'));
    let release: () => void = () => undefined;
    world.endProcesses.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    expect(await finish()).toContain('is reported once it is over');
    const told = () => world.chatTurns.filter((text) => text.includes('are cleaned up')).length;
    expect(told()).toBe(0);
    await eventually(() => expect(world.endProcesses).toHaveBeenCalled());
    release();
    await eventually(() => expect(told()).toBe(1));
  });

  it('never calls a job cleaned up while its project cannot be read', async () => {
    const { world, job } = await ended(draft);
    const [git1, away] = [path.join(world.repo, '.git'), path.join(world.repo, 'git-away')];
    await fs.rename(git1, away);
    await world.service.jobAction(job.id, 'clean');
    await eventually(() => expect(card(world)).toMatchObject({ status: 'needs-you', text: expect.stringContaining('The app can’t read its project or folder.') }));
    await expect(world.service.jobWork(job.id)).rejects.toThrow('delete the job’s folder yourself');
    // It may never come back, so the user can put an end to the question.
    await world.service.jobAction(job.id, 'keep');
    expect(card(world)).toMatchObject({ status: 'kept', text: 'Finished · Its folder is left as it is. The app can’t read its project right now.' });
    await fs.rename(away, git1);
    expect(await world.service.jobWork(job.id)).toMatchObject({ files: ['notes.md'] });
    await world.service.jobAction(job.id, 'remove');
    expect(card(world).status).toBe('done');
    expect(world.jobOf(TITLE).agreed).toBeUndefined();
  });
});

describe('work that is easy to overlook', () => {
  const ignoredBuild = async (cwd: string, world: World) => {
    await fs.appendFile(path.join(world.repo, '.git', 'info', 'exclude'), 'dist/\n');
    await fs.mkdir(path.join(cwd, 'dist'));
    await fs.writeFile(path.join(cwd, 'dist', 'game.exe'), 'play me');
  };

  it('a build that Git ignores stays when the bot says so', async () => {
    const { world, job } = await ended(ignoredBuild, { keep: true });
    expect(card(world)).toMatchObject({ status: 'kept', over: true, text: 'Finished · Its folder is kept, with files that Git leaves out, such as a build.' });
    expect(await there(path.join(job.worktree!.path, 'dist', 'game.exe'))).toBe(true);
    await world.service.jobAction(job.id, 'remove');
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('a bot never drops any of it in a turn that the user did not start', async () => {
    const other = async (cwd: string, world: World) => { git(cwd, 'switch', '-q', '-c', 'side'); await world.commit(cwd, 'side.txt', 'side\n'); };
    for (const [work, keep] of [[ignoredBuild, true], [other, false], [draft, true]] as const) {
      const { world, job, chat } = await ended(work, { keep });
      const said: string[] = [];
      world.chat = async ({ text, call }) => {
        if (text.endsWith('Start another')) await call('start_job', { project: 'repo', title: 'Another', brief: 'Do it.' });
        else said.push((await call('finish_job', { job: job.id, outcome: 'dropped', summary: 'Gone.' })).text);
      };
      // The news of another job starts a turn, as any news does.
      world.job = ({ say }) => { say('Done.'); };
      await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
      await world.manager.send(chat, { text: 'Start another' });
      await eventually(() => expect(said.length).toBeGreaterThan(0));
      expect(said[0]).toContain('only the user can remove that');
      expect(await there(job.worktree!.path)).toBe(true);
    }
  });

  it('is asked about again when a build came after the user’s choice, but not when something went away', async () => {
    const both = async (cwd: string) => { await draft(cwd); await fs.writeFile(path.join(cwd, 'big.bin'), 'big'); };
    for (const add of [true, false]) {
      const { world, job } = await ended(both);
      world.endProcesses.mockImplementation(() => Promise.reject(new Error('The disk is busy')));
      await world.service.jobAction(job.id, 'remove');
      await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('blocked'));
      world.endProcesses.mockImplementation(() => Promise.resolve());
      if (add) await ignoredBuild(job.worktree!.path, world);
      else await fs.rm(path.join(job.worktree!.path, 'big.bin'));
      await world.service.jobAction(job.id, 'clean');
      expect(card(world)).toMatchObject(add ? { status: 'needs-you', text: expect.stringContaining('Something was added') } : { status: 'done' });
    }
  });

  it('goes only as far as the user was shown', async () => {
    const { world, job } = await ended(commits(1));
    const { agreed } = await world.service.jobWork(job.id);
    await draft(job.worktree!.path);
    expect(await world.service.jobAction(job.id, 'remove', agreed)).toContain('Something was added after you chose to remove this');
    expect(await there(path.join(job.worktree!.path, 'notes.md'))).toBe(true);
  });

  it('a kept build survives a job that is carried on and ended by its bot, however it ends it', async () => {
    for (const outcome of ['dropped', 'done']) {
      const { world, job, chat } = await ended(ignoredBuild, { keep: true });
      const said: string[] = [];
      let sent = false;
      world.job = ({ say }) => { say('Nothing more to do.'); };
      world.chat = async ({ text, call }) => {
        if (text.endsWith('Start another')) await call('start_job', { project: 'repo', title: 'Another', brief: 'Do it.' });
        else if (!sent) { sent = true; await call('message_job', { job: job.id, text: 'Look once more' }); }
        else if (text.includes(`${job.id} ·`) || text.includes(TITLE)) said.push((await call('finish_job', { job: job.id, outcome, summary: 'Over.' })).text);
      };
      await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
      await world.manager.send(chat, { text: 'Start another' });
      await eventually(() => expect(said.length).toBeGreaterThan(0));
      expect(await there(path.join(job.worktree!.path, 'dist', 'game.exe')), outcome).toBe(true);
    }
  });

  it('goes in one try when a worktree its agent made has the job’s own branch open', async () => {
    const mine = (world: World) => path.join(world.repo, '.vocs-code', 'worktrees', 'builder');
    const { world, job } = await ended(async () => undefined, null);
    git(world.repo, 'worktree', 'add', '-q', '-b', 'builder/x', mine(world));
    world.job = ({ ran, say }) => { ran(`git worktree add -b builder/x ${mine(world)}`); say('Made one.'); };
    await world.manager.send(job.sessionIds[0]!, { text: 'Name it' });
    await eventually(() => expect(world.jobOf(TITLE).extras).toHaveLength(1));
    await eventually(() => expect(world.manager.get(job.sessionIds[0]!)?.status).toBe('idle'));
    git(job.worktree!.path, 'switch', '-q', '--detach');
    git(mine(world), 'switch', '-q', job.worktree!.branch);
    expect(await world.service.jobAction(job.id, 'drop')).toContain('cleaned up');
    expect(world.jobOf(TITLE).cleanup?.state).toBe('done');
    expect([await there(job.worktree!.path), await there(mine(world))]).toEqual([false, false]);
    expect(git(world.repo, 'branch', '--format=%(refname:short)')).toBe('main');
  });

  it('a bot is told to settle a half-done merge before it drops the job', async () => {
    const { finish, world } = await ended(async (cwd, w) => {
      await w.commit(cwd, 'same.txt', 'one\n');
      git(cwd, 'switch', '-q', '-c', 'other', 'HEAD~1');
      await w.commit(cwd, 'same.txt', 'two\n');
      try { git(cwd, 'merge', '-q', '-'); } catch { /* It conflicts, which is the point. */ }
    });
    expect(card(world)).toMatchObject({ status: 'needs-you', text: 'A merge or rebase was left half done in its folder. Ask the bot to finish or cancel it.' });
    expect(await finish({ outcome: 'dropped' })).toContain('finish or cancel that with message_job first');
  });

  it('a bot points to the card when the user asks it to drop an ended job with work in it', async () => {
    const { finish, job } = await ended(commits(1));
    expect(await finish({ outcome: 'dropped' })).toContain('“Remove kept work” on its card');
    expect(await there(job.worktree!.path)).toBe(true);
  });

  it('stays calmly in a folder that is locked or half way through a merge', async () => {
    const { world, job, finish } = await ended(commits(1), null);
    git(world.repo, 'worktree', 'lock', job.worktree!.path);
    await finish();
    expect(card(world).status).toBe('kept');
    expect(await world.service.jobAction(job.id, 'remove')).toBe('Its folder is locked against removal. Ask the bot to unlock it.');
    await world.service.jobAction(job.id, 'keep');
    expect(card(world).status).toBe('kept');
  });

  it('stays without stopping whoever works in it', async () => {
    const { world, job } = await ended(draft);
    let done: () => void = () => undefined;
    world.job = ({ say }) => new Promise<void>((resolve) => { done = () => { say('Looked.'); resolve(); }; });
    await world.manager.send(job.sessionIds[0]!, { text: 'Look once more' });
    await eventually(() => expect(world.jobTurns.at(-1)).toBe('Look once more'));
    await world.service.jobAction(job.id, 'keep');
    expect(card(world).status).toBe('kept');
    expect(world.manager.get(job.sessionIds[0]!)).toMatchObject({ status: 'running' });
    done();
  });

  it('commits in a worktree its agent made are kept, unless the job’s own branch has them', async () => {
    const side = (merge: boolean) => async (_cwd: string, world: World) => {
      const mine = path.join(world.repo, '.vocs-code', 'worktrees', 'builder');
      git(world.repo, 'worktree', 'add', '-q', '-b', 'builder/x', mine);
      await world.commit(mine, 'side.txt', 'side\n');
      if (merge) { git(_cwd, 'cherry-pick', 'builder/x'); git(world.repo, 'merge', '-q', '--squash', git(_cwd, 'branch', '--show-current')); git(world.repo, 'commit', '-qm', 'Squashed'); }
    };
    for (const merge of [false, true]) {
      const { world, job, finish } = await ended(side(merge), null);
      const mine = path.join(world.repo, '.vocs-code', 'worktrees', 'builder');
      await world.service.jobAction(job.id, 'merge');
      world.job = ({ ran, say }) => { ran(`git worktree add -b builder/x ${mine}`); say('Made one.'); };
      await world.manager.send(job.sessionIds[0]!, { text: 'Name it' });
      await eventually(() => expect(world.jobOf(TITLE).extras).toHaveLength(1));
      await eventually(() => expect(world.manager.get(job.sessionIds[0]!)?.status).toBe('idle'));
      await finish();
      expect(card(world).status, String(merge)).toBe(merge ? 'done' : 'kept');
      expect(await there(mine)).toBe(!merge);
    }
  });
});

it('gives jobs that an earlier version saved the new words, and loses nothing of them', async () => {
  const { world, job } = await ended(commits(2), null);
  await world.close();
  const file = path.join(world.dir, 'data', 'bots.json');
  const save = async (reason: string, more: object = {}) => {
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { jobs: object[] };
    Object.assign(saved.jobs[0]!, { ended: { outcome: 'landed', summary: 'It runs.', at: 1 }, cleanup: { state: 'blocked', reason, at: 1 }, ...more });
    await fs.writeFile(file, JSON.stringify(saved));
  };
  await save(`11 commits on ${job.worktree!.branch} never landed on main.`);
  let again = await world.restart();
  expect(card(again)).toMatchObject({ status: 'kept', over: true, text: 'Finished · Not merged: 11 commits are kept in its folder and branch.' });
  await again.close();
  await save('5 uncommitted files in app: a, b, c, d and 1 more.');
  again = await world.restart();
  expect(card(again)).toMatchObject({ status: 'needs-you', text: '5 files were never committed: a, b, c, d and 1 more. Choose whether to keep or remove them.' });
  await again.close();
  // What was in the way is looked at again, and says what there really is.
  await save('A program still has a file open in this worktree. Close it and try again.');
  again = await world.restart();
  await eventually(() => expect(card(again)).toMatchObject({ status: 'kept', text: 'Finished · Not merged: 2 commits are kept in its folder and branch.' }));
  expect(await there(job.worktree!.path)).toBe(true);
});

it('asks nothing about a job somebody stopped before it began', () => {
  const job = { sessionIds: ['s'], briefs: { s: 'x' }, stopped: true, attention: { kind: 'start', text: 'It was stopped before it was told what to do.', at: 1 }, live: { next: 'you' } } as unknown as BotJob;
  const idle = [{ status: 'idle' as const }];
  expect(jobStatus(job, idle)).toBe('idle');
  expect(jobDetail(job, 'idle', idle)).toBe('It was stopped before it was told what to do. Choose “Try again”, or drop the job.');
  const { stopped: _stopped, ...failed } = job;
  expect(jobStatus(failed, idle)).toBe('needs-you');
});

describe('every reason says what to do', () => {
  const done = { ended: { outcome: 'finished', summary: '', at: 1 } } as const;
  const dropped = { ended: { outcome: 'dropped', summary: '', at: 1 } } as const;
  const again = 'then choose “Clean up again”.';
  const said: Record<Exclude<BotHeld, 'commits' | 'files'>, string> = {
    unfinished: 'A merge or rebase was left half done in its folder. Ask the bot to finish or cancel it.',
    shared: `X still uses its folder. Archive that session, ${again}`,
    branch: `Its branch is open in another folder. Switch that folder to another branch, ${again}`,
    open: `A program still has X open. Close that program, ${again}`,
    stuck: 'Its folder doesn’t respond. Restart Vocs Code to finish the clean-up.',
    locked: 'Its folder is locked against removal. Ask the bot to unlock it.',
    nested: `Another copy of the project lies inside its folder. Remove that one first, ${again}`,
    submodules: `It holds other Git projects, so the app can’t delete X. Delete that folder yourself, ${again}`,
    large: `Its uncommitted files are too big for a restore point. Move or delete the big ones, ${again}`,
    repo: `Another Git project lies inside its folder. Move it out, ${again}`,
    git: `The app can’t read its project or folder. Check that both are there and the drive is connected, ${again}`,
    changed: `Its folder keeps changing. Close what still works in it, ${again}`,
    other: 'It could not be cleaned up: Raw. Choose “Clean up again”, or ask the bot.'
  };
  it.each(BOT_HELD.filter((why) => why !== 'commits' && why !== 'files'))('%s', (why) => {
    expect(explain(why === 'stuck' ? new Stuck('Raw') : new Held(why, 'Raw', 'X'), dropped)).toEqual({ why, reason: said[why] });
    // Only somebody else's use of it is worth waiting for.
    expect(!!explain(new Held(why, 'Raw', 'X'), done).calm).toBe(why === 'shared' || why === 'branch');
  });

  it('also before a job has ended', () => {
    expect(attentionText({ kind: 'limit', text: 'Its checks failed 3 times in a row.', at: 1 })).toBe('Its checks failed 3 times in a row. Tell the bot how to go on.');
    expect(attentionText({ kind: 'start', text: 'It could not start: spawn failed', at: 1 })).toBe('It could not start: spawn failed. Choose “Try again”, or drop the job.');
    expect(attentionText({ kind: 'closed', text: 'Vocs Code closed while it was working, so it did not finish.', at: 1 })).toBe('Vocs Code closed while it was working, so it did not finish. Write to the bot to carry on.');
  });
});
