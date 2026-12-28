/**
 * Git facts and the few destructive steps behind job cleanup and leftovers. Nothing here decides
 * that work is finished; callers do, and every removal is checked again right before it happens.
 */
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { RESTORE_DAYS, type BotHeld, type BotRestorePoint } from '../../shared/bots';
import { git, gitRoot, gitBin, logGit, BASE_BRANCHES } from '../git/exec';
import { spawnTool } from '../harness/spawn';
import { runCapture } from '../runtime';
import { errorMessage } from '../util/async';
import { diskFs as fs, onDisk } from '../util/disk-fs';
import { writeText } from '../util/fs';
import { isWithin, pathKey, samePath } from '../util/paths';
import { alone, removeAll, type RemoveTreeOptions } from '../util/remove-tree';

/** Something already gone reads as nothing; any other failure is still a failure. */
export function absent(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
}

/** What kept something from being removed, for whoever has to say what can be done about it. */
export class Held extends Error {
  constructor(readonly why: BotHeld, message: string, /** The file or folder it is about. */ readonly file?: string) { super(message); }
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const RESTORE_REFS = 'refs/vocs-code/restore/';
export const expiry = (now: number): number => now + RESTORE_DAYS * DAY_MS;
/** A folder on its way out sits here, so an interrupted removal is recognisable. */
const REMOVING = '.vocs-removing-';
/** More than this in files Git has never seen is not copied into a restore point. */
const MAX_SNAPSHOT_BYTES = 200 * 1024 * 1024;

export interface WorktreeEntry {
  path: string;
  head: string;
  branch?: string;
  locked: boolean;
}

/** The main checkout first, then every worktree registered with it; null when Git could not list them. */
async function listCheckouts(root: string): Promise<WorktreeEntry[] | null> {
  const listed = await git(root, ['worktree', 'list', '--porcelain', '-z']);
  if (listed.code !== 0 || listed.truncated) return null;
  return listed.stdout.split('\0\0').filter(Boolean).map((record): WorktreeEntry => {
    const fields = record.split('\0').filter(Boolean);
    const field = (name: string) => fields.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
    const branch = field('branch')?.replace(/^refs\/heads\//, '');
    return {
      path: path.resolve(field('worktree') ?? ''), head: field('HEAD') ?? '', ...(branch ? { branch } : {}),
      locked: fields.some((line) => line === 'locked' || line.startsWith('locked '))
    };
  });
}

/** Every registered worktree but the main checkout; null when Git could not list them. */
export async function listWorktrees(root: string): Promise<WorktreeEntry[] | null> {
  return (await listCheckouts(root))?.slice(1) ?? null;
}

/** The branch work starts from and lands on: the freshest view of the remote's, or the local one. */
export async function projectBase(root: string, wanted?: string, refresh = false): Promise<{ name: string; ref: string; sha: string } | null> {
  const remote = (await git(root, ['remote'])).stdout.split(/\r?\n/).includes('origin');
  const has = async (ref: string) => {
    const found = await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return found.code === 0 ? found.stdout.trim() : undefined;
  };
  for (const name of wanted ? [wanted] : BASE_BRANCHES) {
    // Offline, or no access: the last fetched commit still beats a stale local branch.
    if (remote && refresh) await git(root, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`], 30_000);
    const tracked = remote ? await has(`refs/remotes/origin/${name}`) : undefined;
    if (tracked) return { name, ref: `origin/${name}`, sha: tracked };
    const local = await has(`refs/heads/${name}`);
    if (local) return { name, ref: name, sha: local };
  }
  if (wanted) return null;
  const head = await has('HEAD');
  return head ? { name: 'HEAD', ref: 'HEAD', sha: head } : null;
}

export async function isAncestor(root: string, commit: string, of: string): Promise<boolean> {
  return (await git(root, ['merge-base', '--is-ancestor', commit, of])).code === 0;
}

/** Git before 2.39 can only compare patches with their spaces left out. */
let exact: Promise<boolean> | undefined;

/** Runs `producer | git patch-id`, which can be far larger than a captured command allows. */
async function patchIds(root: string, producer: string[], timeoutMs: number): Promise<Set<string> | null> {
  const mode = await (exact ??= git(root, ['patch-id', '--verbatim']).then(({ code }) => code === 0)) ? '--verbatim' : '--stable';
  return new Promise((resolve) => {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
    const from = spawnTool(gitBin(), producer, { cwd: root, env });
    const to = spawnTool(gitBin(), ['patch-id', mode], { cwd: root, env });
    const ids = new Set<string>();
    let rest = '';
    let failed = false;
    const stop = () => { failed = true; from.kill(); to.kill(); };
    const timer = setTimeout(stop, timeoutMs);
    if (!from.stdout || !to.stdin || !to.stdout) { stop(); clearTimeout(timer); resolve(null); return; }
    from.stderr?.resume();
    to.stderr?.resume();
    from.on('error', stop);
    to.on('error', stop);
    from.on('exit', (code) => { if (code !== 0) stop(); });
    to.stdin.on('error', stop);
    from.stdout.pipe(to.stdin);
    to.stdout.on('data', (chunk: Buffer) => {
      const lines = (rest + chunk.toString('utf8')).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) ids.add(line.slice(0, line.indexOf(' ')));
    });
    to.on('close', () => { clearTimeout(timer); resolve(failed ? null : ids); });
  });
}

const PATCH = ['-p', '--no-ext-diff', '--no-textconv', '--full-index'];

/** The changes recently landed on a base, so a squash of a branch can be recognised by content. */
export class LandedChanges {
  private readonly bases = new Map<string, Promise<Set<string> | null>>();

  constructor(private readonly root: string) {}

  private landed(base: string): Promise<Set<string> | null> {
    let ids = this.bases.get(base);
    if (!ids) this.bases.set(base, ids = patchIds(this.root, ['log', ...PATCH, '--no-merges', '-n', '900', '--format=commit %H', base], 45_000));
    return ids;
  }

  /** Whether everything on `head` is already in `base`: as commits, or as the same change squashed. */
  async contains(head: string, base: string): Promise<boolean> {
    if (await isAncestor(this.root, head, base)) return true;
    const fork = await git(this.root, ['merge-base', base, head]);
    const from = fork.stdout.trim();
    if (fork.code !== 0 || !from) return false;
    const [landed, whole] = await Promise.all([this.landed(base), patchIds(this.root, ['diff', ...PATCH.slice(1), from, head], 20_000)]);
    if (!landed || !whole) return false;
    // No difference at all: the branch undid itself, or only merged the base.
    if (!whole.size) return true;
    // A patch id can miss what changed inside a binary file; only matching commits prove those.
    const files = await git(this.root, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', from, head]);
    if (files.code !== 0 || files.truncated || files.stdout.split('\0').some((line) => line.startsWith('-\t-\t'))) return false;
    if ([...whole].every((id) => landed.has(id))) return true;
    const each = await patchIds(this.root, ['log', ...PATCH, '--format=commit %H', `${from}..${head}`], 20_000);
    return !!each?.size && [...each].every((id) => landed.has(id));
  }
}

export interface CheckoutState {
  /** Files with changes that are in no commit. Null when Git could not say. */
  changed: string[] | null;
  /** Ignored entries, such as node_modules. */
  ignored: string[];
  /** A rebase, merge or similar is unfinished. */
  midOperation: boolean;
}

/** Files Git was told not to look at, one letter and a name each; a big repository lists more than a captured command allows. */
function flaggedFiles(cwd: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    const child = spawnTool(gitBin(), ['ls-files', '-v', '-z'], { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    const timer = setTimeout(() => child.kill(), 60_000);
    const found: string[] = [];
    let rest = '';
    child.stderr?.resume();
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\0');
      rest = lines.pop() ?? '';
      // `S` skips it for good; a small letter takes it for unchanged.
      for (const line of lines) if (/^(?:S|[a-z]) /.test(line)) found.push(line.slice(2));
    });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? found : null); });
  });
}

type GitCommand = (args: string[], input?: string) => Promise<string>;

/** Files Git was told not to look at: the ones that are there, and the ones a sparse checkout leaves out, which is no change. Null when Git could not say. */
async function hiddenFiles(cwd: string): Promise<{ there: string[]; absent: string[] } | null> {
  const flagged = await flaggedFiles(cwd);
  if (!flagged) return null;
  const present = new Set((await Promise.all(flagged.map(async (name) => await onDisk(path.join(cwd, name)) ? [name] : []))).flat());
  return { there: [...present], absent: flagged.filter((name) => !present.has(name)) };
}

/** Stages files whatever Git was told about them. */
async function addHidden(command: GitCommand, index: string, names: readonly string[]): Promise<void> {
  if (!names.length) return;
  const list = `${index}.files`;
  await writeText(list, names.join('\0'));
  await command(['--literal-pathspecs', '-c', 'core.sparseCheckout=false', 'add', `--pathspec-from-file=${list}`, '--pathspec-file-nul']);
}

/** Edits in files Git was told not to look at. `git status` says nothing about them. Null when Git could not say. */
async function hiddenEdits(cwd: string): Promise<string[] | null> {
  const hidden = await hiddenFiles(cwd);
  if (!hidden?.there.length) return hidden && [];
  try {
    return await withOwnIndex(async (command, index) => {
      await command(['read-tree', 'HEAD']);
      await addHidden(command, index, hidden.there);
      return (await command(['diff-index', '--cached', '--name-only', '--no-renames', '-z', 'HEAD'])).split('\0').filter(Boolean);
    }, cwd);
  } catch (error) {
    logGit('warn', `could not look at the hidden files in ${cwd}: ${errorMessage(error)}`);
    return null;
  }
}

export async function checkoutState(cwd: string): Promise<CheckoutState> {
  const [hidden, status, admin] = await Promise.all([
    hiddenEdits(cwd),
    git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'], 60_000),
    git(cwd, ['rev-parse', '--path-format=absolute', '--git-dir'])
  ]);
  const changed: string[] = [];
  const ignored: string[] = [];
  if (!hidden || status.code !== 0 || status.truncated || status.timedOut || admin.code !== 0) return { changed: null, ignored, midOperation: false };
  let unmerged = false;
  const records = status.stdout.split('\0').filter(Boolean);
  for (let record = records.shift(); record; record = records.shift()) {
    const code = record.slice(0, 2);
    if (/^(?:DD|AA|.U|U.)$/.test(code)) unmerged = true;
    if (code === '!!') ignored.push(record.slice(3));
    else {
      changed.push(record.slice(3));
      if (/[RC]/.test(code)) records.shift(); // The old name follows as its own record.
    }
  }
  const names = await fs.readdir(admin.stdout.trim()).catch(absent) ?? [];
  const midOperation = unmerged || names.some((name) => ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'].includes(name));
  return { changed: [...new Set([...changed, ...hidden])], ignored, midOperation };
}

/** Runs Git against an index of its own, leaving the checkout's staging area alone. */
async function withOwnIndex<T>(run: (command: GitCommand, index: string) => Promise<T>, cwd: string): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-snapshot-'));
  const identity = { GIT_AUTHOR_NAME: 'Vocs Code', GIT_AUTHOR_EMAIL: 'vocs-code@localhost', GIT_COMMITTER_NAME: 'Vocs Code', GIT_COMMITTER_EMAIL: 'vocs-code@localhost' };
  try {
    return await run(async (args, input) => {
      const out = await runCapture(gitBin(), args, { cwd, timeoutMs: 60_000, ...(input === undefined ? {} : { input }), env: { ...process.env, ...identity, GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: path.join(dir, 'index') } });
      if (out.code !== 0 || out.truncated) throw new Error('Could not save the uncommitted files.');
      return out.stdout.trim();
    }, path.join(dir, 'index'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** The uncommitted files as a Git tree. `staged` is a second one, only when a file was staged and then changed again. */
interface Snapshot {
  files: string;
  staged?: string;
}

async function snapshot(cwd: string, head: string): Promise<Snapshot> {
  const hidden = await hiddenFiles(cwd);
  if (!hidden) throw new Error('Could not save the uncommitted files.');
  const files = await withOwnIndex(async (command, own) => {
    await command(['read-tree', head]);
    // Also outside what a sparse checkout shows, but the files it leaves out are not deleted ones.
    if (hidden.absent.length) await command(['update-index', '--skip-worktree', '-z', '--stdin'], hidden.absent.join('\0'));
    await command(['-c', 'core.sparseCheckout=false', 'add', '--all']);
    await addHidden(command, own, hidden.there);
    return command(['write-tree']);
  }, cwd);
  const index = (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).stdout.trim();
  if (!index || !await onDisk(index)) return { files };
  const staged = await withOwnIndex(async (command, copy) => {
    await fs.copyFile(index, copy);
    return command(['write-tree']);
  }, cwd);
  const changed = async (from: string, to: string) => new Set((await git(cwd, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to])).stdout.split('\0').filter(Boolean));
  const [added, since] = await Promise.all([changed(`${head}^{tree}`, staged), changed(staged, files)]);
  return [...added].some((name) => since.has(name)) ? { files, staged } : { files };
}

const nameOf = ({ files, staged }: Snapshot): string => staged ? `${files}+${staged}` : files;

/**
 * Keeps a commit, and any uncommitted files on top of it, reachable after its branch is gone.
 * Ignored files are not part of it.
 */
export async function saveRestorePoint(input: { root: string; head: string; branch: string; label: string; jobId?: string; checkout?: string; changed?: readonly string[]; landed?: boolean; now?: number }): Promise<{ point: BotRestorePoint; tree?: string }> {
  const { root, head, branch, label, jobId, checkout, changed = [], landed, now = Date.now() } = input;
  const id = `rp_${randomBytes(5).toString('hex')}`;
  let sha = head;
  let tree: string | undefined;
  if (checkout && changed.length) {
    if (changed.some((name) => name.endsWith('/'))) throw new Held('repo', 'Another repository lives inside it. Move it out first.');
    let bytes = 0;
    for (const name of changed) bytes += (await fs.lstat(path.join(checkout, name)).catch(absent))?.size ?? 0;
    if (bytes > MAX_SNAPSHOT_BYTES) throw new Held('large', 'Its uncommitted files are too large to keep a copy of. Commit or remove them first.');
    const { files, staged } = await snapshot(checkout, head);
    tree = nameOf({ files, ...(staged ? { staged } : {}) });
    sha = await withOwnIndex(async (command) => {
      const before = staged ? await command(['commit-tree', staged, '-p', head, '-m', `What was staged in ${label}, from before it was changed again`]) : undefined;
      return command(['commit-tree', files, '-p', head, ...(before ? ['-p', before] : []), '-m', `Uncommitted files when Vocs Code cleaned up ${label}`, ...(before ? ['-m', 'What was staged before that is in the second parent.'] : [])]);
    }, checkout);
  }
  const ref = `${RESTORE_REFS}${id}`;
  const saved = await git(root, ['update-ref', ref, sha, '']);
  if (saved.code !== 0 || (await git(root, ['rev-parse', '--verify', '--quiet', ref])).stdout.trim() !== sha) throw new Error('Could not save a restore point.');
  return { point: { id, ...(jobId ? { jobId } : {}), root, ref, sha, branch, uncommitted: !!tree, ...(landed ? { landed } : {}), label, at: now, expiresAt: expiry(now) }, ...(tree ? { tree } : {}) };
}

export async function dropRestorePoint(point: Pick<BotRestorePoint, 'root' | 'ref'>): Promise<void> {
  if (point.ref.startsWith(RESTORE_REFS)) await git(point.root, ['update-ref', '-d', point.ref]);
}

/** Brings a cleaned-up branch back under its old name, or the next free one. */
export async function restoreBranch(point: BotRestorePoint): Promise<string> {
  const taken = async (name: string) => (await git(point.root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).code === 0;
  let name = point.branch;
  for (let n = 2; await taken(name); n++) name = `${point.branch}-${n}`;
  const created = await git(point.root, ['branch', '--no-track', name, point.sha]);
  if (created.code !== 0) throw new Error('The saved work could not be brought back as a branch.');
  await dropRestorePoint(point);
  return name;
}

/** Junctions and symlinks go first and only as links, so deleting the folder cannot reach what they point at. */
async function unlinkLinks(dir: string, { progress, signal }: RemoveTreeOptions): Promise<void> {
  const pending = [dir];
  while (pending.length) {
    signal?.throwIfAborted();
    // Also after one failed, the others are waited for: nothing may still be at work here once this returns.
    const looked = await Promise.allSettled(pending.splice(0, 32).map(async (folder) => {
      const entries = await fs.readdir(folder, { withFileTypes: true });
      progress?.();
      for (const entry of entries) {
        signal?.throwIfAborted();
        const target = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) await fs.unlink(target);
        else if (entry.isDirectory()) pending.push(target);
      }
    }));
    for (const one of looked) if (one.status === 'rejected') throw one.reason;
  }
}

/** An empty holding folder left behind is untidy, not a failed removal. */
async function dropEmpty(dir: string): Promise<void> {
  try { await fs.rmdir(dir); } catch (error) { logGit('debug', `could not remove ${dir}: ${errorMessage(error)}`); }
}

/** The folder is gone by now, so what is left of its holding place is only untidy. */
async function dropHolding(dir: string): Promise<void> {
  try { await fs.rm(path.join(dir, CHECKED), { force: true }); } catch (error) { logGit('debug', `could not remove ${dir}: ${errorMessage(error)}`); }
  await dropEmpty(dir);
}

/** A process that was just told to stop can hold its folder a moment longer. */
const LET_GO_MS = [200, 600, 1500];

/** Left beside a folder once it was checked in its holding place. Only then does its deletion start. */
const CHECKED = '.vocs-checked';
const isHeld = (location: string): boolean => path.basename(path.dirname(location)).startsWith(REMOVING);
const isChecked = async (location: string): Promise<boolean> => (await fs.lstat(path.join(path.dirname(location), CHECKED)).catch(absent))?.isFile() === true;

/** An earlier removal was cut short while deleting this folder: all it held had been looked at, and saved if it mattered. */
export const isHalfRemoved = async (location: string): Promise<boolean> => isHeld(location) && await isChecked(location);

/** The deletion had started, so the folder is no longer whole. */
export class RemovalCutShort extends Held {}

function cutShort(error: unknown): RemovalCutShort {
  const { code, path: file } = error as NodeJS.ErrnoException;
  return file && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')
    ? new RemovalCutShort('open', `It was only partly removed: Something still has ${file} open. Close it, or restart Vocs Code, and try again.`, file)
    : new RemovalCutShort('other', `It was only partly removed: ${errorMessage(error)}`);
}

/** Only a folder that was checked in its holding place gets here. */
async function deleteChecked(staged: string, options: RemoveTreeOptions, dispose?: (dir: string) => Promise<void>): Promise<void> {
  try {
    await alone(staged, options, async () => {
      await unlinkLinks(staged, options);
      if (dispose) await dispose(staged);
      else await removeAll(staged, options);
      if (await onDisk(staged)) throw new Error('Some files in the worktree could not be deleted.');
    });
  } catch (error) {
    throw cutShort(error);
  }
}

/**
 * Finishes a deletion that was cut short after Git had forgotten the folder: with its `.git` file gone,
 * any `git worktree prune` in the project drops it. Anything else that is there stays.
 */
export async function finishRemoval(root: string, location: string, options: RemoveTreeOptions = {}): Promise<void> {
  if (!await isHalfRemoved(location)) return;
  const entries = await listWorktrees(root);
  if (!entries) throw new Error('Git could not list this project’s worktrees.');
  if (entries.some((entry) => isWithin(location, entry.path, { allowRoot: true }))) return;
  const stat = await fs.lstat(location).catch(absent);
  if (stat && !stat.isDirectory()) throw new Error('The worktree path is a link, not a folder.');
  if (stat) await deleteChecked(location, options);
  await dropHolding(path.dirname(location));
}

/**
 * Deletes one registered worktree folder and its registration; the branch stays. The folder is moved
 * aside first, which Windows refuses while anything still has it open, so a folder in use is left whole.
 */
export async function removeCheckout(root: string, target: string, expect: RemoveTreeOptions & {
  head: string;
  /** The uncommitted files that were saved, by the name saving them returned. Without it there must be none. */
  tree?: string;
  dispose?: (dir: string) => Promise<void>;
  /** Told where the folder is about to be moved, before it is. */
  moving?: (dir: string) => Promise<unknown>;
}): Promise<void> {
  const main = await gitRoot(root);
  const entries = await listWorktrees(root) ?? [];
  const entry = entries.find((candidate) => samePath(candidate.path, target));
  if (!main || !entry) throw new Error('Git no longer lists this worktree.');
  if (entry.locked) throw new Held('locked', 'The worktree is locked.');
  if (isWithin(target, main, { allowRoot: true }) || entries.some((other) => other !== entry && isWithin(target, other.path, { allowRoot: true }))) {
    throw new Held('nested', 'Another checkout lives inside this folder.');
  }
  let staged = entry.path;
  if (await onDisk(entry.path)) {
    const stat = await fs.lstat(entry.path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The worktree path is a link, not a folder.');
    if (!await isHalfRemoved(entry.path)) {
      if (entry.head !== expect.head) throw new Held('changed', 'The worktree has newer commits than the ones that were checked.');
      const unchanged = async (place: string): Promise<boolean> => {
        const [state, tip] = await Promise.all([checkoutState(place), git(place, ['rev-parse', 'HEAD'])]);
        if (!state.changed) throw new Held('git', 'Git could not check the worktree for uncommitted files.');
        return tip.stdout.trim() === expect.head && (expect.tree ? nameOf(await snapshot(place, expect.head)) === expect.tree : !state.changed.length);
      };
      if (isHeld(entry.path)) {
        if (!await unchanged(entry.path)) throw new Held('changed', `It changed while it was being removed. It is in ${entry.path} now.`);
      } else {
        if (!await unchanged(entry.path)) throw new Held('changed', 'The worktree has uncommitted files.');
        const parent = await fs.mkdtemp(path.join(path.dirname(entry.path), REMOVING));
        staged = path.join(parent, path.basename(entry.path));
        await expect.moving?.(staged);
        for (const wait of [...LET_GO_MS, undefined]) {
          if (expect.signal?.aborted) await dropEmpty(parent);
          expect.signal?.throwIfAborted();
          const moved = await git(root, ['worktree', 'move', '--', entry.path, staged], 60_000);
          if (moved.code === 0) break;
          const submodules = /submodule/i.test(moved.stderr);
          if (wait === undefined || submodules) {
            await dropEmpty(parent);
            throw submodules ? new Held('submodules', 'It contains submodules, which Git will not move or remove.', entry.path) : new Held('open', 'A program still has a file open in this worktree. Close it and try again.');
          }
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        expect.signal?.throwIfAborted();
        // Somebody may have written to it since the check. From here on nothing has it open under its old name.
        if (!await unchanged(staged)) {
          const back = await git(root, ['worktree', 'move', '--', staged, entry.path], 60_000);
          if (back.code === 0) await dropEmpty(parent);
          throw new Held('changed', `It changed while it was being removed, so nothing was deleted.${back.code === 0 ? '' : ` It is in ${staged} now.`}`);
        }
      }
      expect.signal?.throwIfAborted();
      await writeText(path.join(path.dirname(staged), CHECKED), '');
    }
    await deleteChecked(staged, expect, expect.dispose);
  }
  // The folder is gone, so what was saved of it has to stay.
  if (expect.signal?.aborted) throw new RemovalCutShort('other', 'Git still lists the worktree.');
  const unregistered = await git(root, ['worktree', 'remove', '--force', '--', staged], 60_000);
  if (unregistered.code !== 0 && (await listWorktrees(root))?.some((candidate) => samePath(candidate.path, staged))) throw new RemovalCutShort('other', 'Git kept the worktree registration.');
  if (isHeld(staged)) await dropHolding(path.dirname(staged));
}

/** Deletes a local branch only while it still points at the commit that was checked. */
export async function deleteBranch(root: string, branch: string, head: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  if ((await git(root, ['show-ref', '--verify', '--quiet', ref])).code !== 0) return;
  // Git's own delete doesn't take the commit it must still be at; this one does, but doesn't look for checkouts.
  const checkouts = await listCheckouts(root);
  if (!checkouts || checkouts.some((entry) => entry.branch === branch)) throw new Held('branch', `Branch ${branch} is still in use.`);
  const removed = await git(root, ['update-ref', '-d', ref, head]);
  if (removed.code !== 0) throw new Held('changed', `Branch ${branch} has newer commits than the ones that were checked.`);
  await git(root, ['config', '--local', '--remove-section', `branch.${branch}`]);
}

/** The worktree a branch is checked out in, wherever it was moved to. */
export async function worktreeOf(root: string, branch: string): Promise<WorktreeEntry | undefined> {
  return (await listWorktrees(root))?.find((entry) => entry.branch === branch);
}

/** The bookkeeping folder Git made for a worktree. */
async function adminDir(location: string): Promise<string | undefined> {
  const pointer = await fs.readFile(path.join(location, '.git'), 'utf8').catch(absent) ?? '';
  const admin = /^gitdir: (.+)$/m.exec(pointer)?.[1]?.trim();
  return admin && path.resolve(location, admin);
}

/** When Git registered this worktree. */
export async function registeredAt(location: string): Promise<number | undefined> {
  const admin = await adminDir(location);
  const stat = admin ? await fs.stat(admin).catch(absent) : undefined;
  return stat ? stat.birthtimeMs || stat.mtimeMs : undefined;
}

async function newest(files: readonly string[]): Promise<number> {
  return Math.max(0, ...await Promise.all(files.map(async (file) => (await fs.stat(file).catch(absent))?.mtimeMs ?? 0)));
}

/** When something last happened in a worktree: it was made, committed in, or its staging area changed. */
export async function lastUsedAt(location: string): Promise<number> {
  const admin = await adminDir(location);
  return admin ? newest(['HEAD', 'index', path.join('logs', 'HEAD')].map((name) => path.join(admin, name))) : 0;
}

/** When a branch last moved, or was made, by Git's own log of it. */
export async function branchMovedAt(root: string, branch: string): Promise<number> {
  const common = (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
  return common ? newest([path.join(common, 'logs', 'refs', 'heads', branch)]) : 0;
}

export const worktreeKey = pathKey;
