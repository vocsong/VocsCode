/** Worktrees and branches nothing accounts for any more: what each still holds, and their removal. */
import { randomUUID } from 'node:crypto';
import type { BotRestorePoint, Leftover, LeftoverResult, LeftoverScan } from '../../shared/bots';
import { git, gitRoot } from '../git/exec';
import { errorMessage } from '../util/async';
import { onDisk } from '../util/disk-fs';
import { Steps } from './steps';
import { branchMovedAt, checkoutState, deleteBranch, isAncestor, isHalfRemoved, LandedChanges, lastUsedAt, listWorktrees, projectBase, RemovalCutShort, removeCheckout, saveRestorePoint, worktreeKey } from './worktrees';

const SCAN_TTL_MS = 30 * 60_000;
const RECENT_MS = 24 * 60 * 60_000;
const AT_ONCE = 4;
const PROTECTED = new Set(['develop', 'main', 'master']);

/** Head commits of merged pull requests by branch, or null when GitHub could not be asked. */
export type MergedHeads = (root: string) => Promise<ReadonlyMap<string, ReadonlySet<string>> | null>;

export interface LeftoverDeps {
  /** Folders and branches a live session or an open job still uses. */
  inUse: () => Promise<{ folders: readonly string[]; branches: readonly string[] }>;
  mergedHeads: MergedHeads;
  trash?: (dir: string) => Promise<void>;
  keep: (point: BotRestorePoint) => Promise<void>;
  /** Nothing was removed after all, so there is nothing to bring back. */
  unkeep: (point: BotRestorePoint) => Promise<void>;
  /** How long a removal may go without getting anywhere before the next one gets its turn. */
  stuckMs: number;
}

async function eachLimited<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  const queue = [...items.entries()];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) out[entry[0]] = await run(entry[1]);
  }));
  return out;
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

export class Leftovers {
  private readonly scans = new Map<string, { scan: LeftoverScan; at: number }>();

  constructor(private readonly deps: LeftoverDeps) {}

  /** Reads only. `safe` means Git or GitHub proved that nothing in it is unique. */
  async scan(projectRoot: string): Promise<LeftoverScan> {
    const id = randomUUID();
    const root = await gitRoot(projectRoot);
    const empty = (problem: string): LeftoverScan => ({ id, root: projectRoot, items: [], inUse: 0, problem });
    if (!root) return empty('This folder has no Git repository.');
    const [entries, base, merged, refs] = await Promise.all([
      listWorktrees(root), projectBase(root, undefined, true), this.deps.mergedHeads(root),
      git(root, ['for-each-ref', 'refs/heads', '--format=%(refname:short)%00%(objectname)%00%(committerdate:unix)'])
    ]);
    if (!entries || !base || refs.code !== 0) return empty('Git could not list this project’s worktrees.');
    const using = await this.deps.inUse();
    const folders = new Set(using.folders.map((folder) => worktreeKey(folder)));
    const branches = new Set(using.branches);
    const tips = new Map(refs.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [name = '', head = '', at = '0'] = line.split('\0');
      return [name, { head, at: Number(at) * 1000 }] as const;
    }));
    const landed = new LandedChanges(root);
    const proof = async (head: string, branch?: string): Promise<string | undefined> => {
      if (branch && merged?.get(branch)?.has(head)) return 'Its pull request was merged';
      return await landed.contains(head, base.sha) ? `Everything in it is already in ${base.name}` : undefined;
    };
    const free = entries.filter((entry) => !folders.has(worktreeKey(entry.path)));
    const worktrees = await eachLimited(free, async (entry): Promise<Leftover> => {
      const { branch, head } = entry;
      const item: Leftover = { id: randomUUID(), root, kind: 'worktree', path: entry.path, ...(branch ? { branch } : {}), head, safe: false, detail: '' };
      const commitAt = branch ? tips.get(branch)?.at : Number((await git(root, ['show', '-s', '--format=%ct', head])).stdout.trim()) * 1000;
      if (commitAt) item.lastCommitAt = commitAt;
      if (entry.locked) return { ...item, detail: 'Locked in Git', blocked: 'Someone locked this worktree.' };
      if (await isHalfRemoved(entry.path)) return { ...item, safe: true, detail: 'Its removal was cut short. What it held is kept.' };
      if (!(await onDisk(entry.path))) {
        const why = await proof(head, branch);
        return { ...item, safe: !!why, detail: why ? `The folder is gone. ${why}` : 'The folder is gone, but its branch has work that never landed' };
      }
      if (Date.now() - await lastUsedAt(entry.path) < RECENT_MS) item.recent = true;
      const [state, why] = await Promise.all([checkoutState(entry.path), proof(head, branch)]);
      if (state.ignored.length) item.ignored = state.ignored.map((name) => name.replace(/\/$/, '')).slice(0, 12);
      if (!state.changed) return { ...item, detail: 'Git could not read it', blocked: 'Git could not check this folder.' };
      if (state.midOperation) return { ...item, detail: 'A rebase or merge is unfinished', blocked: 'Finish or abort the Git operation first.' };
      const files = state.changed.length ? `${count(state.changed.length, 'uncommitted file')}` : '';
      if (why) return { ...item, safe: !files, detail: files ? `${why}, but it has ${files}` : why };
      const ahead = Number((await git(root, ['rev-list', '--count', `${base.sha}..${head}`])).stdout.trim()) || 0;
      return { ...item, detail: [count(ahead, 'commit') + ' that never landed', files].filter(Boolean).join(' and ') };
    });
    const held = new Set(entries.flatMap((entry) => entry.branch ?? []));
    const current = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
    const loose = [...tips].filter(([name]) => !held.has(name) && !branches.has(name) && !PROTECTED.has(name) && name !== base.name && name !== current);
    // Branches are listed only once they are proven to be spare: one with its own work is just a branch.
    const spare = (await eachLimited(loose, async ([name, tip]): Promise<Leftover | undefined> => {
      const why = await proof(tip.head, name);
      if (!why) return;
      const recent = Date.now() - await branchMovedAt(root, name) < RECENT_MS;
      return { id: randomUUID(), root, kind: 'branch', branch: name, head: tip.head, safe: true, detail: why, lastCommitAt: tip.at, ...(recent ? { recent } : {}) };
    })).filter((item) => item !== undefined);
    const scan: LeftoverScan = { id, root, items: [...worktrees, ...spare], inUse: entries.length - free.length };
    for (const [key, old] of this.scans) if (Date.now() - old.at > SCAN_TTL_MS) this.scans.delete(key);
    this.scans.set(id, { scan, at: Date.now() });
    return scan;
  }

  /** Removes what the user picked from one scan. Each is checked again, and keeps a restore point if it held anything. */
  async remove(scanId: string, ids: readonly string[], progress?: (result: LeftoverResult) => void): Promise<LeftoverResult[]> {
    const held = this.scans.get(scanId);
    if (!held || Date.now() - held.at > SCAN_TTL_MS) throw new Error('This list is out of date. Scan again.');
    const picked = held.scan.items.filter((item) => ids.includes(item.id));
    if (picked.length !== new Set(ids).size) throw new Error('This list is out of date. Scan again.');
    const results: LeftoverResult[] = [];
    // One at a time: Git takes a lock on the shared repository for each.
    for (const item of picked) {
      let result: LeftoverResult;
      try {
        if (item.blocked) throw new Error(item.blocked);
        const using = await this.deps.inUse();
        const place = item.path && worktreeKey(item.path);
        if (place && using.folders.some((folder) => worktreeKey(folder) === place) || item.branch && using.branches.includes(item.branch)) {
          throw new Error('A session or job started using it.');
        }
        const steps = new Steps(this.deps.stuckMs);
        await steps.watch(() => this.removeOne(item, steps));
        result = { id: item.id, ok: true };
        held.scan.items = held.scan.items.filter((other) => other !== item);
      } catch (error) {
        result = { id: item.id, ok: false, detail: errorMessage(error) };
      }
      results.push(result);
      progress?.(result);
    }
    return results;
  }

  private async removeOne(item: Leftover, steps: Steps): Promise<void> {
    const { root, head, branch } = item;
    const { trash } = this.deps;
    const watched = { signal: steps.signal, progress: steps.moved };
    steps.next('deleting the folder');
    if (item.path && await isHalfRemoved(item.path)) {
      await removeCheckout(root, item.path, { ...watched, head });
      steps.next('deleting its branch');
      if (branch) await deleteBranch(root, branch, head);
      return;
    }
    const checkout = item.path && await onDisk(item.path) ? item.path : undefined;
    const state = checkout ? await checkoutState(checkout) : undefined;
    if (state && !state.changed) throw new Error('Git could not check this folder.');
    const changed = state?.changed ?? [];
    if (item.safe && changed.length) throw new Error('It has uncommitted files now. Scan again.');
    const base = await projectBase(root);
    // Work that landed as a squash is safe to lose, but its own commits are nowhere else.
    const saved = item.safe && base && await isAncestor(root, head, base.sha) ? undefined : await saveRestorePoint({
      root, head, branch: branch ?? `restored/${head.slice(0, 8)}`, label: branch ?? item.path ?? head, ...(checkout ? { checkout, changed } : {})
    });
    if (saved) await this.deps.keep(saved.point);
    // The Recycle Bin says nothing until it has the whole folder.
    const dispose = trash && (async (dir: string) => {
      steps.pause();
      try { await trash(dir); } finally { steps.resume(); }
    });
    steps.next('deleting the folder');
    try {
      // A folder that held something goes to the Recycle Bin, for the ignored files a restore point leaves out.
      if (item.path) await removeCheckout(root, item.path, { ...watched, head, ...(saved?.tree ? { tree: saved.tree } : {}), ...(!item.safe && dispose ? { dispose } : {}) });
      else if (branch) await deleteBranch(root, branch, head);
    } catch (error) {
      if (saved && !(error instanceof RemovalCutShort)) await this.deps.unkeep(saved.point);
      throw error;
    }
    steps.next('deleting its branch');
    if (item.path && branch) await deleteBranch(root, branch, head);
  }
}
