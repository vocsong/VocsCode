/** What the bot modules share: the store, the sessions they own, and the outside world behind ports. */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { inBackground, isOpenJob, isWorking, type Bot, type BotJob } from '../../shared/bots';
import type { NotificationSoundEvent } from '../../shared/notification-sounds';
import type { AppSettings, GitIssueList, GitMergePreview, GitMergeRequest, GitPullRequestList, SessionMeta } from '../../shared/types';
import type { PrFacts } from '../git/github';
import type { PrResult } from '../git/exec';
import type { Logger } from '../log';
import type { RoutineScheduler } from '../routines/scheduler';
import type { SessionManager } from '../session-manager';
import type { BotEvent, BotState, BotStore } from './store';

export type BotSessions = Pick<SessionManager,
  'get' | 'list' | 'transcript' | 'createForBot' | 'deliverBot' | 'archiveForBot' | 'deleteForBot' | 'reconfigureForBot' | 'postCard' | 'resolveMergeCard' | 'stop' | 'setEffort' | 'routineState' | 'note'>;

export interface BotGitHub {
  facts(target: { url: string } | { root: string; branch: string }): Promise<PrFacts | null | undefined>;
  mergedHeads(root: string): Promise<ReadonlyMap<string, ReadonlySet<string>> | null>;
  preview(url: string): Promise<GitMergePreview | { error: string }>;
  /** `wanted` is asked right before GitHub gets it, and can still call it off. */
  merge(request: GitMergeRequest, wanted: () => boolean): Promise<PrResult>;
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
}

export interface BotsDeps {
  userData: string;
  store: BotStore;
  sessions: BotSessions;
  settings: () => AppSettings;
  routines: Pick<RoutineScheduler, 'add'>;
  github: BotGitHub;
  /** resources/mcp/vocs-bots.mjs */
  serverPath: string;
  trash?: (dir: string) => Promise<void>;
  /** Ends what these sessions started and left running, such as a dev server. */
  endProcesses?: (sessionIds: readonly string[]) => Promise<void>;
  /** Profiles of other copies of the app: their sessions use worktrees of the same repositories. */
  otherProfiles?: readonly string[];
  notify: (sessionId: string, title: string, body: string, sound?: NotificationSoundEvent) => void;
  /** The saved state changed; the window gets a new snapshot. */
  changed: () => void;
  log: Logger;
  now?: () => number;
  /** Test seam for the waits that batch updates and let a session settle. */
  waits?: BotWaits;
}

export type NewEvent = Omit<BotEvent, 'id' | 'at'>;

export const newId = (prefix: 'job' | 'mem' | 'sug' | 'ev'): string => `${prefix}_${randomBytes(3).toString('hex')}`;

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
  /** When each session last had work going on in the background, until its next turn starts. */
  private readonly background = new Map<string, number>();

  constructor(readonly deps: BotsDeps) {
    this.waits = deps.waits ?? { settleMs: 1500, continueMs: 20_000, batchMs: 1200, pollMs: 60_000, retryMs: 60_000 };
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

  /** Nothing in this session is running, waiting or about to run. */
  settled(meta: SessionMeta): boolean {
    if (meta.status === 'awaiting' || isWorking(meta)) return false;
    // Its agent goes on from what came of that, but the session looks free until the first word of that turn.
    const last = meta.status === 'stopped' || meta.status === 'error' ? undefined : this.background.get(meta.id);
    return last === undefined || Date.now() - last >= this.waits.continueMs;
  }

  /** Call whenever a session changed. */
  watchBackground(meta: SessionMeta): void { if (inBackground(meta)) this.background.set(meta.id, Date.now()); }

  /** Its next turn has begun, or someone stopped it, so none is still to come. */
  forgetBackground(sessionId: string): void { this.background.delete(sessionId); }

  /** Every session that isn't filed away, in this copy of the app and any other. */
  async liveSessions(): Promise<(Pick<SessionMeta, 'cwd' | 'worktreeBranch'> & Partial<Pick<SessionMeta, 'title' | 'bot'>>)[]> {
    const { sessions, otherProfiles = [] } = this.deps;
    return [...sessions.list(), ...(await Promise.all(otherProfiles.map(sessionsOfProfile))).flat()].filter((meta) => !meta.archived);
  }

  /** Folders and branches that a live session or an open job accounts for. */
  async inUse(): Promise<{ folders: string[]; branches: string[] }> {
    const live = await this.liveSessions();
    const places = this.state.jobs.filter(isOpenJob).flatMap((job) => [...(job.worktree ? [job.worktree] : []), ...job.extras]);
    return {
      folders: [...live.map((meta) => meta.cwd), ...places.map((place) => place.path)],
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
