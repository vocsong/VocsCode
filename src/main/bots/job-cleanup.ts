/**
 * Removes what an ended job leaves behind: its sessions, worktrees and branches. What is safe to remove is decided
 * here, from the sessions and Git, and what is nowhere else stays or gets a restore point first.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isWorking, type BotJob, type BotJobCleanup, type BotJobWork, type BotRestorePoint } from '../../shared/bots';
import { git, gitFolderBranch, gitRoot } from '../git/exec';
import { errorMessage } from '../util/async';
import { diskFs, onDisk } from '../util/disk-fs';
import { isWithin, samePath } from '../util/paths';
import { ADDED, discards, explain, holdsWork, LEFT_ALONE, mayPass, some, unmerged } from './cleanup';
import { within, type BotContext, type Lanes, type NewEvent } from './context';
import { syncNews } from './prompts';
import { Steps, Stuck } from './steps';
import type { BotState } from './store';
import {
  absent, checkoutState, deleteBranch, dropRestorePoint, expiry, finishRemoval, Held, isAncestor, isHalfRemoved, LandedChanges, listWorktrees, projectBase, removeCheckout, saveRestorePoint, worktreeKey
} from './worktrees';

interface Tip {
  name: string;
  head: string;
  /** Its content is on the target branch already. */
  landed?: boolean;
  /** Its content is nowhere on the target branch. */
  unmerged?: boolean;
}

/** One checkout and its branches, looked at and cleared to go. */
interface CleanupStep {
  /** Where it was made, wherever it is now. */
  place: string;
  locked: boolean;
  path?: string;
  head: string;
  changed: string[];
  branches: Tip[];
  /** Commits that are not on the target branch, and the name to bring each back under. */
  keep: Tip[];
  /** It is the job's own, not one its agents made. */
  own: boolean;
  /** A rebase or merge is unfinished in it. */
  midOperation: boolean;
  /** Files and folders that Git leaves out, such as a build. */
  ignored: string[];
}

/** Everything a job still has, before any of it is touched. */
interface Look {
  root: string;
  base: { name: string; sha: string } | null;
  /** What its pull request merged. A squash leaves those commits off the target branch. */
  merged?: string;
  plan: CleanupStep[];
  folders: string[];
}

/** The clean-up of a job that just ended. In an object, since a promise on its own would be waited for. */
export interface Cleaning {
  cleaning: Promise<string>;
}

/** Said to whoever wants to remove the work, too. */
const UNREADABLE = 'The app can’t read this project, so it can’t tell what would go. If the project is gone for good, delete the job’s folder yourself and try again.';

/** What cleaning up shares with the rest of a job. */
export interface JobCleanupHost {
  /** One step at a time per job. */
  readonly lanes: Lanes;
  /** One change to the worktrees of a repository at a time. */
  readonly repos: Lanes;
  lane(id: string, what: string, work: () => Promise<unknown>): void;
  warn(what: string): (error: unknown) => void;
  /** Saves news for the bot in one step with the change it is news of. */
  tell(news: NewEvent, change: (draft: BotState) => void): Promise<void>;
  /** A place came free. */
  launchNext(): void;
  onLanded(botId: string): void;
}

export class JobCleanup {
  /** Jobs whose last clean-up was given up while something in it still holds on to their folder. */
  private readonly stuck = new Set<string>();
  /** Clean-ups that ran into something that may pass: how often each was tried again, and when it is next. */
  private readonly retries = new Map<string, { tries: number; timer: NodeJS.Timeout }>();
  /** Clean-ups that wait for somebody else to be done, while the app looks whether they are. */
  private readonly looking = new Set<string>();
  /** Whose bot was told that it hears how the clean-up went. */
  private readonly promised = new Set<string>();
  private closed = false;

  constructor(private readonly ctx: BotContext, private readonly host: JobCleanupHost) {}

  close(): void {
    this.closed = true;
    for (const { timer } of this.retries.values()) clearTimeout(timer);
  }

  /** Something in its last clean-up still holds on to its folder. */
  hangs(id: string): boolean { return this.stuck.has(id); }

  /** How cleaning up went, or that it is still going: whoever asked can't wait for that forever. */
  async answer(id: string, { cleaning }: Cleaning, toBot = false): Promise<string> {
    const said = await within(cleaning, this.ctx.waits.answerMs);
    if (said === undefined && toBot) this.promised.add(id);
    return said ?? `${this.ctx.job(id).ended?.summary ?? ''} Its clean-up is still going, and is reported once it is over.`.trim();
  }

  /** Something of a job is nowhere else, or was to stay. Also when nobody can say. */
  async wouldLose(job: BotJob): Promise<boolean> {
    try {
      const look = await this.look(job);
      return !!look?.plan.some((step) => step.changed.length || step.keep.some((tip) => tip.unmerged) || (job.keep || job.kept) && step.ignored.length);
    } catch (error) {
      if (error instanceof Held) return true;
      throw error;
    }
  }

  clean(id: string): Cleaning {
    const cleaning = this.host.lanes.run(id, async () => this.closed ? 'It is cleaned up the next time Vocs Code starts.' : this.cleanUp(id));
    cleaning.catch(this.host.warn(`${id} cleanup`));
    return { cleaning };
  }

  /** Safe to repeat from the start: every step looks at what is still there. */
  private async cleanUp(id: string): Promise<string> {
    const job = this.ctx.job(id);
    // It was carried on meanwhile.
    if (job.cleanup?.state !== 'pending') return job.ended?.summary ?? '';
    clearTimeout(this.retries.get(id)?.timer);
    const { why: before } = job.cleanup;
    const summary = job.ended?.summary ?? '';
    let message: string;
    let cleanup: BotJobCleanup;
    const steps = new Steps(this.ctx.waits.stuckMs);
    try {
      if (this.stuck.has(id)) throw new Stuck('The last try has not let go of its folder yet.');
      const held = await steps.watch(() => this.tidy(job, steps));
      if (held) {
        cleanup = { state: 'blocked', ...held, at: this.ctx.now() };
        message = this.heldNews(job, cleanup);
      } else {
        const kept = this.ctx.state.restore.some((point) => point.jobId === id && !point.landed);
        cleanup = { state: 'done', at: this.ctx.now() };
        message = `${summary} ${job.worktree ? 'Its sessions, worktree and local branch are cleaned up.' : 'Its session is filed away.'}${kept ? ' A restore point is kept for 30 days.' : ''}`.trim();
      }
    } catch (error) {
      const left = this.leftOpen(job);
      const held = explain(error, job, left);
      this.ctx.deps.log('warn', `bots: ${id} was not cleaned up: ${errorMessage(error)}`);
      if (steps.signal.aborted) {
        this.stuck.add(id);
        void steps.settled().then(() => {
          this.stuck.delete(id);
          if (this.ctx.findJob(id)?.cleanup?.why === 'stuck') this.cleanAgain(id);
        });
      }
      if (mayPass(held.why) && this.tryLater(id)) {
        this.host.launchNext();
        this.promised.add(id);
        // Closing it now saves the user from being asked later.
        const reason = held.why === 'open' ? explain(error, job, left, true).reason : undefined;
        await this.ctx.editJob(id, (draft) => {
          if (draft.cleanup?.state !== 'pending') return;
          if (reason) draft.cleanup.reason = reason;
          // What an earlier try ran into is over.
          else delete draft.cleanup.reason;
        });
        return `${summary} ${reason ? `It is not cleaned up yet. ${reason}` : 'Its clean-up isn’t finished yet, and the app tries again by itself.'}`.trim();
      }
      cleanup = { state: 'blocked', ...held, at: this.ctx.now() };
      message = this.heldNews(job, cleanup);
    }
    this.retries.delete(id);
    // Once its bot has heard why something was left, it is no news that this is so still, or is over.
    const quiet = !this.promised.delete(id) && before !== undefined && (cleanup.state === 'done' || before === cleanup.why);
    await this.host.tell({ botId: job.botId, jobId: id, key: `end:${id}`, title: `${id} · ${job.title}`, text: `${message}${syncNews(this.ctx.findJob(id)?.sync)}`, ...(quiet ? { quiet } : {}) }, this.ctx.jobChange(id, (draft) => {
      draft.cleanup = cleanup;
      if (cleanup.state === 'done') delete draft.agreed;
    }));
    if (this.ctx.findJob(id)?.ended?.outcome === 'landed') this.host.onLanded(job.botId);
    this.host.launchNext();
    return message;
  }

  /** What its sessions left open that can hold its folder, by name. */
  private leftOpen(job: BotJob): string[] {
    const { leftRunning: running, openTabs } = this.ctx.deps;
    return [...new Set(job.sessionIds.flatMap((id) => [...running?.(id, Infinity) ?? [], ...(openTabs?.(id) ?? []).map((title) => `the terminal tab “${title}” in its session`)]))];
  }

  /** What its bot hears: the sentence on the card, and what it can do about it itself. */
  private heldNews({ ended, keep }: BotJob, { why, calm, reason = '' }: BotJobCleanup): string {
    const summary = ended?.summary ?? '';
    if (!calm) {
      return `${summary} The job ended, but it needs the user. Its card says: “${reason}” ${holdsWork(why)
        ? 'If the job forgot this, settle it with message_job. If it is meant to stay, call finish_job again with keep. If only the user can tell, ask them with a card.' : 'Settle it with message_job if you can, otherwise tell the user.'}`.trim();
    }
    if (!holdsWork(why)) return `${summary} ${reason} Nothing is asked of the user.`.trim();
    return `${summary} ${reason} Its card says “Work kept”, and nothing is asked of the user.${keep ? '' : ' If they expect this to be merged, settle that with message_job or tell them.'}`.trim();
  }

  /** Says whether there is another try to come. Until then the job is still being cleaned up, also for a restart. */
  private tryLater(id: string): boolean {
    const tries = this.retries.get(id)?.tries ?? 0;
    const wait = this.ctx.waits.tidyMs[tries];
    if (wait === undefined || this.closed) return false;
    const start = () => {
      const timer = setTimeout(() => {
        // Somebody carried on in one of its sessions, and nothing here is worth cutting that short.
        if (this.inUse(id)) start();
        else void this.clean(id);
      }, wait);
      timer.unref?.();
      this.retries.set(id, { tries: tries + 1, timer });
    };
    start();
    return true;
  }

  /** One of the job's own sessions is at work, or waits for an answer. */
  private inUse(id: string): boolean {
    const job = this.ctx.findJob(id);
    return !!job && this.ctx.sessionsOf(job).some((meta) => !meta.archived && (meta.status === 'awaiting' || isWorking(meta)));
  }

  /** The app looks again by itself at one that was held up. */
  cleanAgain(id: string): void {
    this.host.lane(id, 'cleanup', async () => {
      if (!this.inUse(id) && await this.reopenCleanup(id)) await this.cleanUp(id);
    });
  }

  private async reopenCleanup(id: string, change?: (draft: BotJob) => void): Promise<boolean> {
    return await this.ctx.editJob(id, (draft) => {
      if (draft.cleanup?.state !== 'blocked') return false;
      draft.cleanup = { state: 'pending', ...(draft.cleanup.why ? { why: draft.cleanup.why } : {}), at: this.ctx.now() };
      change?.(draft);
      return true;
    }) ?? false;
  }

  /** The user wants another try. `keep`: what it holds stays for good. `discard`: that goes too, behind a restore point. */
  async retryCleanup(id: string, decision?: 'keep' | 'discard', agreed?: string[]): Promise<string> {
    const nothing = () => new Error('Nothing is waiting to be cleaned up.');
    if (this.ctx.job(id).cleanup?.state !== 'blocked') throw nothing();
    return this.answer(id, await this.host.lanes.run(id, async () => {
      this.retries.delete(id);
      const open = await this.reopenCleanup(id, (draft) => {
        if (!decision) return;
        delete draft.keep;
        delete draft.discard;
        delete draft.kept;
        delete draft.agreed;
        draft[decision] = true;
        if (agreed && decision === 'discard') draft.agreed = agreed;
      });
      if (!open) throw nothing();
      return this.clean(id);
    }));
  }

  /** What an ended job still holds, for whoever is about to remove it. Changes nothing. */
  async work(id: string): Promise<BotJobWork> {
    // Whether it is to stay is what the user is about to change.
    const { keep: _, ...job } = this.ctx.job(id);
    const look = await this.look(job);
    if (!look) return { folders: [], branches: [], commits: 0, files: [], agreed: [] };
    const { plan } = look;
    return {
      folders: plan.flatMap((step) => step.path ?? []), branches: [...new Set(plan.flatMap((step) => step.branches.map(({ name }) => name)))],
      commits: await this.ahead(look, plan), files: plan.flatMap((step) => step.changed), agreed: await this.contents(plan)
    };
  }

  /** How many commits in these are not on the target branch, each counted once. */
  private async ahead({ root, base, merged }: Look, steps: readonly CleanupStep[]): Promise<number> {
    const heads = steps.flatMap((step) => step.keep.flatMap((tip) => tip.unmerged ? tip.head : []));
    if (!heads.length || !base) return 0;
    return Number((await git(root, ['rev-list', '--count', ...new Set(heads), `^${base.sha}`, ...(merged ? [`^${merged}`] : [])])).stdout.trim()) || 1;
  }

  /** Someone else working in a job's folder, such as a session the user forked from it. */
  private async guestIn(job: BotJob, places: readonly string[]) {
    return (await this.ctx.liveSessions()).find((meta) => !(meta.bot?.role === 'job' && meta.bot.jobId === job.id) && places.some((place) => isWithin(place, meta.cwd, { allowRoot: true })));
  }

  private async assertUnshared(job: BotJob, places: readonly string[]): Promise<void> {
    const guest = await this.guestIn(job, places);
    if (guest) throw new Held('shared', 'Another session is using its worktree.', guest.title ? `The session “${guest.title}”` : undefined);
  }

  /** Whether whoever used a job's folder or branch is done with it. Then the app cleans up what it had to leave. */
  async lookIfFree(job: BotJob): Promise<void> {
    if (this.looking.has(job.id)) return;
    this.looking.add(job.id);
    try {
      const own = [...(job.worktree ? [job.worktree] : []), ...job.extras];
      const root = await gitRoot(job.projectRoot);
      const entries = root && await listWorktrees(root);
      if (!root || !entries) return;
      if (job.cleanup?.why === 'shared' && await this.guestIn(job, [...own.map((place) => place.path), ...job.moved ?? []])) return;
      if (job.cleanup?.why === 'branch') {
        const mine = [...own.map((place) => place.path), ...job.moved ?? []];
        const open = [(await gitFolderBranch(root)).branch, ...entries.filter((entry) => !mine.some((place) => samePath(place, entry.path))).map((entry) => entry.branch)];
        if (own.some(({ branch }) => branch && open.includes(branch))) return;
      }
      this.cleanAgain(job.id);
    } finally { this.looking.delete(job.id); }
  }

  /** Looks at everything a job has and touches nothing: a half-cleaned job would be harder to settle. */
  private async look(job: BotJob, steps?: Steps): Promise<Look | undefined> {
    if (!job.worktree) return undefined;
    const root = await gitRoot(job.projectRoot);
    if (!root) {
      // A project that was deleted has nothing left. One on a drive that isn't there still has everything.
      if (job.keep) throw new Held('git', UNREADABLE);
      const left = await Promise.all([path.parse(job.projectRoot).root, job.worktree.path, ...job.extras.map((extra) => extra.path), ...job.moved ?? []].map(onDisk));
      if (!left[0] || left.slice(1).some(Boolean)) throw new Held('git', UNREADABLE);
      return undefined;
    }
    steps?.next('asking Git about the project');
    const entries = await listWorktrees(root);
    if (!entries) throw new Held('git', 'Git could not list this project’s worktrees.');
    const { worktree } = job;
    const base = await projectBase(root, job.pr?.base ?? job.from, true) ?? await projectBase(root);
    const landed = new LandedChanges(root);
    const holds = async (head: string): Promise<boolean> => {
      if (!base || head === worktree.base) return true;
      if (job.pr?.state === 'merged' && job.pr.head) {
        // GitHub may have added commits to the branch, such as "Update branch"; ask for them once.
        if ((await git(root, ['cat-file', '-e', `${job.pr.head}^{commit}`])).code !== 0) await git(root, ['fetch', '--quiet', '--no-tags', 'origin', `refs/pull/${job.pr.number}/head`], 30_000);
        if (head === job.pr.head || await isAncestor(root, head, job.pr.head)) return true;
      }
      return landed.contains(head, base.sha);
    };
    const tipOf = async (branch: string) => (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.trim();

    // Where it was, or where an interrupted cleanup had moved it.
    const at = (place: string) => entries.find((entry) => samePath(entry.path, place))
      ?? entries.find((entry) => path.basename(entry.path) === path.basename(place) && job.moved?.some((dir) => samePath(dir, entry.path)));
    // Any other folder that has its branch open is somebody else's, unless the app itself had moved it aside.
    const aside = (place: string) => path.basename(path.dirname(place)).startsWith('.vocs-removing-') && path.basename(place) === path.basename(worktree.path);
    const main = at(worktree.path) ?? entries.find((entry) => entry.branch === worktree.branch && aside(entry.path));
    const places = [
      { path: main?.path, branch: worktree.branch, entry: main, own: true },
      ...job.extras.map((extra) => ({ path: extra.path, branch: extra.branch, entry: at(extra.path), own: false }))
    ];
    const plan: CleanupStep[] = [];
    let ownHead: string | undefined;
    for (const { path: place, branch, entry, own } of places) {
      steps?.next('looking for work that is not saved elsewhere');
      const names = [...new Set([branch, entry?.branch ?? ''])].filter(Boolean);
      const branches = (await Promise.all(names.map(async (name): Promise<Tip> => ({ name, head: await tipOf(name) })))).filter(({ head }) => head);
      const head = entry?.head || branches[0]?.head;
      if (!head) continue; // Already gone.
      // One whose deletion had started was looked at, and saved, before that.
      const folderAt = entry?.path ?? place;
      const state = folderAt && entry && !await isHalfRemoved(folderAt) && await onDisk(folderAt) ? await checkoutState(folderAt) : undefined;
      if (state && !state.changed) throw new Held('git', `Git could not check ${path.basename(place ?? '')}.`);
      const changed = state?.changed ?? [];
      // The checkout and every branch, each saved under its own name if its commits are nowhere else.
      const tips = [{ name: entry?.branch || branch || `restored/${head.slice(0, 8)}`, head }, ...branches];
      const keep: Tip[] = [];
      for (const [index, tip] of tips.entries()) {
        if (keep.some((other) => other.head === tip.head)) continue;
        steps?.moved();
        // What an agent of the job made on the side is mostly in the job's own branch by the end.
        const spare = await holds(tip.head) || !own && !!ownHead && await landed.contains(tip.head, ownHead);
        // Uncommitted files are saved on top of the commit they belong to.
        if (!spare || index === 0 && changed.length) keep.push({ ...tip, ...(spare ? {} : { unmerged: true }) });
        // The same content, but not the same commits: those would be gone for good.
        else if (!base || !await isAncestor(root, tip.head, base.sha)) keep.push({ ...tip, landed: true });
      }
      plan.push({ ...(entry ? { path: entry.path } : {}), place: own ? worktree.path : place ?? '', locked: !!entry?.locked, head, changed, branches, keep, own, midOperation: !!state?.midOperation, ignored: state?.ignored ?? [] });
      if (own) ownHead = head;
    }
    const merged = job.pr?.state === 'merged' && job.pr.head && (await git(root, ['cat-file', '-e', `${job.pr.head}^{commit}`])).code === 0 ? job.pr.head : undefined;
    return { root, base, ...(merged ? { merged } : {}), plan, folders: places.flatMap(({ entry }) => entry ? [entry.path] : []) };
  }

  /** What would go, in lines that differ once a commit or a change to a file is added. */
  private async contents(plan: readonly CleanupStep[]): Promise<string[]> {
    const lines = plan.flatMap((step) => [step.head, ...step.branches.map(({ head }) => head)]);
    const line = (...parts: unknown[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
    for (const { place, path: folder, changed, ignored } of plan) {
      // What Git leaves out can be huge, so of that only what is new counts.
      lines.push(...ignored.map((name) => line(place, name)));
      if (!folder) continue;
      for (const name of changed) {
        const stat = await diskFs.lstat(path.join(folder, name)).catch(absent);
        if (stat) lines.push(line(place, name, stat.size, stat.mtimeMs));
      }
    }
    return [...new Set(lines)];
  }

  /** Removes everything a job has, or says what it left because it would be lost. */
  private async tidy(job: BotJob, steps: Steps): Promise<ReturnType<typeof unmerged> | undefined> {
    const { deps } = this.ctx;
    if (job.keep) {
      // What stays needs nobody to be stopped.
      let look: Look | undefined;
      try { look = await this.look(job, steps); } catch (error) {
        if (error instanceof Held && error.why === 'git') return LEFT_ALONE;
        throw error;
      }
      const stays = look && await this.leaves(job, look);
      if (stays) return stays;
    }
    const sessions = this.ctx.sessionsOf(job).filter((meta) => !meta.archived);
    const stop = async (sessionId: string) => {
      if (!sessions.some((meta) => meta.id === sessionId)) return;
      steps.next('stopping its sessions');
      await deps.sessions.stop(sessionId);
    };
    const archive = async () => {
      for (const meta of sessions) {
        steps.next('filing its sessions away');
        await deps.sessions.archiveForBot(meta.id);
      }
    };
    const found: { stays?: ReturnType<typeof unmerged>; goes?: Look } = {};
    /** Looks at what there is once nobody works on it any more. What its sessions left running ends only if there is a folder or branch to remove. */
    const settle = async (): Promise<boolean> => {
      const look = await this.look(job, steps);
      const stays = look && await this.leaves(job, look);
      if (stays) { found.stays = stays; return false; }
      if (look) await this.assertUnshared(job, look.folders);
      await archive();
      if (look) found.goes = look;
      steps.next('ending what its sessions left running');
      return !!look?.plan.length;
    };
    // The same as Stop does, so what may hold something of the user's stays open here too.
    if (deps.endStarted) await deps.endStarted(job.sessionIds, stop, settle);
    else {
      for (const sessionId of job.sessionIds) await stop(sessionId);
      await settle();
    }
    if (!found.goes) return found.stays;
    const { root, plan, folders } = found.goes;
    steps.next('waiting for its turn in the project');
    // Given up or not, the next in line gets its turn.
    steps.pause();
    await this.host.repos.run(worktreeKey(root), () => {
      steps.resume();
      return steps.guard(this.takeDown(job, root, plan, folders, steps));
    });
    return undefined;
  }

  /** What is not removed because nobody said that it may go, in the words for it. */
  private async leaves(job: BotJob, look: Look): Promise<ReturnType<typeof unmerged> | undefined> {
    const { base, plan, folders } = look;
    const midway = plan.some((step) => step.midOperation);
    // Nothing is taken from one that is half done, but it can be left as it is.
    if (midway && !job.keep) throw new Held('unfinished', 'A rebase or merge is unfinished in its worktree.');
    if (discards(job)) {
      const now = await this.contents(plan);
      const { agreed } = job;
      if (!agreed) await this.ctx.editJob(job.id, (draft) => { draft.agreed = now; });
      else if (now.some((line) => !agreed.includes(line))) return ADDED;
    } else {
      const files = plan.flatMap((step) => step.changed);
      const [commits, own] = [await this.ahead(look, plan), await this.ahead(look, plan.filter((step) => step.own))];
      // It changed something, but that never got to where it was to go.
      if (own && job.pr?.state !== 'merged') await this.ctx.editJob(job.id, (draft) => { if (draft.ended?.outcome === 'landed') draft.ended.outcome = 'finished'; });
      if (files.length || commits || (job.keep || job.kept) && plan.some((step) => step.ignored.length)) return unmerged(job, { commits, own, files: files.length, names: some(files), base: base?.name ?? 'the project', branchOnly: !folders.length });
    }
    if (midway) throw new Held('unfinished', 'A rebase or merge is unfinished in its worktree.');
    if (plan.some((step) => step.locked)) throw new Held('locked', 'The worktree is locked.');
    return undefined;
  }

  private async takeDown(job: BotJob, root: string, plan: readonly CleanupStep[], folders: readonly string[], steps: Steps): Promise<void> {
    await this.assertUnshared(job, folders);
    const watched = { signal: steps.signal, progress: steps.moved };
    for (const step of plan) {
      let tree: string | undefined;
      for (const [index, tip] of step.keep.entries()) {
        steps.next('saving a restore point');
        const files = index === 0 && tip.head === step.head && step.path && step.changed.length ? { checkout: step.path, changed: step.changed } : {};
        tree = (await this.keep(job, root, tip, files)) ?? tree;
      }
      steps.next('deleting its worktree');
      if (step.path) await removeCheckout(root, step.path, {
        ...watched, head: step.head, ...(tree ? { tree } : {}), moving: (dir) => this.ctx.editJob(job.id, (draft) => { draft.moved = [...draft.moved ?? [], dir]; })
      });
    }
    // Only now: one of its folders may have the branch of another open.
    for (const step of plan) {
      for (const { name, head } of step.branches) {
        steps.next('deleting its branch');
        await deleteBranch(root, name, head);
      }
    }
    for (const place of job.moved ?? []) {
      steps.next('deleting what an earlier try left');
      await finishRemoval(root, place, watched);
    }
  }

  /** Saves a restore point before anything goes, unless an earlier try saved this very state. */
  private async keep(job: BotJob, root: string, tip: Tip, files: { checkout?: string; changed?: readonly string[] }): Promise<string | undefined> {
    const at = async (what: string) => (await git(root, ['rev-parse', '--verify', '--quiet', what])).stdout.trim();
    const known = this.ctx.state.restore.filter((point) => point.jobId === job.id);
    if (!files.checkout) {
      for (const point of known) {
        if (point.sha !== tip.head && !(point.uncommitted && await at(`${point.sha}^`) === tip.head)) continue;
        // The user is told it is kept for so many days from now, however long ago the first try was.
        await this.ctx.update((draft) => { for (const entry of draft.restore) if (entry.id === point.id) entry.expiresAt = expiry(this.ctx.now()); });
        return undefined;
      }
    }
    const saved = await saveRestorePoint({ root, head: tip.head, branch: tip.name, label: job.title, jobId: job.id, ...files, ...(tip.landed ? { landed: true } : {}), now: this.ctx.now() });
    const same: BotRestorePoint[] = [];
    const treesOf = async (sha: string) => [await at(`${sha}^{tree}`), await at(`${sha}^2^{tree}`)].filter(Boolean).join('+');
    for (const point of known) if (saved.tree && point.uncommitted && await at(`${point.sha}^`) === tip.head && await treesOf(point.sha) === saved.tree) same.push(point);
    await this.ctx.update((draft) => { draft.restore = [...draft.restore.filter((point) => !same.some((old) => old.id === point.id)), saved.point]; });
    for (const point of same) await dropRestorePoint(point);
    return saved.tree;
  }
}
