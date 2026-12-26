/** What the bot modules share: the store, the sessions they own, and the outside world behind ports. */
import { randomBytes } from 'node:crypto';
import type { Bot, BotJob } from '../../shared/bots';
import type { NotificationSoundEvent } from '../../shared/notification-sounds';
import { hasOngoingWork } from '../../shared/ongoing';
import type { AppSettings, GitIssueList, GitMergePreview, GitMergeRequest, GitPullRequestList, SessionMeta } from '../../shared/types';
import type { PrFacts } from '../git/github';
import type { PrResult } from '../git/exec';
import type { Logger } from '../log';
import type { RoutineScheduler } from '../routines/scheduler';
import type { SessionManager } from '../session-manager';
import type { BotEvent, BotState, BotStore } from './store';

export type BotSessions = Pick<SessionManager,
  'get' | 'list' | 'transcript' | 'createForBot' | 'deliverBot' | 'archiveForBot' | 'deleteForBot' | 'reconfigureForBot' | 'postCard' | 'stop' | 'setEffort' | 'routineState' | 'note'>;

export interface BotGitHub {
  facts(target: { url: string } | { root: string; branch: string }): Promise<PrFacts | null | undefined>;
  mergedHeads(root: string): Promise<ReadonlyMap<string, ReadonlySet<string>> | null>;
  preview(url: string): Promise<GitMergePreview | { error: string }>;
  merge(request: GitMergeRequest): Promise<PrResult>;
  pullRequests(root: string): Promise<GitPullRequestList>;
  issues(root: string): Promise<GitIssueList>;
}

export interface BotWaits {
  /** How long a finished turn has to stay finished. */
  settleMs: number;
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

/** Typed access to one saved state, shared by every bot module. */
export class BotContext {
  readonly waits: BotWaits;

  constructor(readonly deps: BotsDeps) {
    this.waits = deps.waits ?? { settleMs: 1500, batchMs: 1200, pollMs: 60_000, retryMs: 60_000 };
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
    return !['running', 'starting', 'awaiting'].includes(meta.status) && !meta.queued && !hasOngoingWork(meta);
  }

  async update<T>(change: (draft: BotState) => T): Promise<T> {
    const result = await this.deps.store.update(change);
    this.deps.changed();
    return result;
  }

  editJob<T>(id: string, change: (job: BotJob) => T): Promise<T | undefined> {
    return this.update((draft) => {
      const job = draft.jobs.find((entry) => entry.id === id);
      if (!job) return undefined;
      job.updatedAt = this.now();
      return change(job);
    });
  }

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
