/** Cleaning up after a job when the disk does not play along: it ends or says why, and holds up nobody. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeWorlds, git, makeWorld, there, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const soon = { timeout: 15_000, interval: 15 };
/** Long enough for the slowest honest step in here, which is a handful of Git commands. */
const STUCK_MS = 3000;

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const heard = (world: World, title: string) => vi.waitFor(() => expect(Object.keys(world.jobOf(title).seenTurns)).toHaveLength(1), soon);

/** A disk that never answers when something in this worktree is to be deleted, until it is let go. */
function hang(folder: string): { asked: string[]; free: () => void } {
  let free: () => void = () => undefined;
  const until = new Promise<void>((resolve) => { free = resolve; });
  const asked: string[] = [];
  const isIn = (target: unknown) => String(target).includes('.vocs-removing-') && String(target).split(path.sep).includes(path.basename(folder));
  const { rm, unlink } = fs;
  vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => { if (isIn(target)) { asked.push(String(target)); await until; } return rm(target, options); });
  vi.spyOn(fs, 'unlink').mockImplementation(async (target) => { if (isIn(target)) { asked.push(String(target)); await until; } return unlink(target); });
  return { asked, free };
}

describe('a clean-up that hangs', () => {
  it('ends as blocked, says so in the log, and lets the rest of the project go on', async () => {
    const world = await makeWorld({ waits: { stuckMs: STUCK_MS } });
    const { job, chat } = await withJob(world, 'First');
    const { job: other } = await withJob(world, 'Second');
    await heard(world, 'First');
    await heard(world, 'Second');
    const { asked, free } = hang(job.worktree!.path);
    const dropped = world.service.jobAction(job.id, 'drop');
    await vi.waitFor(() => expect(asked).not.toHaveLength(0), soon);
    // Both need the lane the first one is in.
    const alsoDropped = world.service.jobAction(other.id, 'drop');
    const third = withJob(world, 'Third');
    await vi.waitFor(() => expect(world.jobOf('First').cleanup?.state).toBe('blocked'), soon);
    // It was tried again by itself first, and none of those touched the folder the first one still has its hand on.
    expect(world.jobOf('First').cleanup).toMatchObject({ why: 'stuck', reason: 'Its folder doesn’t respond. Restart Vocs Code to finish the clean-up.' });
    expect(await dropped).toBe('Dropped. Its clean-up is still going.');
    expect(world.log).toHaveBeenCalledWith('warn', expect.stringMatching(new RegExp(`${job.id} was not cleaned up: .*stuck`)));
    expect(await alsoDropped).toContain('Dropped and cleaned up');
    expect(await there(other.worktree!.path)).toBe(false);
    await third;

    // Neither does one the user asks for.
    const before = asked.length;
    await world.service.jobAction(job.id, 'clean');
    await vi.waitFor(() => expect(world.jobOf('First').cleanup).toMatchObject({ state: 'blocked', why: 'stuck' }), soon);
    expect(asked).toHaveLength(before);
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.endsWith('Go on')) answer = (await call('message_job', { job: job.id, text: 'One more' })).text; };
    await world.manager.send(chat, { text: 'Go on' });
    await vi.waitFor(() => expect(answer).toContain('has not let go of its folder'), soon);
    expect(world.jobOf('First').ended?.outcome).toBe('dropped');
    free();
    // Once it lets go, the app finishes this without being asked.
    await vi.waitFor(() => expect(world.jobOf('First').cleanup?.state).toBe('done'), soon);
    expect((await fs.readdir(path.dirname(job.worktree!.path))).filter((name) => name.startsWith('.vocs-removing-'))).toEqual([]);
    expect(git(world.repo, 'branch', '--format=%(refname:short)').split('\n')).toEqual(['main', world.jobOf('Third').worktree!.branch]);
  });

  it('does not wait in the project for a worktree that never opens, either', async () => {
    const world = await makeWorld({ waits: { stuckMs: 300 } });
    const create = world.manager.createForBot.bind(world.manager);
    let free: () => void = () => undefined;
    const until = new Promise<void>((resolve) => { free = resolve; });
    vi.spyOn(world.manager, 'createForBot').mockImplementation(async (request, tag) => { if (request.title === 'Never opens') await until; return create(request, tag); });
    const bot = await world.service.create(world.profile());
    world.chat = async ({ call }) => { for (const title of ['Never opens', 'Opens']) await call('start_job', { project: 'repo', title, brief: title }); };
    await world.manager.send(bot.chatSessionId!, { text: 'Both' });
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Opens']), soon);
    expect(world.log).toHaveBeenCalledWith('warn', expect.stringContaining('still has no worktree'));
    // It is late, not lost.
    free();
    await vi.waitFor(() => expect(world.jobTurns).toEqual(['Opens', 'Never opens']), soon);
  });
});

describe('what the bot is told', () => {
  it('answers request_merge once the merge is confirmed, and reports the clean-up on its own', async () => {
    const world = await makeWorld();
    let release: () => void = () => undefined;
    const running = new Promise<void>((resolve) => { release = resolve; });
    world.endProcesses.mockImplementation(() => running);
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); world.openPr(world.jobOf('Fix the flicker')); say('PR is up.'); };
    const answers: string[] = [];
    world.chat = async ({ text, call }) => {
      if (!text.includes('PR is up.')) return;
      answers.push((await call('request_merge', { job: world.jobOf('Fix the flicker').id, summary: 'Fixed.' })).text);
      // Asking again does not wait for it either.
      answers.push((await call('request_merge', { job: world.jobOf('Fix the flicker').id, summary: 'Fixed.' })).text);
      answers.push((await call('finish_job', { job: world.jobOf('Fix the flicker').id, outcome: 'done', summary: 'Fixed.' })).text);
    };
    const { job } = await withJob(world, 'Fix the flicker', { merge: 'auto' });
    try {
      await vi.waitFor(() => expect(answers).toHaveLength(3), soon);
      expect(answers).toEqual(['Merged.', expect.stringContaining('It already ended'), expect.stringContaining('It already ended')]);
      await vi.waitFor(() => expect(world.endProcesses).toHaveBeenCalled(), soon);
      expect(world.jobOf('Fix the flicker')).toMatchObject({ ended: { outcome: 'landed' }, cleanup: { state: 'pending' }, mergedBy: 'bot' });
      expect(world.chatTurns.join('\n')).not.toContain('cleaned up');
    } finally { release(); }
    await vi.waitFor(() => expect(world.chatTurns.join('\n')).toContain('worktree and local branch are cleaned up'), soon);
    expect(await there(job.worktree!.path)).toBe(false);
  });

  it('answers finish_job while a long clean-up is still going', async () => {
    const world = await makeWorld({ waits: { answerMs: 100 } });
    let release: () => void = () => undefined;
    const running = new Promise<void>((resolve) => { release = resolve; });
    world.endProcesses.mockImplementation(() => running);
    let answer = '';
    world.chat = async ({ text, call }) => { if (text.includes('finished a turn')) answer = (await call('finish_job', { job: world.jobOf('Look into it').id, outcome: 'done', summary: 'Nothing to fix.' })).text; };
    await withJob(world, 'Look into it');
    try { await vi.waitFor(() => expect(answer).toBe('Nothing to fix. Its clean-up is still going, and is reported once it is over.'), soon); } finally { release(); }
    await vi.waitFor(() => expect(world.jobOf('Look into it').cleanup?.state).toBe('done'), soon);
  });
});

describe('after a restart', () => {
  it('finishes a half-removed folder that Git has forgotten meanwhile, and leaves one alone that was never checked', async () => {
    const world = await makeWorld();
    const { job } = await withJob(world);
    await heard(world, 'Fix the flicker');
    await world.close();
    const folder = job.worktree!.path;
    const staged = path.join(path.dirname(folder), '.vocs-removing-abc', path.basename(folder));
    const unchecked = path.join(path.dirname(folder), '.vocs-removing-def', path.basename(folder));
    await fs.mkdir(path.dirname(staged));
    git(world.repo, 'worktree', 'move', folder, staged);
    // Its files went in the order the disk had them, so its .git file can be gone before the rest.
    await fs.writeFile(path.join(path.dirname(staged), '.vocs-checked'), '');
    await fs.mkdir(path.join(staged, 'node_modules', 'deep'), { recursive: true });
    await fs.writeFile(path.join(staged, 'node_modules', 'deep', 'left.txt'), 'x');
    await fs.rm(path.join(staged, '.git'));
    await fs.mkdir(unchecked, { recursive: true });
    await fs.writeFile(path.join(unchecked, 'mine.txt'), 'x');
    git(world.repo, 'worktree', 'prune');
    expect(git(world.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    const file = path.join(world.dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { jobs: object[] };
    Object.assign(saved.jobs[0]!, { ended: { outcome: 'finished', summary: 'Done.', at: 1 }, cleanup: { state: 'pending', at: 1 }, moved: [staged, unchecked] });
    await fs.writeFile(file, JSON.stringify(saved));

    const again = await world.restart();
    await vi.waitFor(() => expect(again.jobOf('Fix the flicker').cleanup?.state).toBe('done'), soon);
    expect(await there(path.dirname(staged))).toBe(false);
    expect(await there(path.join(unchecked, 'mine.txt'))).toBe(true);
    expect(git(again.repo, 'branch', '--format=%(refname:short)')).toBe('main');
  });
});
