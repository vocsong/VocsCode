/**
 * Once a job's pull request is merged, the user's own copy of its target branch is brought up to date in the project
 * folder: by fast-forward only, and never over anything of theirs. Nothing waits for this, and nobody is asked about it.
 */
import type { BotJob, BotJobSync } from '../../shared/bots';
import { gitFetchBranch, gitForwardBranch, type BranchForward } from '../git/branches';
import { canonicalDir, failure, git, gitFolderBranch, gitRoot, withRepoGitMutex } from '../git/exec';
import { errorMessage } from '../util/async';
import { pathKey } from '../util/paths';
import { count, some } from './cleanup';
import { Lanes, type BotContext, type NewEvent } from './context';
import { syncNews } from './prompts';
import type { BotState } from './store';
import { isAncestor } from './worktrees';

type Outcome = Omit<BotJobSync, 'branch'>;
type Synced = BotJob & { sync: BotJobSync };

const isSynced = (job: BotJob): job is Synced => !!job.sync;
const isOver = ({ sync }: Synced): boolean => sync.state === 'done' || sync.state === 'skipped';
/** One folder and branch, whichever jobs and bots it was for. */
const keyOf = ({ projectRoot, sync }: Synced): string => `${pathKey(projectRoot)}\n${sync.branch}`;
const failed = (reason: string): Outcome => ({ state: 'failed', reason });
const skipped = (reason: string): Outcome => ({ state: 'skipped', reason });

/** Why Git left it alone, in the user's words. */
function refusal(branch: string, result: Extract<BranchForward, { ok: false }>): Outcome {
  switch (result.why) {
    case 'missing': return skipped(`you have no local ${branch}`);
    case 'commits': return failed(`it has ${count(result.ahead ?? 0, 'commit')} of your own`);
    case 'elsewhere': return failed('it is checked out in another folder');
    case 'unfinished': return failed('a merge or rebase is unfinished there');
    case 'locked': return failed('something else is using Git there');
    case 'files': return failed(result.untracked ? `your own ${some(result.files ?? [])} would be overwritten` : `you have changes in ${some(result.files ?? [])}`);
    case 'git': return failed('Git could not do it');
  }
}

export class LocalSync {
  private readonly lanes = new Lanes();
  /** Updates that have yet to begin. Another merge until then is part of them. */
  private readonly queued = new Map<string, Promise<void>>();
  /** Updates that wait for sessions at work in the folder, and for which ones. */
  private readonly waiting = new Map<string, string[]>();
  private timer?: NodeJS.Timeout | undefined;
  private lookTimer?: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly ctx: BotContext,
    private readonly tell: (news: readonly NewEvent[], change: (draft: BotState) => void) => Promise<void>
  ) {}

  private jobs(): Synced[] { return this.ctx.state.jobs.filter(isSynced); }

  /** Saved in one step with the end of a job, so a restart knows what is still to be done. */
  mark(job: BotJob): void {
    delete job.sync;
    if (job.ended?.outcome === 'landed' && job.pr?.state === 'merged' && job.pr.base && !this.ctx.bot(job.botId).afterMerge) job.sync = { branch: job.pr.base, state: 'todo' };
  }

  async start(): Promise<void> {
    // This is the restart that it asked for.
    if (this.jobs().some(({ sync }) => sync.restart)) await this.ctx.update((draft) => { for (const { sync } of draft.jobs) delete sync?.restart; });
    this.soon();
  }

  /** Tries everything that is not done yet, once. Merges close together are gathered first. */
  soon(): void {
    if (this.closed || this.timer || this.ctx.automation.stopped || this.jobs().every(isOver)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      for (const job of this.jobs()) if (!isOver(job)) void this.queue(job);
    }, this.ctx.waits.batchMs);
    this.timer.unref?.();
  }

  /** Call whenever a session changed. */
  look(): void {
    if (!this.ctx.automation.stopped) for (const [key, sessions] of this.waiting) {
      if (sessions.some((id) => { const meta = this.ctx.deps.sessions.get(id); return !!meta && !meta.archived && !this.ctx.settled(meta); })) continue;
      this.waiting.delete(key);
      const job = this.jobs().find((entry) => keyOf(entry) === key && !isOver(entry));
      if (job) void this.queue(job);
    }
    // A session also comes to rest a while after its work in the background is over, and nothing says so.
    clearTimeout(this.lookTimer);
    if (this.waiting.size && !this.closed) {
      this.lookTimer = setTimeout(() => this.look(), this.ctx.waits.pollMs);
      this.lookTimer.unref?.();
    }
  }

  /** The user wants it tried now. */
  async now(id: string): Promise<string> {
    const job = this.ctx.job(id);
    if (!isSynced(job)) throw new Error('There is nothing to update for this job.');
    await this.queue(job, true);
    const { sync } = this.ctx.job(id);
    if (!sync || sync.state === 'failed') throw new Error(`Your local ${job.sync.branch} was not updated: ${sync?.reason ?? 'this was switched off'}.`);
    return sync.state === 'done' ? `Your local ${sync.branch} is up to date` : 'It is updated by itself later, as the card says';
  }

  /** The user wants this bot to leave their folder alone from now on. */
  async forget(botId: string): Promise<void> {
    if (this.jobs().some((job) => job.botId === botId && !isOver(job))) await this.ctx.update((draft) => { for (const job of draft.jobs) if (job.botId === botId && isSynced(job) && !isOver(job)) delete (job as BotJob).sync; });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.lookTimer);
  }

  /** The app is all but gone, so its window no longer minds. What was fetched is enough, and the next start sees that it is done. */
  async finish(): Promise<void> {
    if (this.ctx.automation.stopped) return;
    for (const { projectRoot, sync } of new Map(this.jobs().filter((job) => job.sync.state === 'held').map((job) => [keyOf(job), job])).values()) {
      const root = await gitRoot(projectRoot);
      const result = root ? await gitForwardBranch(root, sync.branch, true) : undefined;
      if (result && !result.ok) this.ctx.deps.log('info', `bots: ${sync.branch} was not updated at the end: ${result.error}`);
    }
  }

  private queue(job: Synced, byUser = false): Promise<void> {
    const key = keyOf(job);
    const before = this.queued.get(key);
    if (before) return before;
    const run = this.lanes.run(key, async () => {
      this.queued.delete(key);
      if (!this.closed) await this.update(key, job.projectRoot, job.sync.branch, byUser);
    }).catch((error: unknown) => this.ctx.deps.log('warn', `bots: local ${job.sync.branch}: ${errorMessage(error)}`));
    this.queued.set(key, run);
    return run;
  }

  private async update(key: string, projectRoot: string, branch: string, byUser: boolean): Promise<void> {
    // One that lands while this runs may not be in what was fetched, so it gets a look of its own.
    const ids = this.jobs().filter((job) => keyOf(job) === key && !isOver(job)).map(({ id }) => id);
    const wanted = () => !this.closed && (byUser || !this.ctx.automation.stopped) && this.jobs().some((job) => ids.includes(job.id));
    if (!wanted()) return;
    this.waiting.delete(key);
    const outcome = await this.attempt(key, projectRoot, branch, wanted).catch((error: unknown): Outcome => {
      this.ctx.deps.log('warn', `bots: local ${branch}: ${errorMessage(error)}`);
      return failed('Git could not do it');
    });
    if (outcome) await this.save(key, ids, { branch, ...outcome });
    // It may have come to rest meanwhile.
    this.look();
  }

  private async save(key: string, ids: readonly string[], sync: BotJobSync): Promise<void> {
    const news = this.jobs().filter((job) => ids.includes(job.id) && JSON.stringify(job.sync) !== JSON.stringify(sync));
    if (!news.length) return;
    // One piece of news for each bot, however many of its jobs it is about.
    const latest = new Map(news.map((job) => [job.botId, job]));
    await this.tell([...latest.values()].map((job) => ({ botId: job.botId, jobId: job.id, key: `sync:${key}`, title: `${job.id} · ${job.title}`, text: syncNews(sync).trim(), quiet: true })), (draft) => {
      for (const job of draft.jobs) if (job.sync && ids.includes(job.id)) job.sync = { ...sync };
    });
  }

  private async attempt(key: string, projectRoot: string, branch: string, wanted: () => boolean): Promise<Outcome | undefined> {
    const root = await gitRoot(projectRoot);
    if (!root) return failed('the project folder can’t be read');
    if (!(await git(root, ['remote'])).stdout.split(/\r?\n/).includes('origin')) return skipped('the project has no remote called origin');
    if ((await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code !== 0) return refusal(branch, { ok: false, why: 'missing', error: '' });
    const waits = await this.waits(key, root, branch);
    if (waits) return waits;
    const fetched = await gitFetchBranch(root, branch);
    if (fetched.code !== 0) {
      this.ctx.deps.log('info', `bots: ${branch} could not be fetched: ${failure(fetched)}`);
      // Exit code 2: origin answered, and has no such branch.
      const gone = (await git(root, ['ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`])).code === 2;
      return gone ? skipped(`${branch} is gone from the remote`) : failed('the remote could not be reached');
    }
    // Nothing else of the app touches this repository from the last look on.
    return withRepoGitMutex(root, 'branch.sync', async () => {
      if (await isAncestor(root, `refs/remotes/origin/${branch}`, `refs/heads/${branch}`)) return { state: 'done' };
      const { runsFrom } = this.ctx.deps;
      const appRoot = runsFrom && await gitRoot(runsFrom.folder);
      const isOwn = !!appRoot && await canonicalDir(appRoot) === await canonicalDir(root);
      // Its dev server would load the new window into this app, which is still the old one behind it.
      if (isOwn && runsFrom.devServer && (await gitFolderBranch(root)).branch === branch) return { state: 'held' };
      const busy = await this.waits(key, root, branch);
      if (busy) return busy;
      if (!wanted()) return undefined;
      const result = await gitForwardBranch(root, branch, true);
      if (result.ok) return { state: 'done', ...(isOwn && result.files ? { restart: true } : {}) };
      this.ctx.deps.log('info', `bots: ${branch} was not updated: ${result.error}`);
      return refusal(branch, result);
    });
  }

  /** Files only change if the folder is on that branch, and then not under a session that is in the middle of something there. */
  private async waits(key: string, root: string, branch: string): Promise<Outcome | undefined> {
    if ((await gitFolderBranch(root)).branch !== branch) return undefined;
    const here = await canonicalDir(root);
    const busy = [];
    for (const meta of this.ctx.deps.sessions.list()) {
      if (meta.archived || this.ctx.settled(meta)) continue;
      const place = await gitRoot(meta.cwd);
      if (place && await canonicalDir(place) === here) busy.push(meta);
    }
    if (!busy.length) return undefined;
    this.waiting.set(key, busy.map(({ id }) => id));
    return { state: 'todo', reason: `once ${some(busy.map(({ title }) => `“${title}”`))} is done in that folder` };
  }
}
