/** Job cleanup and leftovers against real repositories: what counts as landed, and what is never lost. */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Leftovers } from '../src/main/bots/leftovers';
import { Steps } from '../src/main/bots/steps';
import {
  checkoutState, deleteBranch, dropRestorePoint, LandedChanges, listWorktrees, projectBase, removeCheckout, restoreBranch, saveRestorePoint
} from '../src/main/bots/worktrees';
import type { BotRestorePoint } from '../src/shared/bots';
import { createTempDirs } from './support/temp-dir';

/** Something that happens the moment Git has moved a worktree, once. */
const { moved, commands } = vi.hoisted(() => ({
  moved: {} as { once?: ((to: string) => Promise<void>) | undefined },
  /** Something that happens before each Git command. */
  commands: {} as { before?: ((args: readonly string[]) => Promise<void>) | undefined }
}));
vi.mock('../src/main/git/exec', async (original) => {
  const real = await original<typeof import('../src/main/git/exec')>();
  return {
    ...real,
    git: async (...call: Parameters<typeof real.git>) => {
      const [, args] = call;
      await commands.before?.(args);
      const result = await real.git(...call);
      const { once } = moved;
      if (once && args[0] === 'worktree' && args[1] === 'move' && result.code === 0) {
        moved.once = undefined;
        await once(args.at(-1)!);
      }
      return result;
    }
  };
});

const tempDir = createTempDirs('vocs-bots-wt-');
let base: string;
let root: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1' }
}).trim();
const write = (dir: string, name: string, text: string | Buffer) => fs.writeFile(path.join(dir, name), text);
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD');
const there = (target: string) => fs.lstat(target).then(() => true, () => false);

async function commit(cwd: string, name: string, text: string | Buffer, message = `Change ${name}`): Promise<string> {
  await write(cwd, name, text);
  git(cwd, 'add', '--', name);
  git(cwd, 'commit', '-qm', message);
  return head(cwd);
}

async function worktree(name: string): Promise<string> {
  const dir = path.join(root, '.vocs-code', 'worktrees', name);
  git(root, 'worktree', 'add', '-q', '-b', `job/${name}`, dir);
  return dir;
}

beforeEach(async () => {
  base = tempDir();
  root = path.join(base, 'repo');
  await fs.mkdir(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  await write(root, '.gitignore', 'node_modules/\n.vocs-code/\n.env\n');
  await write(root, 'app.txt', 'one\ntwo\nthree\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Start');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Puts the clock that watches for a removal that stands still in the hands of the test: it moves only with `vi.advanceTimersByTime`. */
const holdClock = () => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); };
/** How long a removal in the tests may stand still. */
const STUCK_MS = 3000;
/** The disk does not answer, and so much time goes by that whoever waits gives up. */
const standStill = () => { vi.advanceTimersByTime(STUCK_MS); };

describe('what counts as landed', () => {
  it('tells apart two versions that differ only in their spaces', async () => {
    const dir = await worktree('spaces');
    const ours = await commit(dir, 'app.txt', 'one\nkey = "ab"\nthree\n');
    await commit(root, 'app.txt', 'one\nkey = "a b"\nthree\n');
    expect(await new LandedChanges(root).contains(ours, head(root))).toBe(false);
  });

  it('recognises a merged branch, a squash of several commits and a copied commit, and nothing else', async () => {
    const squashed = await worktree('squashed');
    await commit(squashed, 'a.txt', 'first\n');
    const squashedHead = await commit(squashed, 'app.txt', 'one\nTWO\nthree\n');
    const copied = await worktree('copied');
    await commit(copied, 'c1.txt', 'c1\n');
    const copiedHead = await commit(copied, 'c2.txt', 'c2\n');
    const unique = await worktree('unique');
    const uniqueHead = await commit(unique, 'u.txt', 'only here\n');
    const partly = await worktree('partly');
    const partlyFirst = await commit(partly, 'p1.txt', 'p1\n');
    const partlyHead = await commit(partly, 'p2.txt', 'p2\n');
    const picture = await worktree('picture');
    const pictureHead = await commit(picture, 'logo.png', Buffer.from([0, 1, 2, 3, 0, 9]));

    await commit(root, 'other.txt', 'unrelated\n');
    git(root, 'merge', '--squash', '-q', 'job/squashed');
    git(root, 'commit', '-qm', 'Squashed (PR 1)');
    for (const sha of git(root, 'rev-list', '--reverse', 'main..job/copied').split('\n')) git(root, 'cherry-pick', '-x', sha);
    git(root, 'cherry-pick', partlyFirst);
    await commit(root, 'logo.png', Buffer.from([0, 1, 2, 3, 0, 8]));

    const main = head(root);
    const landed = new LandedChanges(root);
    expect(await landed.contains(main, main)).toBe(true);
    expect(await landed.contains(squashedHead, main)).toBe(true);
    expect(await landed.contains(copiedHead, main)).toBe(true);
    expect(await landed.contains(uniqueHead, main)).toBe(false);
    expect(await landed.contains(partlyHead, main)).toBe(false);
    // Same path, different bytes: a binary change is never taken on trust.
    expect(await landed.contains(pictureHead, main)).toBe(false);
  });

  it('picks the base a project works from and refuses one that does not exist', async () => {
    expect(await projectBase(root)).toMatchObject({ name: 'main', ref: 'main', sha: head(root) });
    git(root, 'branch', 'develop');
    expect(await projectBase(root)).toMatchObject({ name: 'develop' });
    expect(await projectBase(root, 'nope')).toBeNull();
  });
});

describe('removing a checkout', () => {
  it.each(['--skip-worktree', '--assume-unchanged'])('sees an edit Git was told to hide with %s', async (flag) => {
    const dir = await worktree('hidden');
    git(dir, 'update-index', flag, 'app.txt');
    expect((await checkoutState(dir)).changed, 'hidden, but as it was').toEqual([]);
    await write(dir, 'app.txt', 'only here\n');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect((await checkoutState(dir)).changed).toEqual(['app.txt']);
    await expect(removeCheckout(root, dir, { head: head(dir) })).rejects.toThrow('uncommitted');
    const { point } = await saveRestorePoint({ root, head: head(dir), branch: 'job/hidden', label: 'Hidden', checkout: dir, changed: ['app.txt'] });
    expect(git(root, 'show', `${point.sha}:app.txt`)).toBe('only here');
  });

  it('does not take files a sparse checkout leaves out for deleted ones', async () => {
    await commit(root, 'other.txt', 'x\n');
    await commit(root, 'third.txt', 'x\n');
    const dir = await worktree('sparse');
    git(dir, 'sparse-checkout', 'set', '--no-cone', '/app.txt');
    expect(await there(path.join(dir, 'other.txt'))).toBe(false);
    expect((await checkoutState(dir)).changed).toEqual([]);
    // Work inside the selection, and outside it: a file put back and edited, and a new one.
    await write(dir, 'app.txt', 'edited\n');
    await write(dir, 'third.txt', 'only here\n');
    await write(dir, 'new.txt', 'new\n');
    const { changed } = await checkoutState(dir);
    expect(changed!.toSorted()).toEqual(['app.txt', 'new.txt', 'third.txt']);
    const { point, tree } = await saveRestorePoint({ root, head: head(dir), branch: 'job/sparse', label: 'Sparse', checkout: dir, changed: changed! });
    expect(git(root, 'diff', '--name-status', `${point.sha}^`, point.sha).split('\n')).toEqual(['M\tapp.txt', 'A\tnew.txt', 'M\tthird.txt']);
    expect(git(root, 'show', `${point.sha}:third.txt`)).toBe('only here');
    await removeCheckout(root, dir, { head: head(dir), tree: tree! });
    expect(await there(dir)).toBe(false);
  });

  it('keeps a version that was staged and then changed again', async () => {
    const dir = await worktree('staged');
    await commit(dir, 'work.txt', 'first\n');
    await write(dir, 'work.txt', 'staged\n');
    git(dir, 'add', 'work.txt');
    await write(dir, 'work.txt', 'later\n');
    const input = { root, head: head(dir), branch: 'job/staged', label: 'Staged', checkout: dir, changed: ['work.txt'] };
    const { point, tree } = await saveRestorePoint(input);
    // Staging something else after that is a change, even though no file is different.
    git(dir, 'add', 'work.txt');
    await expect(removeCheckout(root, dir, { head: head(dir), tree: tree! })).rejects.toThrow('uncommitted');
    git(dir, 'reset', '-q');
    await write(dir, 'work.txt', 'staged\n');
    git(dir, 'add', 'work.txt');
    await write(dir, 'work.txt', 'later\n');
    await removeCheckout(root, dir, { head: head(dir), tree: tree! });
    await deleteBranch(root, 'job/staged', point.sha === '' ? '' : git(root, 'rev-parse', 'job/staged'));
    const back = await restoreBranch(point);
    expect(git(root, 'show', `${back}:work.txt`)).toBe('later');
    expect(git(root, 'show', `${back}^2:work.txt`)).toBe('staged');
    expect(git(root, 'show', `${back}^:work.txt`)).toBe('first');

    // Where the file still is what was staged, there is nothing more to keep.
    const plain = await worktree('plain');
    await write(plain, 'new.txt', 'x\n');
    git(plain, 'add', 'new.txt');
    const saved = await saveRestorePoint({ ...input, head: head(plain), branch: 'job/plain', checkout: plain, changed: ['new.txt'] });
    expect(git(root, 'rev-list', '--parents', '-n', '1', saved.point.sha).split(' ')).toHaveLength(2);
  });

  it('deletes the folder but never what a junction inside it points at', async () => {
    const outside = path.join(base, 'shared-modules');
    await fs.mkdir(path.join(outside, 'left-pad'), { recursive: true });
    await write(path.join(outside, 'left-pad'), 'index.js', 'precious');
    // A link is no folder to Git outside Windows, so there `node_modules/` doesn't cover it.
    await fs.appendFile(path.join(root, '.git', 'info', 'exclude'), 'node_modules\n');
    const dir = await worktree('linked');
    await fs.symlink(outside, path.join(dir, 'node_modules'), 'junction');
    await fs.mkdir(path.join(dir, 'deep', 'er'), { recursive: true });
    await commit(dir, 'deep/er/file.txt', 'x\n');
    await fs.symlink(outside, path.join(dir, 'deep', 'node_modules'), 'junction');

    await removeCheckout(root, dir, { head: head(dir) });

    expect(await there(dir)).toBe(false);
    expect(await fs.readFile(path.join(outside, 'left-pad', 'index.js'), 'utf8')).toBe('precious');
    expect(await listWorktrees(root)).toEqual([]);
    expect(git(root, 'branch', '--list', 'job/linked')).toContain('job/linked');
    expect(await fs.readdir(path.join(root, '.vocs-code', 'worktrees'))).toEqual([]);
  });

  it('leaves everything in place when files or commits appeared after the check', async () => {
    const dir = await worktree('busy');
    const checked = head(dir);
    await write(dir, 'new.txt', 'not committed\n');
    await expect(removeCheckout(root, dir, { head: checked })).rejects.toThrow('uncommitted');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'Late');
    await expect(removeCheckout(root, dir, { head: checked })).rejects.toThrow('newer commits');
    await expect(deleteBranch(root, 'job/busy', head(dir))).rejects.toThrow('still in use');
    git(root, 'branch', 'job/moved', 'job/busy');
    await expect(deleteBranch(root, 'job/moved', checked)).rejects.toThrow('newer commits');
    expect(git(root, 'branch', '--list', 'job/moved')).not.toBe('');
    expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('not committed\n');
    expect(await listWorktrees(root)).toHaveLength(1);
  });

  it('puts a folder back whole when something was written to it while it was being removed', async () => {
    const dir = await worktree('written-to');
    moved.once = (to) => fs.writeFile(path.join(to, 'late.txt'), 'late\n');
    await expect(removeCheckout(root, dir, { head: head(dir) })).rejects.toThrow('changed while it was being removed');
    expect(await fs.readFile(path.join(dir, 'late.txt'), 'utf8')).toBe('late\n');
    expect((await listWorktrees(root))?.map((entry) => entry.path)).toEqual([dir]);
  });

  it('never takes a folder it could not put back for one that was already checked', async () => {
    const dir = await worktree('occupied');
    let staged = '';
    // Somebody writes in the folder right after it was moved aside, and puts something else where it was.
    moved.once = async (to) => {
      staged = to;
      await fs.writeFile(path.join(to, 'late.txt'), 'late\n');
      await fs.writeFile(dir, 'something else is here now');
    };
    const checked = head(dir);
    await expect(removeCheckout(root, dir, { head: checked })).rejects.toThrow('It is in');
    await expect(removeCheckout(root, staged, { head: checked })).rejects.toThrow('changed');
    expect(await fs.readFile(path.join(staged, 'late.txt'), 'utf8')).toBe('late\n');
  });

  it('refuses a locked worktree and one with another checkout inside', async () => {
    const locked = await worktree('locked');
    git(root, 'worktree', 'lock', locked);
    await expect(removeCheckout(root, locked, { head: head(locked) })).rejects.toThrow('locked');
    const outer = await worktree('outer');
    git(root, 'worktree', 'add', '-q', '-b', 'job/inner', path.join(outer, 'node_modules', 'inner'));
    await expect(removeCheckout(root, outer, { head: head(outer) })).rejects.toThrow('Another checkout');
    expect(await there(path.join(outer, 'app.txt'))).toBe(true);
  });

  it('finishes a removal that was cut off after the folder moved aside', async () => {
    const dir = await worktree('half');
    const sha = head(dir);
    const parent = path.join(path.dirname(dir), '.vocs-removing-abc');
    await fs.mkdir(parent);
    git(root, 'worktree', 'move', dir, path.join(parent, 'half'));
    await removeCheckout(root, path.join(parent, 'half'), { head: sha });
    expect(await listWorktrees(root)).toEqual([]);
    expect(await there(parent)).toBe(false);
  });

  it('clears the registration of a folder somebody already deleted', async () => {
    const dir = await worktree('gone');
    const sha = head(dir);
    await fs.rm(dir, { recursive: true, force: true });
    await removeCheckout(root, dir, { head: sha });
    expect(await listWorktrees(root)).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('keeps a folder whole while a program has a file open in it', async () => {
    const dir = await worktree('open');
    await fs.mkdir(path.join(dir, 'node_modules'));
    await write(path.join(dir, 'node_modules'), 'a.txt', 'a');
    // A process whose working folder is the worktree holds it, as a dev server would.
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { cwd: dir });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    try {
      await expect(removeCheckout(root, dir, { head: head(dir) })).rejects.toThrow('still has a file open');
      expect((await fs.readdir(dir)).sort()).toEqual(expect.arrayContaining(['app.txt', 'node_modules']));
      expect((await listWorktrees(root))?.[0]?.path).toBe(dir);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  });
});

it.runIf(process.platform === 'win32')('waits a moment for a folder a stopping process still holds', async () => {
  const dir = await worktree('letting-go');
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { cwd: dir });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const stopped = new Promise((resolve) => child.once('exit', resolve));
  let moves = 0;
  // It stops once Windows has refused to move its folder.
  commands.before = async (args) => { if (args[1] === 'move' && ++moves === 2) { child.kill(); await stopped; } };
  try {
    await removeCheckout(root, dir, { head: head(dir) });
    expect(moves).toBeGreaterThan(1);
    expect(await there(dir)).toBe(false);
  } finally {
    commands.before = undefined;
    child.kill();
    await stopped;
  }
});

describe('a removal that is watched', () => {
  afterEach(() => { commands.before = undefined; });

  it('may take as long as it needs while each Git command ends', async () => {
    const dir = await worktree('slow');
    const sha = head(dir);
    holdClock();
    let took = 0;
    commands.before = async () => { took += 500; vi.advanceTimersByTime(500); };
    const steps = new Steps(1800);
    await steps.watch(() => removeCheckout(root, dir, { head: sha, signal: steps.signal, progress: steps.moved }));
    expect(took, 'longer than it may stand still').toBeGreaterThan(1800);
    expect(await there(dir)).toBe(false);
  });

  it('does not try to move the folder again once it was given up', async () => {
    const dir = await worktree('held');
    const over = new AbortController();
    let moves = 0;
    commands.before = async (args) => {
      if (args[1] !== 'move') return;
      moves++;
      // Git refuses to move it, and by then nobody waits for it any more.
      if (moves === 1) { git(root, 'worktree', 'lock', dir); over.abort(new Error('Given up.')); }
    };
    await expect(removeCheckout(root, dir, { head: head(dir), signal: over.signal })).rejects.toThrow('Given up.');
    expect(moves).toBe(1);
    expect(await there(path.join(dir, 'app.txt'))).toBe(true);
    expect(await fs.readdir(path.dirname(dir)), 'no empty holding folder either').toEqual(['held']);
  });
});

describe('restore points', () => {
  it('bring back commits and uncommitted files, without touching the staging area or ignored files', async () => {
    const dir = await worktree('dropped');
    const sha = await commit(dir, 'work.txt', 'committed\n');
    await write(dir, 'app.txt', 'one\nedited\nthree\n');
    await write(dir, 'draft.md', 'never added\n');
    await write(dir, '.env', 'SECRET=1\n');
    git(dir, 'rm', '-q', '--cached', 'work.txt');
    const staged = git(dir, 'diff', '--cached', '--name-status');
    const state = await checkoutState(dir);
    expect(state.changed).toEqual(expect.arrayContaining(['app.txt', 'draft.md', 'work.txt']));
    expect(state.ignored).toEqual(['.env']);

    const { point, tree } = await saveRestorePoint({ root, head: sha, branch: 'job/dropped', label: 'Dropped job', checkout: dir, changed: state.changed! });
    expect(git(dir, 'diff', '--cached', '--name-status')).toBe(staged);
    expect(point).toMatchObject({ uncommitted: true, branch: 'job/dropped' });
    await removeCheckout(root, dir, { head: sha, tree });
    await deleteBranch(root, 'job/dropped', sha);
    git(root, 'gc', '-q', '--prune=now');

    git(root, 'branch', 'job/dropped');
    expect(await restoreBranch(point)).toBe('job/dropped-2');
    expect(git(root, 'show', 'job/dropped-2:draft.md')).toBe('never added');
    expect(git(root, 'show', 'job/dropped-2:app.txt')).toContain('edited');
    expect(git(root, 'show', 'job/dropped-2:work.txt')).toBe('committed');
    expect(git(root, 'ls-tree', '-r', '--name-only', 'job/dropped-2')).not.toContain('.env');
    expect(git(root, 'for-each-ref', 'refs/vocs-code/')).toBe('');
  });

  it('refuses uncommitted work it could not bring back', async () => {
    const dir = await worktree('nested');
    await fs.mkdir(path.join(dir, 'vendored'));
    git(path.join(dir, 'vendored'), 'init', '-q');
    await commit(path.join(dir, 'vendored'), 'x.txt', 'x\n');
    const state = await checkoutState(dir);
    await expect(saveRestorePoint({ root, head: head(dir), branch: 'job/nested', label: 'x', checkout: dir, changed: state.changed! })).rejects.toThrow('Another repository');
  });

  it('only ever deletes its own refs', async () => {
    await dropRestorePoint({ root, ref: 'refs/heads/main' });
    expect(git(root, 'rev-parse', '--verify', 'refs/heads/main')).toBe(head(root));
  });
});

describe('leftovers', () => {
  const kept: BotRestorePoint[] = [];
  const leftovers = (over: Partial<ConstructorParameters<typeof Leftovers>[0]> = {}) => new Leftovers({
    inUse: async () => ({ folders: [], branches: [] }), mergedHeads: async () => null, keep: async (point) => { kept.push(point); }, unkeep: async (point) => { kept.splice(kept.indexOf(point), 1); await dropRestorePoint(point); }, stuckMs: 60_000, ...over
  });
  beforeEach(() => { kept.length = 0; });

  it('goes on with the next one when the disk never answers for one', async () => {
    const [stuck, fine] = [await worktree('stuck'), await worktree('fine')];
    const { rm, unlink } = fs;
    let free: () => void = () => undefined;
    const until = new Promise<void>((resolve) => { free = resolve; });
    holdClock();
    const isIn = (target: unknown) => String(target).split(path.sep).includes('stuck');
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => { if (isIn(target)) { standStill(); await until; } return rm(target, options); });
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => { if (isIn(target)) { standStill(); await until; } return unlink(target); });
    try {
      const spare = leftovers({ stuckMs: STUCK_MS });
      const { id, items } = await spare.scan(root);
      const pick = [stuck, fine].map((place) => items.find((item) => item.path === place)!.id);
      const results = await spare.remove(id, pick);
      expect(results.find((result) => result.id === pick[0])).toMatchObject({ ok: false, detail: expect.stringContaining('It got stuck') });
      expect(results.find((result) => result.id === pick[1])).toEqual({ id: pick[1], ok: true });
      expect(await there(fine)).toBe(false);
    } finally {
      free();
      vi.restoreAllMocks();
    }
  });

  it('keeps what it saved when it is given up after the folder is gone', async () => {
    const dir = await worktree('gone');
    await write(dir, 'draft.md', 'never added\n');
    const spare = leftovers({ stuckMs: STUCK_MS });
    const { id, items } = await spare.scan(root);
    const { access } = fs;
    let free: () => void = () => undefined;
    const until = new Promise<void>((resolve) => { free = resolve; });
    let held = false;
    holdClock();
    const watch = vi.spyOn(Steps.prototype, 'watch');
    let givenUp: Steps | undefined;
    vi.spyOn(fs, 'access').mockImplementation(async (target, mode) => {
      if (String(target).includes('.vocs-removing-') && !await there(String(target))) { held = true; standStill(); await until; }
      return access(target, mode);
    });
    try {
      expect(await spare.remove(id, [items.find((item) => item.path === dir)!.id])).toMatchObject([{ ok: false, detail: expect.stringContaining('It got stuck') }]);
      expect(held).toBe(true);
      givenUp = watch.mock.contexts[0] as Steps;
    } finally {
      free();
      vi.restoreAllMocks();
    }
    // It gets to its end all the same, once the disk answers.
    await givenUp!.settled();
    expect(kept).toHaveLength(1);
    expect(git(root, 'show', `${kept[0]!.ref}:draft.md`)).toBe('never added');
  });

  it('never deletes one twice at a time, also not while it was only taking the links out', async () => {
    const dir = await worktree('links');
    await fs.mkdir(path.join(base, 'elsewhere'));
    await commit(dir, '.gitignore', 'one\ntwo\n');
    git(root, 'merge', '-q', '--ff-only', 'job/links');
    for (const name of ['one', 'two']) await fs.symlink(path.join(base, 'elsewhere'), path.join(dir, name), 'junction');
    const { unlink } = fs;
    let free: () => void = () => undefined;
    const until = new Promise<void>((resolve) => { free = resolve; });
    const started: string[] = [];
    let hangs = true;
    holdClock();
    const watch = vi.spyOn(Steps.prototype, 'watch');
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target).includes('.vocs-removing-')) { started.push(path.basename(String(target))); if (hangs) standStill(); await until; }
      return unlink(target);
    });
    const go = async () => {
      const spare = leftovers({ stuckMs: STUCK_MS });
      const { id, items } = await spare.scan(root);
      return (await spare.remove(id, [items.find((item) => item.branch === 'job/links')!.id]))[0]!;
    };
    try {
      expect(await go()).toMatchObject({ ok: false, detail: expect.stringContaining('It got stuck') });
      expect(await go()).toMatchObject({ ok: false, detail: expect.stringContaining('has not let go of it yet') });
      expect(started).toEqual(['one']);
      hangs = false;
      free();
      await Promise.all((watch.mock.contexts as Steps[]).map((steps) => steps.settled()));
      expect(started, 'the one given up starts nothing more').toEqual(['one']);
      expect(await go()).toMatchObject({ ok: true });
    } finally {
      free();
      vi.restoreAllMocks();
    }
    expect(await there(path.join(base, 'elsewhere'))).toBe(true);
  });

  it('waits for a link that hangs before it lets go of the folder because of another one', async () => {
    const dir = await worktree('mixed');
    await commit(dir, '.gitignore', 'link\n');
    await fs.mkdir(path.join(base, 'elsewhere'));
    for (const name of ['fails', 'hangs']) {
      await fs.mkdir(path.join(dir, name));
      await write(path.join(dir, name), 'kept.txt', 'x');
      await fs.symlink(path.join(base, 'elsewhere'), path.join(dir, name, 'link'), 'junction');
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'Folders');
    const { unlink } = fs;
    let free: () => void = () => undefined;
    const until = new Promise<void>((resolve) => { free = resolve; });
    const order: string[] = [];
    let hangs = false;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      const inside = String(target).split(path.sep).at(-2);
      if (inside === 'fails') { order.push('failed'); throw Object.assign(new Error('EPERM'), { code: 'EPERM', path: String(target) }); }
      if (inside === 'hangs') { hangs = true; await until; order.push('let go'); }
      return unlink(target);
    });
    try {
      const removal = removeCheckout(root, dir, { head: head(dir) }).catch((error: unknown) => { order.push('returned'); return error; });
      await vi.waitFor(() => { expect(order).toContain('failed'); expect(hangs).toBe(true); }, { timeout: 15_000 });
      // If it did not wait for the other one, nothing would keep it from returning now.
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(order).toEqual(['failed']);
      free();
      expect(await removal).toMatchObject({ message: expect.stringContaining('It was only partly removed') });
      expect(order).toEqual(['failed', 'let go', 'returned']);
    } finally {
      free();
      vi.restoreAllMocks();
    }
  });

  it('says what each holds, preselects only what is proven spare, and leaves used ones out', async () => {
    const done = await worktree('done');
    await fs.mkdir(path.join(done, 'node_modules'));
    await write(path.join(done, 'node_modules'), 'x', 'x');
    const merged = await worktree('merged');
    const mergedHead = await commit(merged, 'm.txt', 'm\n');
    const work = await worktree('work');
    await commit(work, 'w.txt', 'w\n');
    await write(work, 'loose.txt', 'loose\n');
    const spareButDirty = await worktree('dirty');
    await write(spareButDirty, 'note.txt', 'note\n');
    const using = await worktree('using');
    git(root, 'branch', 'old-landed');
    git(root, 'branch', 'busy-landed');
    git(root, 'branch', 'develop');

    const scan = await leftovers({
      inUse: async () => ({ folders: [using], branches: ['busy-landed'] }),
      mergedHeads: async () => new Map([['job/merged', new Set([mergedHead])]])
    }).scan(root);

    const by = (name: string) => scan.items.find((item) => item.branch === name);
    expect(scan.inUse).toBe(1);
    expect(by('job/using')).toBeUndefined();
    expect(by('job/done')).toMatchObject({ kind: 'worktree', safe: true, ignored: ['node_modules'] });
    expect(by('job/merged')).toMatchObject({ safe: true, detail: 'Its pull request was merged' });
    expect(by('job/work')).toMatchObject({ safe: false, detail: '1 commit that never landed and 1 uncommitted file' });
    expect(by('job/dirty')).toMatchObject({ safe: false });
    expect(scan.items.filter((item) => item.kind === 'branch').map((item) => item.branch)).toEqual(['old-landed']);
  });

  it('marks what was used in the last day, so an empty worktree somebody just made is not offered as spare', async () => {
    const fresh = await worktree('fresh');
    const old = await worktree('old');
    git(root, 'branch', 'fresh-branch');
    git(root, 'branch', 'old-branch');
    const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const admin = git(old, 'rev-parse', '--path-format=absolute', '--git-dir');
    for (const file of [path.join(admin, 'HEAD'), path.join(admin, 'index'), path.join(admin, 'logs', 'HEAD'), path.join(root, '.git', 'logs', 'refs', 'heads', 'old-branch')]) await fs.utimes(file, past, past);
    const scan = await leftovers().scan(root);
    const by = (name: string) => scan.items.find((item) => item.branch === name);
    expect([by('job/fresh'), by('fresh-branch')]).toMatchObject([{ safe: true, recent: true, path: fresh }, { safe: true, recent: true }]);
    for (const name of ['job/old', 'old-branch']) expect(by(name)?.recent, name).toBeUndefined();
  });

  it('removes only what was picked and keeps a way back for anything unique', async () => {
    const done = await worktree('done');
    const work = await worktree('work');
    await commit(work, 'w.txt', 'w\n');
    await write(work, 'loose.txt', 'loose\n');
    const other = await worktree('other');
    await commit(other, 'o.txt', 'o\n');
    const trash = vi.fn(async (dir: string) => { await fs.rm(dir, { recursive: true }); });
    const service = leftovers({ trash });
    const scan = await service.scan(root);
    const pick = (name: string) => scan.items.find((item) => item.branch === name)!.id;

    const results = await service.remove(scan.id, [pick('job/done'), pick('job/work')]);

    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect([await there(done), await there(work), await there(other)]).toEqual([false, false, true]);
    expect(trash).toHaveBeenCalledOnce();
    expect(kept).toHaveLength(1);
    expect(git(root, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['job/other', 'main']);
    await restoreBranch(kept[0]!);
    expect(git(root, 'show', 'job/work:loose.txt')).toBe('loose');
  });

  it('keeps a way back to commits that only landed as a squash, and none for a removal that never started', async () => {
    const squashed = await worktree('squashed');
    const sha = await commit(squashed, 's.txt', 's\n');
    git(root, 'merge', '--squash', '-q', 'job/squashed');
    git(root, 'commit', '-qm', 'Squashed');
    await worktree('merged');
    const stuck = await worktree('stuck');
    await commit(stuck, 'x.txt', 'x\n');
    const service = leftovers();
    const scan = await service.scan(root);
    const pick = (name: string) => scan.items.find((item) => item.branch === name)!;
    expect([pick('job/squashed').safe, pick('job/merged').safe, pick('job/stuck').safe]).toEqual([true, true, false]);
    git(root, 'worktree', 'lock', stuck);
    const results = await service.remove(scan.id, [pick('job/squashed').id, pick('job/merged').id, pick('job/stuck').id]);
    expect(results.map((result) => result.ok)).toEqual([true, true, false]);
    expect(kept.map((point) => [point.branch, point.sha])).toEqual([['job/squashed', sha]]);
    expect(git(root, 'for-each-ref', '--format=%(objectname)', 'refs/vocs-code/')).toBe(sha);
  });

  it('keeps the way back when a removal stopped halfway, and finishes it the next time', async () => {
    const dir = await worktree('partly');
    await commit(dir, 'p.txt', 'p\n');
    await write(dir, 'draft.txt', 'draft\n');
    let tries = 0;
    const service = leftovers({ trash: async (folder) => {
      if (++tries > 1) return fs.rm(folder, { recursive: true });
      await fs.rm(path.join(folder, 'draft.txt'));
      throw new Error('The Recycle Bin is full.');
    } });
    const scan = await service.scan(root);
    expect(await service.remove(scan.id, scan.items.map((item) => item.id))).toMatchObject([{ ok: false }]);
    expect(kept).toHaveLength(1);
    const next = await service.scan(root);
    expect(next.items).toMatchObject([{ branch: 'job/partly', safe: true, detail: expect.stringContaining('cut short') }]);
    expect(await service.remove(next.id, [next.items[0]!.id])).toMatchObject([{ ok: true }]);
    expect(await listWorktrees(root)).toEqual([]);
    expect((await fs.readdir(path.dirname(dir))).filter((name) => name.startsWith('.vocs-removing-'))).toEqual([]);
    expect(kept).toHaveLength(1);
    expect(git(root, 'show', `${await restoreBranch(kept[0]!)}:draft.txt`)).toBe('draft');
  });

  it.each(['checked', 'unlucky'])('keeps the way back when a removal finished but its tidying did not, for a folder called %s', async (name) => {
    const dir = await worktree(name);
    await write(dir, 'draft.txt', 'draft\n');
    const service = leftovers({ trash: async (folder) => {
      await fs.rm(folder, { recursive: true });
      // Something in the holding place that can't be removed as a file.
      const marker = path.join(path.dirname(folder), '.vocs-checked');
      await fs.rm(marker);
      await fs.mkdir(marker);
    } });
    const scan = await service.scan(root);
    expect(scan.items).toMatchObject([{ safe: false }]);
    expect(await service.remove(scan.id, [scan.items[0]!.id])).toMatchObject([{ ok: true }]);
    expect(await there(dir)).toBe(false);
    expect(git(root, 'show', `${await restoreBranch(kept[0]!)}:draft.txt`)).toBe('draft');
  });

  it('checks again at removal: a session that started, or a file that appeared, keeps the folder', async () => {
    const dir = await worktree('raced');
    const taken = await worktree('taken');
    let folders: string[] = [];
    const service = leftovers({ inUse: async () => ({ folders, branches: [] }) });
    const scan = await service.scan(root);
    await write(dir, 'late.txt', 'late\n');
    folders = [taken];
    const results = await service.remove(scan.id, scan.items.map((item) => item.id));
    expect(results.every((result) => !result.ok)).toBe(true);
    expect([await there(path.join(dir, 'late.txt')), await there(taken)]).toEqual([true, true]);
    await expect(service.remove('nope', [])).rejects.toThrow('out of date');
  });
});
