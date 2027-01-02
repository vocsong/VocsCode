/** What the bot modules share: the store, the sessions they own, and the outside world behind ports. */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isOpenJob, isWorking, type Bot, type BotJob } from '../../shared/bots';
import type { NotificationSoundEvent } from '../../shared/notification-sounds';
import type { AppSettings, GitIssueList, GitMergePreview, GitMergeRequest, GitPullRequestList, SessionMeta } from '../../shared/types';
import type { PrFacts, TestedCheck } from '../git/github';
import type { PrResult } from '../git/exec';
import type { Logger } from '../log';
import type { RoutineScheduler } from '../routines/scheduler';
import type { SessionManager } from '../session-manager';
import type { Machine } from '../verification/schedule';
import { Automation } from './automation';
import type { BotEvent, BotState, BotStore } from './store';

export type BotSessions = Pick<SessionManager,
  'get' | 'list' | 'transcript' | 'createForBot' | 'deliverBot' | 'archiveForBot' | 'deleteForBot' | 'reconfigureForBot' | 'postCard' | 'resolveMergeCard' | 'interrupt' | 'stop' | 'keepLease' | 'setEffort' | 'routineState' | 'isPassing' | 'note'>;

export interface BotGitHub {
  facts(target: { url: string } | { root: string; branch: string }): Promise<PrFacts | null | undefined>;
  mergedHeads(root: string): Promise<ReadonlyMap<string, ReadonlySet<string>> | null>;
  preview(url: string): Promise<GitMergePreview | { error: string }>;
  /** `wanted` is asked right before GitHub gets it, and can still call it off. */
  merge(request: GitMergeRequest, wanted: () => boolean): Promise<PrResult>;
  /** What the required checks tested this commit with. Undefined if GitHub can't say. */
  tested(url: string, head: string): Promise<TestedCheck[] | undefined>;
  /** Writes the target's tip into the description, which makes GitHub test the two together. `wanted` is asked right before it is sent. */
  retest(url: string, head: string, base: { name: string; sha: string }, wanted: () => boolean): Promise<PrResult>;
  pullRequests(root: string): Promise<GitPullRequestList>;
  issues(root: string): Promise<GitIssueList>;
}

export interface BotWaits {
  /** How long a finished turn has to stay finished. */
  settleMs: number;
  /** How long an agent may take to go on by itself after its work in the background is done. */
  continueMs: number;
  /** How long updates gather before the bot hears them. */
  batchMs: number;
  pollMs: number;
  /** The first wait after the bot could not be reached; later ones are longer. */
  retryMs: number;
  /** How long until a job is tried again whose session was doing something of its own, such as compacting. */
  pauseMs: number;
  /** An answer to a tool can't have been read before this, so what is called sooner was called without it. */
  readMs: number;
  /** How long cleaning up may go without getting anywhere before it is given up. One Git command may take a minute. */
  stuckMs: number;
  /** How long whoever asked for a clean-up waits to hear how it went. A bot’s tool has to answer within two minutes. */
  answerMs: number;
  /** After which waits a clean-up that ran into something passing, such as an open file, is tried again before the user hears of it. */
  tidyMs: readonly number[];
  /** How often the clock is looked at while something waits for a usage limit to reset. */
  limitMs: number;
}

export interface BotsDeps {
  compute?: import('../bot-compute-dispatch').ComputeDispatch;
  openCompute?(bots: import('./service').BotService): Promise<import('../bot-compute-desktop').DesktopCompute>;
  userData: string;
  store: BotStore;
  sessions: BotSessions;
  settings: () => AppSettings;
  routines: Pick<RoutineScheduler, 'add' | 'list' | 'remove'>;
  github: BotGitHub;
  /** resources/mcp/vocs-bots.mjs */
  serverPath: string;
  trash?: (dir: string) => Promise<void>;
  /**
   * Stops these sessions one by one, then ends what they started and left running. Only what is proven to be theirs;
   * `leftRunning` names the rest. False: what runs could not be read. `mayEnd` is asked once they are stopped: if it
   * says no or throws, nothing is ended.
   */
  endStarted?: (sessionIds: readonly string[], stop: (sessionId: string) => Promise<void>, mayEnd?: () => Promise<boolean>) => Promise<boolean>;
  /** When a session's own commands last did something, 0 if never. `clear`: they can be seen, so otherwise they are quiet. Undefined if nothing can be told right now. */
  lastSign?: (sessionId: string) => { at: number; clear: boolean } | undefined;
  /** What a session left running, as of a look after `since`, whether or not its harness knows. What outlived a stop is named in any case, and alone with `Infinity`. */
  leftRunning?: (sessionId: string, since: number) => string[];
  /** The titles of a session's terminal tabs in which something runs. */
  openTabs?: (sessionId: string) => string[];
  /** Profiles of other copies of the app: their sessions use worktrees of the same repositories. */
  otherProfiles?: readonly string[];
  /** Directories held by active desktop `cwd` writer/read leases so Leftovers and bot cleanup treat them as in-use. */
  leasedFolders?: () => readonly string[];
  /** Where this app runs from. `devServer`: its window loads its source files from there, as they are right now. */
  runsFrom?: { folder: string; devServer: boolean };
  notify: (sessionId: string, title: string, body: string, sound?: NotificationSoundEvent) => void;
  /** The saved state changed; the window gets a new snapshot. */
  changed: () => void;
  log: Logger;
  /** What the computer has left, for work that starts by itself. Read only while the user wants it held back. */
  machine?: () => Promise<Machine>;
  now?: () => number;
  /** Test seam for the waits that batch updates and let a session settle. */
  waits?: BotWaits;
}

export type NewEvent = Omit<BotEvent, 'id' | 'at'>;

export const newId = (prefix: 'job' | 'mem' | 'sug' | 'dec' | 'ev'): string => `${prefix}_${randomBytes(3).toString('hex')}`;

/** Stands first among a job's sessions when nobody can tell which of them did the work. No session has this id, and an older version keeps it in its place. */
export const UNKNOWN_BUILDER = 'unknown-session';

const savedSession = z.object({ title: z.string().optional(), cwd: z.string(), worktreeBranch: z.string().optional(), archived: z.boolean().optional() });

/** The sessions another copy of the app has saved. One that can't be read may be using anything. */
async function sessionsOfProfile(profile: string): Promise<z.output<typeof savedSession>[]> {
  try {
    return z.array(savedSession).parse(JSON.parse(await fs.readFile(path.join(profile, 'sessions.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('The sessions of your other copy of Vocs Code could not be read, so nothing can be called unused. Try again.');
  }
}

/** Typed access to one saved state, shared by every bot module. */
export class BotContext {
  readonly waits: BotWaits;
  readonly automation: Automation;
  /** What each session had going on in the background when it last changed, and when some of that was last over. */
  private readonly background = new Map<string, { ids: readonly string[]; over?: number | undefined }>();

  constructor(readonly deps: BotsDeps) {
    this.waits = deps.waits ?? { settleMs: 1500, continueMs: 20_000, batchMs: 1200, pollMs: 60_000, retryMs: 60_000, pauseMs: 5000, readMs: 1000, stuckMs: 180_000, answerMs: 20_000, tidyMs: [10_000, 60_000, 300_000], limitMs: 10_000 };
    this.automation = new Automation(deps.userData, deps.log, () => this.now(), this.waits.retryMs);
  }

  now(): number { return this.deps.now?.() ?? Date.now(); }
  get state(): Readonly<BotState> { return this.deps.store.current; }

  bot(id: string): Bot {
    const bot = this.state.bots.find((entry) => entry.id === id);
    if (!bot) throw new Error('That bot no longer exists.');
    return bot;
  }

  findJob(id: string): BotJob | undefined { return this.state.jobs.find((entry) => entry.id === id); }

  job(id: string): BotJob {
    const job = this.findJob(id);
    if (!job) throw new Error('There is no such job.');
    return job;
  }

  sessionsOf(job: BotJob): SessionMeta[] {
    return job.sessionIds.map((id) => this.deps.sessions.get(id)).filter((meta) => meta !== undefined);
  }

  /** The one session that follow-ups go to. Undefined if it is gone, and then no other takes its place. */
  builderOf(job: Pick<BotJob, 'builderSessionId'>): SessionMeta | undefined {
    const meta = job.builderSessionId ? this.deps.sessions.get(job.builderSessionId) : undefined;
    return meta?.archived ? undefined : meta;
  }

  /** Nothing in this session is running, waiting or about to run. */
  settled(meta: SessionMeta): boolean {
    if (meta.status === 'awaiting' || isWorking(meta)) return false;
    // Its agent goes on from what came of that, but the session looks free until the first word of that turn.
    const over = meta.status === 'stopped' || meta.status === 'error' ? undefined : this.background.get(meta.id)?.over;
    return over === undefined || Date.now() - over >= this.waits.continueMs;
  }

  /** Call whenever a session changed. Says whether some of its work in the background has just ended. */
  watchBackground({ id, ongoing = [] }: SessionMeta): boolean {
    const ids = ongoing.flatMap((item) => item.kind === 'hook' ? [] : [item.id]);
    const before = this.background.get(id);
    const ended = !!before?.ids.some((was) => !ids.includes(was));
    if (ids.length || before) this.background.set(id, { ids, over: ended ? Date.now() : before?.over });
    return ended;
  }

  /** Its next turn has begun. */
  wentOn(sessionId: string): void {
    const before = this.background.get(sessionId);
    if (before) this.background.set(sessionId, { ids: before.ids });
  }

  /** Someone stopped it, so it does not go on by itself. */
  forgetBackground(sessionId: string): void { this.background.delete(sessionId); }

  /** Every session that isn't filed away, in this copy of the app and any other. */
  async liveSessions(): Promise<(Pick<SessionMeta, 'cwd' | 'worktreeBranch'> & Partial<Pick<SessionMeta, 'title' | 'bot'>>)[]> {
    const { sessions, otherProfiles = [] } = this.deps;
    return [...sessions.list(), ...(await Promise.all(otherProfiles.map(sessionsOfProfile))).flat()].filter((meta) => !meta.archived);
  }

  /** Folders and branches that a live session, active lease, or an open job accounts for. */
  async inUse(): Promise<{ folders: string[]; branches: string[] }> {
    const live = await this.liveSessions();
    const places = this.state.jobs.filter(isOpenJob).flatMap((job) => [...(job.worktree ? [job.worktree] : []), ...job.extras]);
    const leased = this.deps.leasedFolders?.() ?? [];
    return {
      folders: [...live.map((meta) => meta.cwd), ...places.map((place) => place.path), ...leased],
      branches: [...live.flatMap((meta) => meta.worktreeBranch ?? []), ...places.map((place) => place.branch)].filter(Boolean)
    };
  }

  async update<T>(change: (draft: BotState) => T): Promise<T> {
    const result = await this.deps.store.update(change);
    this.deps.changed();
    return result;
  }

  /** A change to one job, for saving together with something else. */
  jobChange<T>(id: string, change: (job: BotJob) => T): (draft: BotState) => T | undefined {
    return (draft) => {
      const job = draft.jobs.find((entry) => entry.id === id);
      if (!job) return undefined;
      job.updatedAt = this.now();
      return change(job);
    };
  }

  editJob<T>(id: string, change: (job: BotJob) => T): Promise<T | undefined> { return this.update(this.jobChange(id, change)); }

  editBot<T>(id: string, change: (bot: Bot) => T): Promise<T> {
    return this.update((draft) => {
      const bot = draft.bots.find((entry) => entry.id === id);
      if (!bot) throw new Error('That bot no longer exists.');
      bot.updatedAt = this.now();
      return change(bot);
    });
  }
}

/** Runs work for one key at a time, in order; other keys are not held up. */
export class Lanes {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(work);
    // The caller handles the failure; the next in line only needs to know this one is over.
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return result;
  }
}

/** What comes of it, or nothing if that takes longer. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally { clearTimeout(timer); }
}
