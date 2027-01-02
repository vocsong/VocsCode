/**
 * Runs jobs from request to cleanup: when each starts, what it is told, how it is stopped and how it goes on after
 * a restart. Its pull request is in job-pr.ts, and what is removed when it ends in job-cleanup.ts.
 */
import path from 'node:path';
import { holdLine, inTurn, type BotJobLive } from '../../shared/bot-activity';
import {
  attentionText, isOpenJob, isPaused, isWorking, leftRunning, mergesItself, MAX_AUTO_TURNS, MAX_CHECK_FAILURES, WORKING_JOBS, type Bot, type BotJob, type BotJobOutcome, type BotJobWork, userTurnsOnly
} from '../../shared/bots';
import { closestPermissionMode } from '../../shared/harness-meta';
import { resolveNewSessionDefaults } from '../../shared/session-defaults';
import type { MergeQueueView } from '../../shared/merge-queue';
import type { EffortLevel, MergeCard, SessionEvent, SessionMeta, TranscriptItem } from '../../shared/types';
import { readUsageLimit, usageLimitOf, type LimitedTurn, type UsageLimit } from '../../shared/usage-limit';
import { git, gitRoot } from '../git/exec';
import { resolveRoleSession } from '../review/roles';
import { errorMessage } from '../util/async';
import { onDisk } from '../util/disk-fs';
import { samePath } from '../util/paths';
import { discards, holdsWork, mayPass, some } from './cleanup';
import { Lanes, newId, UNKNOWN_BUILDER, within, type BotContext, type NewEvent } from './context';
import { JobCleanup, type Cleaning } from './job-cleanup';
import { JobPr, PARTWAY, textsIn, withdraw, type MergeReviews, type Said } from './job-pr';
import type { BotLimits } from './limits';
import type { LocalSync } from './local-sync';
import { refusedJobs } from './merge-words';
import { jobLine, LIMIT_OVER, LIMITED_JOB, lookFirst, shorten } from './prompts';
import type { BotEvent, BotState } from './store';
import { isStallNews, isStallOf, JobWatch } from './watch';
import { listWorktrees, projectBase, registeredAt, worktreeKey, type WorktreeEntry } from './worktrees';

/** How long after Windows said that it is about to end every program an agent that goes away counts as ended by it. */
const SYSTEM_ENDS_MS = 60_000;

/** How a turn ended. `cut`: its session, or the whole app, went away in the middle of it, and the transcript has no end for it. `limit`: a usage limit refused it. */
export type TurnEnd = Pick<Extract<TranscriptItem, { kind: 'turn' }>, 'id' | 'status' | 'error'> & { cut?: 'stopped' | 'closed'; limit?: UsageLimit };

/** Its session is at work on something else right now, so what was to be sent stays where it is saved. */
export class AtWork extends Error {}
/** Someone chose Stop and that is not over yet. */
class Stopping extends Error { constructor() { super('It is being stopped right now, so nothing was sent. If the user wants it to go on, write to it again once it has stopped.'); } }
const STEERING = 'Steering its current turn now. You’ll be told when it reports.';
const WAITS = 'It is at work, so it gets your message once this turn is over. You’ll be told when it reports.';
const WAITS_USER = 'Its session is waiting for the user, so it gets your message once they answer. You’ll be told when it reports.';
const NEVER_TOLD = 'It was stopped before it was told what to do.';
const LIMITED = 'It waits for a usage limit to reset, so it gets your message when it continues. You’ll be told when it reports.';
const GONE = 'Its session is gone. Drop the job, or start a new one.';
/** On the card and to the bot. `attentionText` adds what the user can do. */
const lostText = (job: BotJob): string => `${job.builderSessionId === UNKNOWN_BUILDER ? 'It can’t be told which of its sessions did this work' : 'The session that did this work is gone'}. What was still to be sent to it is kept, and went to no other session.`;
const HELD = 'A usage limit stopped it, and the user said it should not continue by itself. Ask them with ask_decision, with this job and continue_job in the option.';

export interface JobInput {
  projectRoot: string;
  title: string;
  brief: string;
  effort?: EffortLevel;
  after?: string;
  from?: string;
  /** The user asked for it and said not to merge it. */
  asksFirst?: boolean;
  scheduled?: boolean;
}

/** Nobody knows what became of it: a process of its own can outlive the app. */
const closedOn = (running: readonly string[]): string =>
  `When Vocs Code closed, this was still running in the background: ${some(running)}. It may not have finished. Message the job to check on it and carry on, or ask the user.`;

/** What stood still in this session, and in the job as a whole, does no more. Another of its sessions may still. */
function goesOn(job: BotJob, sessionId: string): void {
  const rest = (job.stalls ?? []).filter(({ key }) => !isStallOf(key, sessionId));
  if (rest.length) job.stalls = rest;
  else delete job.stalls;
}

function forgetBackground(job: BotJob, sessionId: string): void {
  const { [sessionId]: _gone, ...rest } = job.background ?? {};
  if (Object.keys(rest).length) job.background = rest;
  else delete job.background;
}

/** Its agent got this brief and began on it, or was stopped there. That it was written down is not enough: it may never have got through. */
function gotBrief(job: BotJob, items: readonly TranscriptItem[], brief: string): boolean {
  const at = items.findLastIndex((item) => item.kind === 'user' && !!item.bot && item.text.includes(brief));
  return at >= 0 && (!!job.halted || items.slice(at + 1).some((item) => item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'turn' && item.status !== 'interrupted'));
}

/** What its bot has not heard of yet. */
const since = (items: readonly TranscriptItem[], seen: string | undefined): TranscriptItem[] => items.slice(seen ? items.findIndex(({ id }) => id === seen) + 1 : 0);

/** How a session was left when the app closed, against what its bot has heard of. */
function lastTurn(job: BotJob, sessionId: string, items: readonly TranscriptItem[]) {
  const seen = items.findIndex((item) => item.id === job.seenTurns[sessionId]);
  const end = items.findLastIndex((item) => item.kind === 'turn');
  const turn = items[end];
  // Something was asked, said or done since, and no turn has closed it. A message that waited stands before the end of the turn it waited for.
  const open = items.slice(Math.max(seen, end) + 1).some(({ kind }) => kind === 'user' || kind === 'assistant' || kind === 'tool');
  // Some harnesses still close the turn when the app does.
  const cut = open || turn?.kind === 'turn' && end > seen && (turn.status === 'interrupted' || !!job.halted && turn.status === 'failed');
  return { seen, end, turn, open, cut };
}

/** What the agent said to finish each turn since the one its bot last heard of. A usage limit's own words are no answer, though Claude Code also writes them down as one. */
export function repliesSince(items: readonly TranscriptItem[], seen: string | undefined, now = Date.now()): string[] {
  const replies: string[] = [];
  let said: string[] = [];
  let last: LimitedTurn | undefined;
  const close = () => {
    const turn = last && usageLimitOf(last) ? last : undefined;
    const own = said.filter((text) => !turn || text.length > 400 || !turn.error?.includes(text) && !readUsageLimit(text, now));
    replies.push(...own.slice(-1));
    said = [];
  };
  for (const item of since(items, seen)) {
    if (item.kind === 'turn') {
      last = item;
      close();
    // Whatever the user wrote meanwhile waits for the next turn, so it takes nothing away from this one.
    } else if (item.kind === 'assistant' && item.phase !== 'commentary' && item.text.trim()) said.push(item.text.trim());
  }
  close();
  return replies;
}

/** What the user wrote to a job themselves, past its bot. */
const writtenSince = (items: readonly TranscriptItem[], seen: string | undefined, lost: ReadonlySet<string>): string[] =>
  since(items, seen).flatMap((item) => item.kind === 'user' && !item.bot && !item.routine && !lost.has(item.id) ? [item.text.trim() || '(something without words)'] : []);

/** Where a job's transcript shows that it made a worktree. Not every place that names one: a list of them names everybody's. */
function madeWorktrees(items: readonly TranscriptItem[]): string {
  return items.flatMap((item) => {
    if (item.kind !== 'tool') return [];
    const input = textsIn(item.input).join('\n');
    const said = [item.summary, item.output].flatMap((text) => text?.split('\n') ?? []);
    return [
      ...(/\bworktree\s+add\b/.test(input) || /worktree/i.test(item.name) ? [input] : []),
      ...said.filter((text) => /\b(?:preparing|creat(?:ed|ing))\b.*\bworktree\b|\bworktree(?:Path|Branch)\b/i.test(text))
    ];
  }).join('\n').replace(/\\+/g, '/').toLowerCase();
}

const joined = (texts: readonly string[], limit: number): string => texts.map((text) => shorten(text, Math.max(1000, limit / texts.length))).join('\n---\n');

export class BotJobs {
  private readonly lanes = new Lanes();
  /** Adding, moving and removing worktrees takes locks in the shared repository, so those take turns. */
  private readonly repos = new Lanes();
  /** Jobs being started or written to. They count as working before their session does. */
  private readonly holds = new Set<{ job: string }>();
  /** What the user wrote in a job's own session, until its session is at work on it. */
  private readonly typing = new Map<string, { job: string; sent?: boolean }>();
  /** What the user wrote to a job before the app closed that never got there. Its bot hears of that on its own. */
  private readonly lost = new Set<string>();
  /** Jobs whose harness refused what it was sent since they last worked, which the user is asked about. */
  private readonly refused = new Set<string>();
  /** Jobs that were stopped since they last worked. What is saved of that comes a moment later. */
  private readonly halts = new Set<string>();
  /** Sessions that were stopped, until that is on file. Each stop is its own, so an older one that is filed late takes nothing from a newer. */
  private readonly unfiled = new Map<string, symbol>();
  /** How often each job was stopped, for a session that is being opened for it meanwhile. */
  private readonly stops = new Map<string, number>();
  private readonly finishedTurns = new Map<string, TurnEnd>();
  /** The last turn each job session finished, until its report is on file. */
  private readonly reporting = new Map<string, string>();
  /** Jobs whose session was doing something of its own when there was something to send. They are tried again in a moment. */
  private readonly paused = new Set<string>();
  /** Jobs whose active turn is being interrupted to deliver a steering message. */
  private readonly interrupting = new Set<string>();
  /** Session id currently entering our own steer interrupt, so `halt()` does not mistake it for a user stop. */
  private steeringHalt?: string;
  /** 1-based outbox index of the latest steering entry for a job (ephemeral: after restart no turn is active). */
  private readonly steerAt = new Map<string, number>();
  /** Leading outbox entries currently being sent for a job, so newer steering entries stay distinct. */
  private readonly sendingOutbox = new Map<string, number>();
  /** Jobs whose past the app has not caught up with since it started. */
  private readonly behind = new Set<string>();
  /** What each session has in the background, as last noted with its job. */
  private readonly noted = new Map<string, string>();
  /** Sessions the user stopped, whose agent may still have something running. Nobody has to hear of that. */
  private readonly letGo = new Set<string>();
  /** Jobs that were told to look at what the app closed on. Forgotten again if that did not get through. */
  private readonly looked = new Set<string>();
  /** Jobs the user wants to go on without waiting for a usage limit. */
  private readonly hurried = new Set<string>();
  /** Sessions that were just refused at a usage limit, until that is saved. */
  private readonly refusing = new Set<string>();
  /** How often each job or one of its sessions was stopped, to see whether that happened during a step. */
  private readonly halted = new Map<string, number>();
  /** Jobs being stopped, from the click on. Nothing is sent to them. What they started may still write to their folder, so they keep their place until it has ended. */
  private readonly stopping = new Set<{ job: string }>();
  /** Stops that are not on file yet. They count all the same: the job does not go on by itself. `failed`: that could not be saved, and is tried again. */
  private readonly unsavedStops = new Set<{ job: string; save: () => Promise<unknown>; failed?: boolean }>();
  /** Calls off what is on its way to a job, up to the moment its agent gets it. One lasts until the next Stop. */
  private readonly calls = new Map<string, AbortController>();
  /** Stopped jobs whose processes could not be read, until they work again. */
  private readonly unsure = new Set<string>();
  /** Sessions where saving that failed. */
  private readonly unsaved = new Set<string>();
  /** Until the jobs of the last run are looked at, what was saved with them stands. */
  private recovering = true;
  private endingAt = 0;
  private readonly prSignatures = new Map<string, string>();
  private readonly watch: JobWatch;
  private readonly pr: JobPr;
  private readonly cleanup: JobCleanup;
  /** What the window was last shown of each job that only the running app knows. */
  private readonly shownLive = new Map<string, BotJobLive>();
  private settleTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private closed = false;
  /** Jobs the user asked something of while all automation is stopped, until that is done. */
  private readonly asked = new Set<string>();
  /** Reviews of these jobs. `holds`: a reviewer is at work, in the job's own place. `isActive`: one goes on by itself. */
  reviews?: MergeReviews & { holds(id: string): boolean; isActive(id: string): boolean; isGoing(id: string): boolean; stop(id: string, detail: string): Promise<unknown>; soon(): void; builderStopped(id: string): void; };

  /** Brings the user's own branch up to date after a merge. */
  sync?: LocalSync;

  constructor(
    private readonly ctx: BotContext,
    /** Saves news for the bot in one step with the change it is news of. */
    private readonly tell: (news: NewEvent | readonly NewEvent[], change?: (draft: BotState) => void) => Promise<void>,
    /** News a bot has not been given yet. */
    unheard: (botId: string) => readonly BotEvent[],
    /** Whether the user wrote something that has not reached the bot yet. */
    unread: (botId: string) => boolean,
    /** Whether the user changed the bot since its harness was told who it is. */
    outdated: (botId: string) => boolean,
    onLanded: (botId: string) => void,
    /** Whether nothing reaches this bot until the user writes to it. */
    private readonly deaf: (botId: string) => boolean,
    private readonly limits: BotLimits
  ) {
    this.watch = new JobWatch(ctx, {
      // A bot that waits for a usage limit, or that the user keeps from going on after one, deals with what it has after that.
      isExpected: (job) => !!this.reviews?.isActive(job.id) || this.continues(job) || !!ctx.bot(job.botId).held || limits.blocksChat(ctx.bot(job.botId)) || this.isHeld(job.id) || this.reports(job) || ctx.sessionsOf(job).some((meta) => this.finishedTurns.has(meta.id)),
      mayContinue: (job) => this.continues(job) && !limits.blocksJob(job),
      isStopped: (sessionId) => this.letGo.has(sessionId), tell
    });
    const { lanes, repos } = this;
    const lane = this.lane.bind(this);
    const warn = this.warn.bind(this);
    this.pr = new JobPr(ctx, {
      lanes, lane, warn, tell, unheard, unread, outdated, reviews: () => this.reviews, openJobs: (botId) => this.openJobs(botId),
      isBusy: (job) => this.isBusy(job), reports: (job) => this.reports(job), isWorking: (job) => this.isWorking(job), hasWork: (job) => this.hasWork(job),
      isStopUnsaved: (id) => this.isStopUnsaved(id), settleStops: (id) => this.settleStops(id), end: (id, outcome, summary) => this.end(id, outcome, summary)
    });
    this.cleanup = new JobCleanup(ctx, { lanes, repos, lane, warn, tell, launchNext: () => this.launchNext(), onLanded });
  }

  private warn(what: string) {
    return (error: unknown) => this.ctx.deps.log('warn', `bots: ${what}: ${errorMessage(error)}`);
  }

  /** Work on one job happens in order; a slow one never holds up another. */
  private lane(id: string, what: string, work: () => Promise<unknown>): void {
    void this.lanes.run(id, async () => { if (!this.closed) await work(); }).catch(this.warn(`${id} ${what}`));
  }

  close(): void {
    // What could not be saved when it changed gets one more try.
    for (const stop of this.unsavedStops) if (stop.failed) void stop.save().catch(this.warn(`${stop.job} stop`));
    this.noteAll();
    this.closed = true;
    this.cleanup.close();
    clearTimeout(this.settleTimer);
    clearInterval(this.pollTimer);
  }

  // ---- starting -------------------------------------------------------------------------------

  async start(botId: string, input: JobInput, also?: (draft: BotState) => void): Promise<BotJob> {
    if (input.after && this.ctx.findJob(input.after)?.botId !== botId) throw new Error(`There is no job ${input.after} to wait for.`);
    const at = this.ctx.now();
    const { projectRoot, title, brief, effort, after, from, asksFirst } = input;
    const { jobHarness, harness } = this.ctx.bot(botId);
    if ((jobHarness ?? harness) === 'antigravity' && input.scheduled) throw new Error('Antigravity jobs require a direct request of the user. Offer it with ask_decision, with start_job in the option.');
    const plain = !(await gitRoot(projectRoot));
    const job: BotJob = {
      ...(jobHarness ? { jobHarness } : {}),
      id: newId('job'), botId, title, brief, projectRoot, ...(effort ? { effort } : {}), ...(after ? { after } : {}), ...(from ? { from } : {}), ...(asksFirst ? { mayMerge: false } : {}), ...(plain ? { plain } : {}),
      createdAt: at, updatedAt: at, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}
    };
    this.asked.add(job.id);
    await this.ctx.update((draft) => { draft.jobs.push(job); also?.(draft); });
    this.launchReady(botId);
    return job;
  }

  /** Under a stop of everything, a job works only on what the user asked of it since. */
  private mayGo(id: string): boolean { return !this.ctx.automation.stopped || this.asked.has(id); }
  automationStopped(): void { this.asked.clear(); }

  /** Nothing of it runs, waits or is on its way. */
  isQuiet(job: BotJob): boolean { return !job.ended && !this.isStopping(job.id) && !this.hasWork(job) && !this.reports(job) && !this.isLost(job); }
  isOpenToMessages(job: BotJob): boolean { return !this.isStuck(job); }
  hasRoom(job: BotJob): boolean { return !this.mustWait(job); }
  isStopped(id: string): boolean { return this.isStopping(id) || this.halts.has(id) || !!this.ctx.findJob(id)?.stopped; }

  /** One more automatic step for a review. It counts like a follow-up of the bot. */
  async takeAutoTurn(id: string): Promise<boolean> {
    return await this.ctx.editJob(id, (draft) => {
      if (draft.autoTurns >= MAX_AUTO_TURNS || draft.checkFailures >= MAX_CHECK_FAILURES) return false;
      draft.autoTurns++;
      return true;
    }) ?? false;
  }

  /** One of its sessions is still at work. */
  private isBusy(job: BotJob): boolean { return this.ctx.sessionsOf(job).some((meta) => !this.ctx.settled(meta)); }

  /** A turn of one of its sessions is over, and its bot is about to hear of it. */
  private reports(job: BotJob): boolean { return this.behind.has(job.id) || job.sessionIds.some((id) => this.reporting.has(id)); }

  /** The user's own message is still on its way to it. */
  private isTyping(id: string): boolean { return [...this.typing.values()].some(({ job, sent }) => job === id && !sent); }

  private isHeld(id: string): boolean { return [...this.holds].some(({ job }) => job === id) || this.isTyping(id); }

  /** Its sessions that have not got what they are for. */
  private unbriefed(job: BotJob): SessionMeta[] { return this.ctx.sessionsOf(job).filter((meta) => job.briefs?.[meta.id] !== undefined); }

  /** At work, or about to be: something for it is on its way, or waits for a place. */
  private hasWork(job: BotJob): boolean { return this.isWorking(job) || isPaused(job) || !!job.outbox?.length || !this.isStuck(job) && !!this.unbriefed(job).length; }

  /** Nothing is sent to it until the user has settled something. One the app closed on can go on right away. */
  private isStuck(job: BotJob): boolean { return !!job.attention && job.attention.kind !== 'closed'; }

  /** Something is still to go to the session that did the work, and that one is gone. */
  private isLost(job: BotJob): boolean {
    const id = job.builderSessionId;
    return !!id && !job.ended && !this.ctx.builderOf(job)
      && (id === UNKNOWN_BUILDER || !!job.outbox?.length || job.briefs?.[id] !== undefined || this.continues(job) && !!job.paused?.sessions.includes(id));
  }

  /** The user is asked, and nothing goes to another session. */
  private async askAboutLost(id: string, announce = true): Promise<void> {
    const job = this.ctx.findJob(id);
    // It may have been settled, or asked, while this waited for its turn.
    if (!job || !this.isLost(job) || announce && this.isStuck(job)) return;
    this.hurried.delete(id);
    this.steerAt.delete(id);
    await this.needsUser(id, 'limit', lostText(job), announce);
  }

  /** A usage limit stopped it, and it goes on by itself. */
  private continues(job: BotJob): boolean { return isPaused(job) && !job.paused?.off && !this.isStopUnsaved(job.id); }

  /** Its place is taken from here on, not only once its session runs. */
  private async holding<T>(job: string, step: () => Promise<T>): Promise<T> {
    const hold = { job };
    this.holds.add(hold);
    try { return await step(); } finally { this.holds.delete(hold); }
  }

  isWorking(job: BotJob): boolean {
    return this.isHeld(job.id) || this.isBusy(job);
  }

  private openJobs(botId: string): BotJob[] { return this.ctx.state.jobs.filter((job) => job.botId === botId && !job.ended); }

  // Compute sessions have a separate durable journal, not a second local launch/recovery path.
  private readonly computeReservations = new Map<string, string>();
  private computeActive = false;
  private computeSlots(botId: string) {
    if (!this.computeActive) return 0;
    const ids = new Set<string>();
    for (const [id, owner] of this.computeReservations) if (owner === botId) ids.add(id);
    for (const meta of this.ctx.deps.sessions.list({ refreshGit: false })) {
      const tag = meta.bot;
      if (tag?.role === 'job' && tag.botId === botId && tag.jobId.startsWith('compute:') && !this.ctx.settled(meta)) ids.add(tag.jobId);
    }
    return ids.size;
  }
  computeCapacity(botId: string) {
    this.computeActive = true;
    const bot = this.ctx.bot(botId);
    const limit = bot.maxWorkingJobs ?? WORKING_JOBS.default;
    const used = this.openJobs(botId).filter(j => this.isWorking(j) || this.isStopping(j.id) || this.reviews?.holds(j.id)).length;
    return { limit, ready: !this.closed && !this.recovering && !this.ctx.automation.stopped && used + this.computeSlots(botId) < limit };
  }
  async withComputeSlot<T>(botId: string, id: string, step: () => Promise<T>) {
    if (!id.startsWith('compute:') || this.computeReservations.has(id) || !this.computeCapacity(botId).ready) throw Error('No host scheduler slot');
    this.computeReservations.set(id, botId);
    try { return await this.lanes.run(id, step); }
    finally { this.computeReservations.delete(id); this.launchNext(); }
  }

  onEvent(sessionId: string, event: SessionEvent): void {
    const owner = this.ctx.deps.sessions.get(sessionId)?.bot;
    if (owner?.role === 'job' && !owner.jobId.startsWith('compute:')) this.watch.onEvent(sessionId, event);
  }

  holdsBack(event: BotEvent): boolean { return this.watch.holdsBack(event); }

  live(job: BotJob, unread = this.ctx.state.events.some((event) => event.jobId === job.id && !event.quiet)): BotJobLive {
    const activeAt = this.watch.activeAt(job);
    const bot = this.ctx.state.bots.find((entry) => entry.id === job.botId);
    const chat = bot?.chatSessionId;
    const answering = chat ? this.ctx.deps.sessions.get(chat)?.status : undefined;
    const left = this.watch.left(job);
    const reviewing = !!this.reviews?.isGoing(job.id);
    const busy = this.isWorking(job) || reviewing || this.reports(job);
    const more = busy || answering === 'running' || answering === 'starting' || unread && !this.deaf(job.botId);
    // Also while its bot answers something else. Not once nothing can wake that bot: then it is the user's move after all.
    const holds = !!job.hold && !busy && !unread && !!chat && !bot?.archived && !this.deaf(job.botId);
    return { ...(this.isHeld(job.id) ? { starting: true } : {}), ...(reviewing ? { reviewing } : this.reviews?.isActive(job.id) ? { reviewPaused: true as const } : {}), ...(activeAt === undefined ? {} : { activeAt }), ...(holds ? { next: 'bot' as const } : more ? {} : { next: unread ? 'unread' as const : 'you' as const }), ...(this.watch.isStuck(job) ? { stuck: true } : {}), ...(left.length ? { left } : {}), ...(this.unsure.has(job.id) ? { unsure: true } : {}) };
  }

  /** Has the window drawn again if one of the jobs stands differently, or its last activity is a minute out. */
  showLive(): void {
    let news = false;
    const unread = new Set(this.ctx.state.events.flatMap((event) => event.quiet ? [] : event.jobId ?? []));
    for (const job of this.ctx.state.jobs) {
      if (job.ended) { this.shownLive.delete(job.id); continue; }
      const [now, before] = [this.live(job, unread.has(job.id)), this.shownLive.get(job.id)];
      if (before && now.starting === before.starting && now.next === before.next && now.stuck === before.stuck && now.unsure === before.unsure && now.left?.join() === before.left?.join() && (now.activeAt === undefined) === (before.activeAt === undefined) && (now.activeAt ?? 0) - (before.activeAt ?? 0) < 60_000) continue;
      this.shownLive.set(job.id, now);
      news = true;
    }
    if (news) this.ctx.deps.changed();
  }

  /** Whether this job has to wait: for a place among the ones that work at once, or for the one in its folder. */
  private mustWait(job: BotJob): boolean {
    const takesPlace = (other: BotJob) => this.isWorking(other) || this.isStopping(other.id) || !!this.reviews?.holds(other.id);
    if (takesPlace(job)) return false;
    const limit = this.ctx.bot(job.botId).maxWorkingJobs ?? WORKING_JOBS.default;
    if (this.openJobs(job.botId).filter(takesPlace).length + this.computeSlots(job.botId) >= limit) return true;
    // Without worktrees to keep them apart, jobs in one folder take turns, whichever bot they belong to.
    return !!job.plain && this.ctx.state.jobs.some((other) => other.plain && !other.ended && samePath(other.projectRoot, job.projectRoot) && (this.isWorking(other) || this.isStopping(other.id)));
  }

  /** Aborts when the job is stopped. Take it before the first wait of what leads to a message. */
  private untilStopped(id: string): AbortSignal {
    if (this.isStopping(id)) throw new Stopping();
    const call = this.calls.get(id) ?? new AbortController();
    this.calls.set(id, call);
    return call.signal;
  }

  private isStopping(id: string): boolean { return [...this.stopping].some(({ job }) => job === id); }

  private isStopUnsaved(id: string): boolean { return [...this.unsavedStops].some(({ job }) => job === id); }

  /** Saves a stop, which counts from here on and not only once it is on file. Throws if that fails, and then tries again by itself. */
  private async saveStop<T>(job: string, save: () => Promise<T>): Promise<T> {
    const stop: { job: string; save: () => Promise<T>; failed?: boolean } = { job, save };
    this.unsavedStops.add(stop);
    const again = () => setTimeout(() => {
      if (this.closed || !this.unsavedStops.has(stop)) return;
      void save().then(() => { if (this.unsavedStops.delete(stop)) this.launchNext(); }, (error: unknown) => { this.warn(`${job} stop`)(error); again(); });
    }, this.ctx.waits.retryMs).unref?.();
    try {
      const result = await save();
      this.unsavedStops.delete(stop);
      return result;
    } catch (error) {
      stop.failed = true;
      again();
      throw error;
    }
  }

  /** Before anything that is to stand after the stop: what the stop took back must not come along, nor may its next try take back what comes now. */
  private async settleStops(id: string): Promise<void> {
    if (!this.isStopUnsaved(id)) return;
    const until = this.untilStopped(id);
    for (const stop of this.unsavedStops) if (stop.job === id) {
      await stop.save();
      this.unsavedStops.delete(stop);
    }
    until.throwIfAborted();
  }

  /** Lets waiting jobs work while there is room: what open jobs still have to be told first, then new ones with nothing left to wait for. */
  launchReady(botId: string): void {
    if (this.closed || !this.ctx.state.bots.some((bot) => bot.id === botId && !bot.archived)) return;
    const jobs = this.openJobs(botId).filter(({ id }) => this.mayGo(id) && !this.isStopping(id) && !this.isStopUnsaved(id));
    for (const job of jobs) if (this.isLost(job) && !this.isStuck(job) && !this.behind.has(job.id)) this.lane(job.id, 'lost session', () => this.askAboutLost(job.id));
    // What a usage limit stopped goes on before anything new starts.
    const first = this.continueLimited(jobs);
    for (const job of jobs) {
      this.dispatchSteer(job.id);
      if (job.paused || this.isStuck(job) || this.isLost(job) || this.behind.has(job.id) || this.paused.has(job.id) || this.isWorking(job) || this.mustWait(job)) continue;
      const unbriefed = this.unbriefed(job);
      if (!unbriefed.length && !job.outbox?.length || !this.limits.takeJob(job)) continue;
      if (unbriefed.length) for (const meta of unbriefed) this.brief(job, meta);
      else this.begin(job.id, 'follow-up', () => this.sendOutbox(job.id));
    }
    for (const job of jobs) {
      if (job.sessionIds.length || job.attention || this.behind.has(job.id) || this.isHeld(job.id)) continue;
      const before = job.after ? this.ctx.findJob(job.after) : undefined;
      if (before && !before.ended) continue;
      if (before?.ended?.outcome === 'dropped') {
        this.lane(job.id, 'wait', () => this.needsUser(job.id, 'start', `“${before.title}”, which it was waiting for, was dropped.`));
        continue;
      }
      if (this.mustWait(job) || !this.hurried.delete(job.id) && (first || !this.limits.takeJob(job))) continue;
      this.begin(job.id, 'launch', () => this.launch(job.id));
    }
  }

  // ---- usage limits ---------------------------------------------------------------------------

  /** Carries on what a usage limit stopped, once that is over. Says whether some of it can go but hasn't yet. */
  private continueLimited(jobs: readonly BotJob[]): boolean {
    let waiting = false;
    for (const job of jobs) {
      const sessions = this.ctx.sessionsOf(job);
      const hurried = this.hurried.has(job.id);
      // By itself it lets its work in the background end first, which mostly brings its agent on anyway. The user need not wait for that.
      const busy = hurried ? this.isHeld(job.id) || sessions.some(inTurn) : this.isWorking(job);
      if (!this.continues(job) || this.isStuck(job) || this.isLost(job) || this.behind.has(job.id) || busy || sessions.some(({ status }) => status === 'awaiting')) continue;
      if (!hurried && this.limits.blocksJob(job)) continue;
      if (this.paused.has(job.id) || this.mustWait(job) || !hurried && !this.limits.takeJob(job)) { waiting = true; continue; }
      this.hurried.delete(job.id);
      this.begin(job.id, 'continue', () => this.carryOn(job.id, hurried));
    }
    return waiting;
  }

  /** In the sessions that were refused, so each goes on from its own context in its own worktree. */
  private async carryOn(id: string, hurried: boolean): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job || !this.continues(job) || this.isStuck(job)) return;
    const halted = this.halted.get(id);
    try {
      const refused = this.ctx.sessionsOf(job).filter((meta) => job.paused?.sessions.includes(meta.id));
      if (!refused.length) throw new Error(GONE);
      for (const meta of refused) {
        // Telling the one before takes a moment, and the user can stop or hold it in that time.
        const now = this.ctx.findJob(id);
        if (!now || !this.continues(now) || this.isStuck(now) || this.halted.get(id) !== halted || !now.paused?.sessions.includes(meta.id)) continue;
        if (hurried ? inTurn(meta) || meta.status === 'awaiting' : !this.ctx.settled(meta) || this.limits.blocksSession(meta)) continue;
        // What its bot wrote meanwhile goes with it.
        if (job.outbox?.length && meta.id === job.builderSessionId) { if (!await this.sendOutbox(id) && hurried) this.hurried.add(id); }
        else await this.send(job, meta, [this.lookFirst(id), LIMIT_OVER].filter((part) => part !== undefined).join('\n\n'), 'message');
      }
      // Its session took it off the list as it began, and until that is saved it looks as if it still waits.
      await this.ctx.deps.store.flush();
    } catch (error) {
      if (hurried && error instanceof AtWork) this.hurried.add(id);
      await this.notTold(id, error, halted);
    }
  }

  /** `halted`: how often it had been stopped before that was tried. */
  private async notTold(id: string, error: unknown, halted: number | undefined): Promise<void> {
    if (error instanceof Stopping) return;
    if (error instanceof AtWork) this.pause(id);
    // Not when it was stopped just then: that needs nothing from the user.
    else if (this.halted.get(id) === halted) await this.refuse(id, `It could not be told to carry on: ${errorMessage(error)}`);
  }

  /** One of its sessions was refused. Saved at once, so that a restart knows what was interrupted. */
  async limited(id: string, meta: SessionMeta, limit: UsageLimit, at?: number): Promise<void> {
    this.hurried.delete(id);
    this.refusing.add(meta.id);
    try {
      await this.limits.hit(meta, limit, (draft) => {
        const job = draft.jobs.find((entry) => entry.id === id);
        if (!job || job.ended || job.halted) return;
        // Another of its sessions may have been refused before, and the user may have put it on hold since.
        job.paused = { ...job.paused, at: this.ctx.now(), sessions: [...new Set([...(job.paused?.sessions ?? []), meta.id])] };
        // A reset must not generate a fresh Antigravity prompt on its own.
        if (meta.config.harness === 'antigravity') job.paused.off = true;
      }, at);
      this.unsaved.delete(meta.id);
    } catch (error) {
      this.unsaved.add(meta.id);
      throw error;
    } finally {
      this.refusing.delete(meta.id);
    }
  }

  /** The user wants it tried right now, whatever is known about the limit. */
  async continueNow(id: string): Promise<string> {
    await this.settleStops(id);
    const job = this.ctx.job(id);
    if (!this.limits.shown(job).limit) throw new Error('It is not waiting for a usage limit any more.');
    if (this.isStuck(job)) throw new Error('It needs something else from you first.');
    this.asked.add(id);
    this.touch(id);
    await this.ctx.editJob(id, (draft) => { delete draft.paused?.off; });
    this.hurried.add(id);
    const waits = this.mustWait(this.ctx.job(id));
    this.launchReady(job.botId);
    return waits ? 'It goes on as soon as there is room' : job.sessionIds.length ? 'Continuing' : 'Starting';
  }

  /** The user wants to decide themselves when it goes on. */
  async hold(id: string): Promise<string> {
    this.touch(id);
    this.hurried.delete(id);
    const held = await this.ctx.editJob(id, (draft) => {
      if (draft.paused) draft.paused.off = true;
      return !!draft.paused;
    });
    if (!held) throw new Error('It is not waiting for a usage limit any more.');
    this.launchNext();
    return 'It stays paused until you continue it';
  }

  /** Its bot leaves it at rest on purpose. It sends nothing and stops nothing, so whatever goes on in the job ends it. */
  async putOnHold(id: string, why: string): Promise<string> {
    await this.settleStops(id);
    await this.ctx.editJob(id, (job) => {
      const sessions = this.ctx.sessionsOf(job);
      if (job.ended) throw new Error('That job has ended.');
      if (!job.sessionIds.length) throw new Error('It has not started yet. A job that is to start after another one names it in after.');
      if (job.attention || sessions.some(({ status }) => status === 'awaiting')) throw new Error('It needs the user, and a hold would hide that. list_jobs says what for.');
      if (isPaused(job)) throw new Error('A usage limit keeps it waiting already.');
      if (job.mergeRequest) throw new Error('You asked to merge it. If it should not merge yet, call stop_job first.');
      if (this.isWorking(job) || job.outbox?.length || Object.keys(job.briefs ?? {}).length || sessions.some((meta) => isWorking(meta))) throw new Error('It is still at work. Hold it once it has reported.');
      job.hold = { why: why.replace(/\s+/g, ' ').replace(/\.$/, ''), at: this.ctx.now() };
    });
    this.showLive();
    return `Its card now says: “${holdLine(this.ctx.job(id))}”. Nothing starts it again by itself: message it once that is over.`;
  }

  private begin(id: string, what: string, step: () => Promise<unknown>): void {
    if (this.isStopping(id) || this.isStopUnsaved(id)) return;
    // Not after an error: a job whose trouble can't even be saved would start over at once, again and again.
    void this.holding(id, () => this.lanes.run(id, async () => { if (!this.closed) await step(); })).then(() => this.passOn(id)).catch(this.warn(`${id} ${what}`));
  }

  /** If this job didn't get going after all, its place is free for the next one. */
  private passOn(id: string): void {
    const job = this.ctx.findJob(id);
    if (!job || !this.isWorking(job)) this.launchNext();
    else if (this.hasPendingSteer(job)) this.steer(id);
  }

  /** A place came free, in this bot's jobs or in a folder another bot's jobs wait for. */
  private launchNext(): void { for (const bot of this.ctx.state.bots) this.launchReady(bot.id); }

  private async launch(id: string): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job || job.ended || job.sessionIds.length || !this.mayGo(id)) return;
    const stops = this.stops.get(id);
    try {
      const bot = this.ctx.bot(job.botId);
      if (!(await onDisk(job.projectRoot))) throw new Error('The project folder is missing.');
      const root = await gitRoot(job.projectRoot);
      const base = root ? await projectBase(root, job.from, true) : null;
      if (root && !base) throw new Error(job.from ? `There is no branch ${job.from} to start from.` : 'This repository has no commits yet.');
      const meta = await this.inTurn(root ?? job.projectRoot, id, () => this.ctx.deps.sessions.createForBot({
        title: job.title,
        config: { ...this.config(bot, job), useWorktree: !!root },
        ...(base && base.ref !== 'HEAD' ? { worktreeBase: base.ref } : {})
      }, { botId: bot.id, role: 'job', jobId: id }));
      await this.ctx.editJob(id, (draft) => {
        draft.sessionIds.push(meta.id);
        draft.builderSessionId = meta.id;
        draft.briefs = { [meta.id]: job.brief };
        if (meta.worktreeBranch) draft.worktree = { path: meta.cwd, branch: meta.worktreeBranch, base: base?.sha ?? null };
      });
      if (this.stops.get(id) === stops) this.brief(this.ctx.job(id), meta);
      else await this.stopped(id);
    } catch (error) {
      await this.needsUser(id, 'start', `It could not start: ${errorMessage(error)}`);
    }
  }

  /** Opens a worktree when it is its turn. One that takes forever is still waited for here, but no longer by the rest of the project. */
  private async inTurn<T>(root: string, id: string, open: () => Promise<T>): Promise<T> {
    let opened: Promise<T> | undefined;
    await this.repos.run(worktreeKey(root), async () => {
      const work = opened = open();
      const over = await within(work.then(() => true, () => true), this.ctx.waits.stuckMs);
      if (!over) this.ctx.deps.log('warn', `bots: ${id} still has no worktree in ${root}, so other jobs there go first`);
    });
    if (!opened) throw new Error('It did not get its turn.');
    return opened;
  }

  /** Another go at a job that could not start: with a new session, or with those that never got what they are for. */
  async retryStart(id: string): Promise<void> {
    if (this.isStopUnsaved(id)) await this.settleStops(id);
    this.asked.add(id);
    this.touch(id);
    const job = await this.ctx.editJob(id, (draft) => { delete draft.attention; delete draft.after; return draft; });
    if (job) this.launchReady(job.botId);
  }

  private config(bot: Bot, job: BotJob, call: { effort?: EffortLevel } = {}) {
    const settings = this.ctx.deps.settings();
    // Saved with the session, so that a default changed later leaves one that runs alone.
    const { harness, model, effort } = resolveRoleSession('builder', job, bot, settings, call);
    return {
      harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}), projectRoot: job.projectRoot,
      permissionMode: closestPermissionMode(harness, bot.permissionMode), branchPrefix: resolveNewSessionDefaults(settings, job.projectRoot).branchPrefix
    };
  }

  /** It was stopped while a session was being opened for it, so that one waits for the user. */
  private stopped(id: string): Promise<unknown> {
    return this.ctx.editJob(id, (draft) => { draft.attention ??= { kind: 'start', text: NEVER_TOLD, at: this.ctx.now() }; });
  }

  private refuse(id: string, text: string): Promise<void> {
    this.refused.add(id);
    return this.needsUser(id, 'start', text);
  }

  private pause(id: string): void {
    this.paused.add(id);
    setTimeout(() => {
      this.paused.delete(id);
      this.launchNext();
    }, this.ctx.waits.pauseMs).unref?.();
  }

  private briefed(id: string, sessionId: string): Promise<unknown> {
    return this.ctx.editJob(id, (draft) => { if (draft.briefs) delete draft.briefs[sessionId]; }).catch(this.warn(`${id} brief`));
  }

  /** The session is already open and shown; only its first turn is still on its way. */
  private brief(job: BotJob, meta: SessionMeta): void {
    void this.holding(job.id, async () => {
      await this.send(job, meta, [this.lookFirst(job.id), job.briefs?.[meta.id] ?? job.brief].filter((part) => part !== undefined).join('\n\n'), 'brief');
      // Its turn can be over before this is saved, and until then it looks as if it had yet to be told.
      await this.briefed(job.id, meta.id);
    })
      .catch((error: unknown) => error instanceof Stopping ? this.stopped(job.id) : error instanceof AtWork ? this.pause(job.id) : this.refuse(job.id, `Its session could not start working: ${errorMessage(error)}`))
      .then(() => this.passOn(job.id)).catch(this.warn(`${job.id} brief`));
  }

  private send(job: BotJob, meta: SessionMeta, text: string, kind: 'brief' | 'message', signal?: AbortSignal, until = this.untilStopped(job.id)): Promise<void> {
    until.throwIfAborted();
    // It keeps what it was to be told, for when that is allowed again.
    if (!this.mayGo(job.id)) throw new AtWork();
    const { sessions } = this.ctx.deps;
    const state = sessions.routineState(meta.id, 'bot');
    if (state === 'missing' || state === 'unsupported') throw new Error(GONE);
    // Never handed over to wait there: a session forgets what waits for it when it stops, or the app closes.
    if (state === 'busy' || state === 'blocked' && sessions.isPassing(meta.id)) throw new AtWork();
    if (state === 'blocked') throw new Error('Its session is waiting for the user, who sees that above the message box. Don’t ask them again.');
    return sessions.deliverBot(meta.id, text, { name: this.ctx.bot(job.botId).name, kind, title: job.title }, 'now', { signal: signal ? AbortSignal.any([signal, until]) : until, handOff: () => undefined });
  }

  /** Another session in the same worktree, such as a fresh reviewer. */
  async addSession(id: string, brief: string, { effort, byUser }: { effort?: EffortLevel; byUser: boolean }): Promise<void> {
    if (this.isStopping(id)) throw new Stopping();
    const stops = this.stops.get(id);
    if (this.isStopUnsaved(id)) await this.settleStops(id);
    this.asked.add(id);
    this.touch(id);
    // Not after a clean-up that is under way.
    if (this.ctx.job(id).ended) throw new Error('That job is not open.');
    await this.lanes.run(id, async () => {
      const job = this.ctx.job(id);
      if (job.ended || !job.sessionIds.length) throw new Error('That job is not open.');
      if (job.paused?.off && !byUser) throw new Error(HELD);
      if (this.continues(job) || this.limits.blocksJob(job)) throw new Error('A usage limit is reached, so nothing new starts there until it resets.');
      if (this.mustWait(job)) throw new Error('Other jobs are already working. Try again when one of them has reported.');
      await this.spend(job, byUser);
      const bot = this.ctx.bot(job.botId);
      const meta = await this.ctx.deps.sessions.createForBot({
        title: `${job.title} · session ${job.sessionIds.length + 1}`, config: { ...this.config(bot, job, effort ? { effort } : {}), useWorktree: false },
        ...(job.worktree ? { checkoutBranch: job.worktree.branch } : {})
      }, { botId: bot.id, role: 'job', jobId: id });
      await this.ctx.editJob(id, (draft) => {
        draft.sessionIds.push(meta.id);
        draft.briefs = { ...draft.briefs, [meta.id]: brief };
        draft.ownBriefs = { ...draft.ownBriefs, [meta.id]: brief };
        withdraw(draft);
        if (!byUser) draft.autoTurns++;
      });
      if (this.stops.get(id) === stops) this.brief(this.ctx.job(id), meta);
      else {
        await this.stopped(id);
        throw new Error('The job was stopped.');
      }
    });
  }

  // ---- following up ---------------------------------------------------------------------------

  /** The bot may carry a job on by itself only so far. */
  private async spend(job: BotJob, byUser: boolean): Promise<void> {
    if (byUser || job.autoTurns < MAX_AUTO_TURNS && job.checkFailures < MAX_CHECK_FAILURES) return;
    await this.needsUser(job.id, 'limit', job.checkFailures >= MAX_CHECK_FAILURES ? `Its checks failed ${job.checkFailures} times in a row.` : 'It has gone back and forth without finishing.', false);
    throw new Error('This job needs the user now. Ask them how to go on with ask_decision, with this job and continue_job in the option.');
  }

  /** Whether the job has a steering message waiting beyond any outbox batch already being sent. */
  private hasPendingSteer(job: BotJob): boolean {
    const sent = this.sendingOutbox.get(job.id) ?? 0;
    const target = Math.min(this.steerAt.get(job.id) ?? 0, job.outbox?.length ?? 0);
    return target > sent;
  }

  /** Cuts short a job's active turn so a steering message in its outbox goes out right away. */
  private steer(id: string): void {
    if (this.closed || this.interrupting.has(id) || !this.mayGo(id)) return;
    const job = this.ctx.findJob(id);
    if (!job || job.ended || job.paused || this.isStuck(job) || this.behind.has(id) || this.paused.has(id) || this.isHeld(id) || !this.hasPendingSteer(job)) return;
    if (this.continues(job) || this.limits.blocksJob(job)) return;
    const meta = this.ctx.builderOf(job);
    if (!meta || meta.status !== 'running' || this.ctx.deps.sessions.routineState(meta.id, 'bot') !== 'busy') return;
    this.interrupting.add(id);
    let stop: Promise<void>;
    this.steeringHalt = meta.id;
    try { stop = this.ctx.deps.sessions.interrupt(meta.id); } finally { this.steeringHalt = undefined; }
    void stop
      .catch(this.warn(`${id} steer`))
      .finally(() => {
        this.interrupting.delete(id);
        this.dispatchSteer(id);
      });
  }

  /** Delivers a waiting steering message as soon as the interrupted turn settles to idle. */
  private dispatchSteer(id: string): void {
    const job = this.ctx.findJob(id);
    if (!job || job.ended || job.paused || !this.mayGo(id) || this.isStuck(job) || this.behind.has(id) || this.paused.has(id) || this.interrupting.has(id)) return;
    const meta = this.ctx.builderOf(job);
    if (!meta || !this.hasPendingSteer(job) || !this.ctx.settled(meta) || this.isHeld(id) || job.briefs?.[meta.id] !== undefined) return;
    if (this.mustWait(job) || this.continues(job) || !this.limits.takeJob(job)) return;
    this.begin(id, 'follow-up', () => this.sendOutbox(id));
  }

  /** `byUser`: this turn answers something the user wrote, so it does not count against the bot. */
  async message(id: string, text: string, { effort, mode = 'steer', byUser, now }: { effort?: EffortLevel; mode?: 'steer' | 'queue'; byUser: boolean; /** Never kept for later, and not sent if this names a reason at the last moment. */ now?: { against(): Promise<string | undefined>; signal: AbortSignal } }): Promise<string> {
    await this.settleStops(id);
    const job = this.ctx.job(id);
    if (job.ended && job.cleanup?.state !== 'blocked') throw new Error('That job has ended. Start a new one.');
    if (this.cleanup.hangs(id)) throw new Error('Its last clean-up has not let go of its folder yet. Restart Vocs Code first.');
    if (!job.sessionIds.length) throw new Error('It has not started yet.');
    if (job.paused?.off && !byUser) throw new Error(HELD);
    if (!now) this.asked.add(id);
    this.touch(id);
    const until = this.untilStopped(id);
    await this.spend(job, byUser);
    until.throwIfAborted();
    if (!this.ctx.builderOf(job)) {
      if (now) throw new Error(GONE);
      // One that ended stays ended: opening it again would bring nobody back.
      if (job.ended) throw new Error(GONE);
      await this.ctx.editJob(id, (draft) => {
        draft.outbox = [...draft.outbox ?? [], { text, ...(effort ? { effort } : {}) }];
        if (!byUser) draft.autoTurns++;
      });
      await this.askAboutLost(id, false);
      return `Not sent. This job needs the user. Its card says: ${attentionText({ kind: 'limit', text: lostText(job), at: 0 })} If they want to go on in this job, stop_job lets go of what was kept, and add_session opens a new session on the same work.`;
    }
    // Kept with the job until its turn is over: what waits in a session is gone when the app closes.
    const steer = mode === 'steer' && this.ctx.builderOf(job)?.config.harness !== 'antigravity';
    const working = this.isWorking(job);
    const full = this.mustWait(job);
    // What waits already was said first, so it gets there first.
    const limited = this.continues(job) || this.limits.blocksJob(job);
    const waits = working || full || limited || !!job.outbox?.length;
    if (now && waits) throw new AtWork(WAITS);
    const entry = { text, ...(effort ? { effort } : {}) };
    const deliver = async (): Promise<string> => {
      let counted = false;
      try {
        // Open again before it hears: a quick turn is over before this returns, and an ended job reports nothing.
        const queued = await this.ctx.editJob(id, (draft) => {
          delete draft.ended;
          delete draft.cleanup;
          delete draft.sync;
          if (draft.keep) draft.kept = true;
          delete draft.keep;
          delete draft.discard;
          delete draft.agreed;
          delete draft.attention;
          delete draft.hold;
          // It is carried on from here.
          delete draft.paused?.off;
          // What it called ready is about to change.
          withdraw(draft);
          if (waits) draft.outbox = [...draft.outbox ?? [], entry];
          if (!byUser) draft.autoTurns++;
          return draft.outbox?.length ?? 0;
        });
        counted = true;
        const typing = this.isTyping(id);
        if (waits && steer && !limited && !typing && queued) this.steerAt.set(id, queued);
        if (waits) {
          if (steer && working && !full && !limited && !typing) {
            const current = this.ctx.job(id);
            const meta = this.ctx.builderOf(current);
            if (meta && this.ctx.settled(meta) && !this.isHeld(id)) {
              this.dispatchSteer(id);
              return job.outbox?.length ? 'Sent, together with what still waited for it. You’ll be told when it reports.' : 'Sent. You’ll be told when it reports.';
            }
            const state = meta ? this.ctx.deps.sessions.routineState(meta.id, 'bot') : undefined;
            if (meta && meta.status !== 'awaiting' && (state === 'busy' || meta.status === 'starting' || this.isHeld(id))) {
              this.steer(id);
              return STEERING;
            }
            this.launchReady(job.botId);
            return meta?.status === 'awaiting' ? WAITS_USER : WAITS;
          }
          // It may have become free while that was saved.
          this.launchReady(job.botId);
          return working ? WAITS : limited ? LIMITED : full ? 'Other jobs are working already, so it gets your message as soon as there is room.' : 'Sent, together with what still waited for it. You’ll be told when it reports.';
        }
        const against = await now?.against();
        if (against) throw new Error(against);
        await this.follow(job, entry, until, now?.signal);
        return 'Sent. You’ll be told when it reports.';
      } catch (error) {
        if (error instanceof AtWork && !now) {
          // The user got there first, or it is compacting.
          const queued = await this.ctx.editJob(id, (draft) => {
            draft.outbox = [...draft.outbox ?? [], entry];
            return draft.outbox.length;
          });
          const meta = this.ctx.builderOf(this.ctx.job(id));
          if (steer && !this.isTyping(id) && meta && meta.status !== 'awaiting' && this.ctx.deps.sessions.routineState(meta.id, 'bot') === 'busy') {
            if (queued) this.steerAt.set(id, queued);
            this.steer(id);
            return STEERING;
          }
          this.pause(id);
          return WAITS;
        }
        const { ended, cleanup, attention, hold, paused, keep, discard, agreed } = job;
        await this.ctx.editJob(id, (draft) => { Object.assign(draft, { ...(ended ? { ended } : {}), ...(cleanup ? { cleanup } : {}), ...(keep ? { keep } : {}), ...(discard ? { discard } : {}), ...(agreed ? { agreed } : {}), ...(attention ? { attention } : {}), ...(hold ? { hold } : {}), ...(paused?.off && draft.paused ? { paused } : {}) }); if (now && counted) draft.autoTurns--; });
        throw error;
      }
    };
    if (waits) return deliver();
    try { return await this.holding(id, deliver); } finally { this.passOn(id); }
  }

  private async follow(job: BotJob, { text, effort }: { text: string; effort?: EffortLevel }, until: AbortSignal, signal?: AbortSignal): Promise<void> {
    const meta = this.ctx.builderOf(job);
    if (!meta) throw new Error(GONE);
    if (effort && this.ctx.settled(meta)) await this.ctx.deps.sessions.setEffort(meta.id, effort).catch(this.warn(`${job.id} effort`));
    // One that was stopped before it knew what it is for hears that first.
    const brief = job.briefs?.[meta.id];
    await this.send(job, meta, [this.lookFirst(job.id), job.paused?.sessions.includes(meta.id) ? LIMIT_OVER : undefined, brief, text].filter((part) => part !== undefined).join('\n\n'), 'message', signal, until);
    if (brief !== undefined) await this.briefed(job.id, meta.id);
  }

  /** Everything that waited, as one message. Says whether it was sent, or needs no other try. */
  private async sendOutbox(id: string): Promise<boolean> {
    const job = this.ctx.findJob(id);
    const waiting = job?.outbox ?? [];
    if (!job || !waiting.length || job.ended) return true;
    const effort = waiting.findLast((entry) => entry.effort)?.effort;
    const halted = this.halted.get(id);
    this.sendingOutbox.set(id, waiting.length);
    try {
      await this.follow(job, { text: waiting.map((entry) => entry.text).join('\n\n'), ...(effort ? { effort } : {}) }, this.untilStopped(id));
      // Another may have come in meanwhile.
      await this.ctx.editJob(id, (draft) => {
        const rest = draft.outbox?.slice(waiting.length) ?? [];
        if (rest.length) draft.outbox = rest;
        else delete draft.outbox;
      });
      const remaining = (this.steerAt.get(id) ?? 0) - waiting.length;
      if (remaining > 0) this.steerAt.set(id, remaining);
      else this.steerAt.delete(id);
      return true;
    } catch (error) {
      await this.notTold(id, error, halted);
      return !(error instanceof AtWork);
    } finally {
      this.sendingOutbox.delete(id);
    }
  }

  /** Where it stands, for its bot. A stop is on file only once Git and GitHub were asked too, and until then the job looks as if it waits for the bot. */
  line(job: BotJob, bot: Bot): string {
    const sessions = job.sessionIds.filter((id) => this.unfiled.has(id) && (this.behind.has(job.id) || this.reporting.has(id)));
    const stopped = !job.ended && !this.isTyping(job.id) && (this.recovering && job.halted || !!sessions.length);
    const shown = this.limits.shown(job);
    return jobLine(job.hold && !job.ended ? { ...shown, live: this.live(job) } : shown, this.ctx.sessionsOf(job), bot, stopped ? `${sessions.length && sessions.length < job.sessionIds.length ? 'One of its sessions' : 'It'} was stopped. What it said until then follows later.` : undefined);
  }

  /** What a job has to look at before it goes on from where the app closed on it, whichever of its sessions goes first. */
  lookFirst(id: string): string | undefined {
    const job = this.ctx.findJob(id);
    if (!job || this.looked.has(id)) return;
    // Until the app has caught up with the last run, that is still saved as running.
    const before = this.recovering || this.behind.has(id) ? Object.values(job.background ?? {}).flat().map(({ label }) => label) : [];
    const running = new Set([...Object.values(job.cutOff ?? {}).flat(), ...before]);
    return running.size ? lookFirst([...running]) : undefined;
  }

  /** Stops its sessions, and takes back what the bot asked to merge and what was still to be sent. Says whether it was going to merge by itself. */
  async stop(id: string, byUser = false): Promise<boolean> {
    const stopping = { job: id };
    this.stopping.add(stopping);
    this.calls.get(id)?.abort(new Stopping());
    this.calls.delete(id);
    try { return await this.stopNow(id, byUser); } finally {
      this.stopping.delete(stopping);
      this.launchNext();
      this.showLive();
      // It may have waited for this to be over.
      this.reviews?.soon();
    }
  }

  private async stopNow(id: string, byUser: boolean): Promise<boolean> {
    this.stops.set(id, (this.stops.get(id) ?? 0) + 1);
    const review = this.endReview(id, 'The job was stopped.');
    this.countHalt(id);
    this.interrupting.delete(id);
    this.steerAt.delete(id);
    for (const sessionId of this.ctx.job(id).sessionIds) this.release(sessionId);
    let unsaved: unknown;
    // By the time it is tried again the job can be gone, with its bot, and then there is nothing left to save.
    const held = await this.saveStop(id, async () => this.askFirst([this.ctx.findJob(id)].filter((job) => job !== undefined), byUser, (job) => {
      withdraw(job);
      // What was kept for a session that is gone goes with the stop, so nothing is left to ask.
      if (this.isLost(job) && job.attention?.text === lostText(job)) delete job.attention;
      delete job.outbox;
      delete job.hold;
      // Its bot can't take away what the user said about it.
      if (byUser || !job.paused?.off) delete job.paused;
      delete job.background;
      job.halted = true;
      job.stopped = true;
      if (Object.keys(job.briefs ?? {}).length) job.attention ??= { kind: 'start', text: NEVER_TOLD, at: this.ctx.now() };
    })).catch((error: unknown) => { unsaved = error; return false; });
    const { endStarted, sessions } = this.ctx.deps;
    const stopSession = (sessionId: string) => sessions.stop(sessionId);
    this.unsure.delete(id);
    const { sessionIds } = this.ctx.job(id);
    const leases = sessionIds.map((sessionId) => sessions.keepLease(sessionId));
    try {
      if (!endStarted) for (const sessionId of sessionIds) await stopSession(sessionId);
      else if (sessionIds.length && !await endStarted(sessionIds, stopSession) && this.ctx.findJob(id)?.stopped) this.unsure.add(id);
    } finally {
      for (const release of leases) release();
    }
    // Nothing that was on its way there arrives any more, even if a harness that hangs never says so.
    for (const hold of this.holds) if (hold.job === id) this.holds.delete(hold);
    await review;
    if (unsaved !== undefined) throw new Error(`It was stopped, but that could not be saved: ${errorMessage(unsaved)} The app tries again by itself. If Vocs Code closes before that, the job may go on.`);
    return held;
  }

  private async endReview(id: string, why: string): Promise<void> {
    await this.reviews?.stop(id, why).catch(this.warn(`${id} review`));
  }

  private countHalt(id: string): void { this.halted.set(id, (this.halted.get(id) ?? 0) + 1); }

  /** Someone stopped one of its sessions. Saved too, so that nobody carries it on after a restart. `midTurn`: that ended a turn, which is still to be told. */
  halt(id: string, sessionId: string, midTurn: boolean): void {
    this.touch(id);
    if (this.ctx.findJob(id)?.ended || this.steeringHalt === sessionId) return;
    this.halts.add(id);
    this.reviews?.builderStopped(id);
    this.countHalt(id);
    if (midTurn) this.unfiled.set(sessionId, Symbol(sessionId));
    this.release(sessionId);
    void this.saveStop(id, () => this.ctx.update((draft) => {
      this.ctx.jobChange(id, (job) => {
        job.halted = true;
        job.stopped = true;
        if (!job.paused?.off) delete job.paused;
        forgetBackground(job, sessionId);
      })(draft);
      const job = this.ctx.findJob(id);
      this.forgetStall(draft, id, job && this.watch.worksOn(job) ? sessionId : undefined);
    })).then(() => this.launchNext(), (error: unknown) => {
      this.warn(`${id} stop`)(error);
      // Whoever stopped the whole job hears of it there.
      if (!this.isStopping(id)) this.ctx.deps.sessions.note(sessionId, `This was stopped, but that could not be saved: ${errorMessage(error)} The app tries again by itself. If Vocs Code closes before that, the job may go on.`, 'warn');
    });
  }

  /** Takes back what its bot was told of it standing still, so that a turn that failed on it doesn't repeat it either. */
  private forgetStall(draft: BotState, id: string, sessionId?: string): void {
    draft.events = draft.events.filter((event) => event.jobId !== id || !isStallNews(event) || !isStallOf(event.key, sessionId));
  }

  private stopFiled(sessionId: string, stop: symbol | undefined): void {
    if (this.unfiled.get(sessionId) === stop) this.unfiled.delete(sessionId);
  }

  /** One of its sessions is at work again. `fresh`: in a new turn, and not only since a question in this one was answered. */
  began(id: string, sessionId: string, fresh: boolean): void {
    this.refused.delete(id);
    this.unsure.delete(id);
    this.unsaved.delete(sessionId);
    this.unfiled.delete(sessionId);
    this.letGo.delete(sessionId);
    this.looked.add(id);
    this.watch.began(sessionId);
    // Saved ahead of what follows here, so that what a stop took back does not come along.
    for (const stop of this.unsavedStops) if (stop.job === id && this.unsavedStops.delete(stop) && stop.failed) void stop.save().catch(this.warn(`${id} stop`));
    const { paused, stalls, stopped, hold } = this.ctx.findJob(id) ?? {};
    // Also when a refusal or a stop is still being saved: this comes after it.
    if (paused || this.refusing.has(sessionId) || stalls || stopped || hold || this.halts.has(id) || this.watch.isTelling(id)) void this.ctx.update((draft) => {
      this.ctx.jobChange(id, (job) => {
        const refused = job.paused?.sessions.filter((other) => other !== sessionId) ?? [];
        if (job.paused && refused.length) job.paused.sessions = refused;
        else delete job.paused;
        if (fresh) goesOn(job, sessionId);
        delete job.stopped;
        delete job.hold;
      })(draft);
      this.forgetStall(draft, id, sessionId);
    }).catch(this.warn(`${id} start`));
    if (this.ctx.findJob(id)?.attention?.kind === 'closed') void this.ctx.editJob(id, (draft) => { if (draft.attention?.kind === 'closed') delete draft.attention; }).catch(this.warn(`${id} start`));
    // A message that cut in stops one turn for the next, which can be sooner than the stop is saved.
    if (this.halts.delete(id) || this.ctx.findJob(id)?.halted) void this.ctx.editJob(id, (draft) => { delete draft.halted; }).catch(this.warn(`${id} start`));
    const job = this.ctx.findJob(id);
    if (job && sessionId === job.builderSessionId && this.hasPendingSteer(job)) queueMicrotask(() => this.steer(id));
  }

  neverArrived(item: string): void { this.lost.add(item); }

  /**
   * From here on these jobs ask before they merge, even one whose merge is being prepared right now.
   * Says whether one was going to merge by itself, unless GitHub has that merge already.
   */
  async askFirst(jobs: readonly BotJob[], byUser: boolean, also?: (job: BotJob) => void): Promise<boolean> {
    for (const { id } of jobs) this.touch(id);
    const going = jobs.filter((job) => !job.ended && mergesItself(job, this.ctx.bot(job.botId)) && !this.pr.isSending(job.id));
    await this.tell(byUser ? going.map((job) => this.pr.mergeNews(job, 'The user wants to be asked before this one is merged.')) : [], (draft) => {
      for (const job of draft.jobs) {
        if (!jobs.some(({ id }) => id === job.id)) continue;
        job.mayMerge = false;
        also?.(job);
        if (job.stopped) this.forgetStall(draft, job.id);
      }
    });
    return going.length > 0;
  }

  /** The user lets one job through: once the bot calls it ready and its checks pass, it merges without a card. */
  async letThrough(id: string): Promise<void> {
    if (this.isStopUnsaved(id)) await this.settleStops(id);
    const job = this.ctx.job(id);
    if (job.ended || job.plain) throw new Error('There is nothing to merge.');
    const waits = job.pr?.state === 'open' && !job.mergeRequest && !this.isWorking(job);
    await this.tell({ ...this.pr.mergeNews(job, `The user lets this one merge without being asked again.${waits ? ' If its pull request is ready, call request_merge.' : ''}`), ...(waits ? { quiet: false } : {}) },
      this.ctx.jobChange(id, (draft) => { draft.mayMerge = true; delete draft.ownWord; }));
    if (job.mergeRequest) this.lane(id, 'merge', () => this.pr.syncPr(id));
  }

  /** The user told the bot something, in its chat or its settings, so it has to decide again about every merge. */
  reconsider(botId: string): void { for (const { id } of this.openJobs(botId)) this.touch(id); }

  /** The user wrote to the bot, or answered it about `only` one job. A no counts at once, whatever it makes of it. */
  async userSaid(botId: string, text: string, only?: string): Promise<void> {
    const jobs = this.openJobs(botId).filter(({ id }) => !only || id === only);
    for (const { id } of jobs) this.touch(id);
    const refused = refusedJobs(text, jobs);
    if (refused.length) await this.askFirst(refused, false);
  }

  /**
   * The user writes in a job's own session. The job counts as at work until its session has that, and what its
   * bot asked for before no longer stands. A no to merging counts here as well.
   */
  async userWritesTo(id: string, item: string, text: string): Promise<void> {
    this.touch(id);
    this.typing.set(item, { job: id });
    const job = this.ctx.findJob(id);
    if (job && !job.ended && refusedJobs(text, [job]).length) await this.askFirst([job], true);
  }

  /** Its session has it now, or it could not be sent. */
  userWroteTo(id: string, item: string, sent: boolean): void {
    if (!this.typing.delete(item)) return;
    // Remembered until the turn it starts is over: a harness can still refuse it.
    if (sent) { this.typing.set(item, { job: id, sent }); return; }
    this.passOn(id);
    const job = this.ctx.findJob(id);
    // Its bot may have asked to merge meanwhile, and been told to wait for what comes of this.
    if (job?.pr?.state !== 'open' || job.ended) return;
    void this.tell({ botId: job.botId, jobId: id, key: `typed:${id}`, title: `${id} · ${job.title}`, text: 'The user wrote to this job themselves, but that message could not be sent. It is not working.' }).catch(this.warn(`${id} message`));
  }

  /** The user wrote to the bot, or answered it about `only` one job: every limit it ran into starts over. */
  async userWrote(botId: string, only?: string): Promise<void> {
    const stuck = (job: BotJob) => job.botId === botId && (!only || job.id === only) && !job.ended && (job.autoTurns > 0 || job.checkFailures > 0 || job.attention?.kind === 'limit');
    if (!this.ctx.state.jobs.some(stuck)) return;
    await this.ctx.update((draft) => {
      for (const job of draft.jobs.filter(stuck)) {
        job.autoTurns = 0;
        job.checkFailures = 0;
        // Writing brings no session back. That one goes once the job is stopped, dropped or has nothing left to send.
        if (job.attention?.kind === 'limit' && !(this.isLost(job) && job.attention.text === lostText(job))) delete job.attention;
      }
    });
    // What waited behind that limit can go on.
    this.launchNext();
  }

  private async needsUser(id: string, kind: NonNullable<BotJob['attention']>['kind'], text: string, announce = true): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job) return;
    this.touch(id);
    await this.tell(announce ? { botId: job.botId, jobId: id, key: `attention:${id}`, title: `${id} · ${job.title}`, text: `This job needs the user. Its card says: ${attentionText({ kind, text, at: 0 })}` } : [],
      this.ctx.jobChange(id, (draft) => {
        draft.attention = { kind, text, at: this.ctx.now() };
        withdraw(draft);
      }));
  }

  onTurn(sessionId: string, turn: TurnEnd): void {
    const owner = this.ctx.deps.sessions.get(sessionId)?.bot;
    if (owner?.role === 'job') {
      this.touch(owner.jobId);
      this.asked.delete(owner.jobId);
      this.reporting.set(sessionId, turn.id);
      for (const [item, { job, sent }] of this.typing) if (sent && job === owner.jobId) this.typing.delete(item);
      // A turn that was refused or cut short may not have looked at anything.
      if (turn.status !== 'completed') this.looked.delete(owner.jobId);
      if (this.ctx.findJob(owner.jobId)?.cutOff) void this.ctx.editJob(owner.jobId, (draft) => {
        if (turn.status === 'completed') delete draft.cutOff;
        else if (turn.status === 'failed') this.showCutOff(draft);
      }).catch(this.warn(`${owner.jobId} turn`));
    }
    this.finishedTurns.set(sessionId, turn);
    this.settleSoon();
  }

  /** A queued message or background work often follows a turn directly; wait for the real end. */
  private settleSoon(wait = this.ctx.waits.settleMs): void {
    if (this.settleTimer || this.closed) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      for (const [sessionId, turn] of this.finishedTurns) {
        const meta = this.ctx.deps.sessions.get(sessionId);
        const jobId = meta?.bot?.role === 'job' ? meta.bot.jobId : undefined;
        const job = jobId ? this.ctx.findJob(jobId) : undefined;
        const hasSteer = (this.steerAt.get(job?.id ?? '') ?? 0) > 0 && !!job?.outbox?.length;
        const steering = !!job && !job.ended && !job.paused && !this.isStuck(job) && !this.behind.has(job.id) && !!meta && meta.id === job.builderSessionId
          && (this.interrupting.has(job.id) || !this.mustWait(job) && !this.continues(job) && !this.limits.blocksJob(job) && hasSteer);
        if (meta && jobId && (!this.ctx.settled(meta) || steering)) continue;
        this.finishedTurns.delete(sessionId);
        const stop = this.unfiled.get(sessionId);
        const filed = () => {
          if (this.reporting.get(sessionId) === turn.id) this.reporting.delete(sessionId);
          this.stopFiled(sessionId, stop);
        };
        if (meta && jobId) this.lane(jobId, 'turn', () => this.turnEnded(jobId, meta, turn, stop).then(filed, (error: unknown) => {
          // Not on file, so it is still to come.
          if (!this.finishedTurns.has(sessionId)) this.finishedTurns.set(sessionId, turn);
          this.settleSoon(this.ctx.waits.retryMs);
          throw error;
        }));
        else filed();
      }
      if (this.finishedTurns.size) this.settleSoon(Math.min(wait * 3, this.ctx.waits.settleMs * 20));
    }, wait);
    this.settleTimer.unref?.();
  }

  /** `stop`: what ended it, if someone did. `lost`: what else it had running in the background when the app closed. */
  private async turnEnded(id: string, meta: SessionMeta, turn: TurnEnd, stop: symbol | undefined, lost: readonly string[] = []): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job || job.seenTurns[meta.id] === turn.id) return;
    const items = await this.ctx.deps.sessions.transcript(meta.id);
    const change = this.ctx.jobChange(id, (draft) => {
      // One that was cut off has no end to remember, so that is everything there is by now.
      draft.seenTurns[meta.id] = turn.cut ? items.at(-1)?.id ?? turn.id : turn.id;
      // Another of its sessions may have been stopped too, or this one again since.
      if (!draft.sessionIds.some((other) => this.unfiled.has(other) && (other !== meta.id || this.unfiled.get(other) !== stop))) delete draft.halted;
      // It went out just before the app closed, and that was not noted down any more.
      if (turn.cut === 'closed' && draft.briefs && items.some((item) => item.kind === 'user' && item.bot?.kind === 'brief')) delete draft.briefs[meta.id];
      // It works after all.
      if (!turn.cut && draft.attention?.kind === 'start') delete draft.attention;
      // Its bot hears of this now, so what stood still before is settled.
      goesOn(draft, meta.id);
      if (turn.cut === 'closed' || lost.length) this.cutOff(draft, meta.id, lost);
    });
    const heard = (draft: BotState) => {
      change(draft);
      this.forgetStall(draft, id, meta.id);
    };
    // The harness refused what it was sent, and the user is asked about that already.
    if (turn.cut === 'stopped' && turn.status === 'failed' && this.refused.has(id)) {
      await this.ctx.update(heard);
      this.launchNext();
      return;
    }
    const asked = !!job.mergeRequest && !job.mergeRequest.cardId;
    if (!job.ended) {
      // What the bot asked for before it hears of this may not stand any more.
      if (asked) await this.ctx.editJob(id, withdraw);
      await this.traceWorktrees(id);
      const reported = await this.pr.tips(this.ctx.job(id));
      await this.ctx.editJob(id, (draft) => { draft.reported = reported; });
      await this.pr.syncPr(id, 'turn');
    }
    const current = this.ctx.findJob(id);
    if (!current || current.ended) { await this.ctx.update(heard); return; }
    // Its report is what makes this turn count as dealt with, so it has to be paused by then. Failing that, all of this comes again.
    if (turn.limit && this.unsaved.has(meta.id)) await this.limited(id, meta, turn.limit);
    const written = writtenSince(items, job.seenTurns[meta.id], this.lost);
    const replies = repliesSince(items, job.seenTurns[meta.id], this.ctx.now());
    const which = meta.id === current.builderSessionId ? 'its session' : `session ${current.sessionIds.indexOf(meta.id) + 1}`;
    // It goes on by itself, so its bot hears how this went when it is really over. What was said until now is not lost.
    if (turn.limit) {
      await this.tell(replies.length || written.length || lost.length || asked ? {
        botId: job.botId, jobId: id, key: `turn:${turn.id}`, title: `${id} · ${job.title}`, quiet: true,
        text: [
          `${LIMITED_JOB}${asked ? ' What you asked to merge was taken back; ask again when it has reported.' : ''}`,
          ...(lost.length ? [closedOn(lost)] : []),
          ...(written.length ? [`The user wrote to it themselves:\n${joined(written, 3000)}`] : []),
          ...(replies.length ? [`What it said until then:\n${joined(replies, 6000)}`] : [])
        ].join('\n')
      } : [], heard);
      this.launchNext();
      return;
    }
    const left = leftRunning(this.ctx.deps.sessions.get(meta.id) ?? meta, Date.now());
    const closed = turn.cut === 'closed';
    const how = turn.status === 'completed' ? 'finished a turn' : turn.status === 'failed' ? `stopped with an error: ${turn.error ?? this.ctx.deps.sessions.get(meta.id)?.statusDetail ?? 'unknown'}` : 'was stopped';
    const ending = closed ? `Vocs Code closed while ${which} was working, so that turn never finished. Message the job to carry on, or ask the user.` : `${which.charAt(0).toUpperCase()}${which.slice(1)} ${how}.`;
    await this.tell({
      turnStatus: closed ? 'interrupted' : turn.status,
      botId: job.botId, jobId: id, key: `turn:${turn.id}`, title: `${id} · ${job.title}`, ...(turn.status === 'interrupted' && !closed && !asked && !lost.length ? { quiet: true } : {}),
      text: [
        `${ending}${current.pr?.state === 'open' ? ` Pull request ${current.pr.url}, checks ${current.pr.checks}.` : ''}${left.length ? ` It left this running in the background: ${some(left)}.` : ''}`,
        ...(lost.length ? [closedOn(lost)] : []),
        ...(written.length ? [`The user wrote to it themselves:\n${joined(written, 3000)}`] : []),
        ...(replies.length ? [`${replies.length > 1 ? 'What it said, oldest first' : 'Its reply'}:\n${joined(replies, 6000)}`] : [])
      ].join('\n')
    }, heard);
    this.launchNext();
  }

  // ---- work in the background -----------------------------------------------------------------

  private noteAll(): void {
    for (const job of this.ctx.state.jobs) for (const meta of this.ctx.sessionsOf(job)) this.noteBackground(job, meta);
  }

  /** Keeps what a session has running in the background with its job: when the app is closed or crashes, nothing else knows of it. */
  private noteBackground(job: BotJob, meta: SessionMeta): void {
    if (this.closed || this.recovering || job.ended || this.behind.has(job.id)) return;
    const running = this.letGo.has(meta.id) ? [] : (meta.ongoing ?? []).flatMap(({ kind, id, label }) => kind === 'hook' ? [] : [{ id, label: label.replace(/\s+/g, ' ').trim().slice(0, 200) }]);
    // An agent that Windows ended before the app has not finished what it had running, so then nothing is taken away.
    const ending = Date.now() - this.endingAt < SYSTEM_ENDS_MS && !this.letGo.has(meta.id);
    if (ending && !running.length) return;
    const key = JSON.stringify([...running.map(({ id }) => id), ...(ending ? ['and what was there'] : [])]);
    if (key === (this.noted.get(meta.id) ?? JSON.stringify((job.background?.[meta.id] ?? []).map(({ id }) => id)))) return;
    this.noted.set(meta.id, key);
    // Not a change anybody is shown.
    void this.ctx.deps.store.update((draft) => {
      const own = draft.jobs.find((entry) => entry.id === job.id);
      if (!own || own.ended) return;
      const kept = ending ? (own.background?.[meta.id] ?? []).filter(({ id }) => !running.some((entry) => entry.id === id)) : [];
      if (running.length) own.background = { ...own.background, [meta.id]: [...running, ...kept] };
      else forgetBackground(own, meta.id);
    }).catch((error: unknown) => {
      if (this.noted.get(meta.id) === key) this.noted.delete(meta.id);
      setTimeout(() => this.noteAll(), this.ctx.waits.retryMs).unref?.();
      this.warn(`${job.id} background work`)(error);
    });
  }

  /** The user stopped it, and what is saved of its background work goes with that. */
  private release(sessionId: string): void {
    this.letGo.add(sessionId);
    this.noted.set(sessionId, '[]');
  }

  systemEnding(): void {
    this.endingAt = Date.now();
    // It can still be called off.
    setTimeout(() => this.noteAll(), SYSTEM_ENDS_MS + 1000).unref?.();
  }

  /** The app closed on it. */
  private cutOff(draft: BotJob, sessionId: string, running: readonly string[]): void {
    forgetBackground(draft, sessionId);
    draft.cutOff = { ...draft.cutOff, [sessionId]: [...new Set([...(draft.cutOff?.[sessionId] ?? []), ...running])] };
    // Written to before the app had caught up with it, it is at work again already.
    if (!this.looked.has(draft.id)) this.showCutOff(draft);
  }

  /** A bot that is switched off, or that the app may not prompt, says nothing, so the job itself has to show it. */
  private showCutOff(draft: BotJob): void {
    const bot = this.ctx.bot(draft.botId);
    if (!draft.cutOff || draft.ended || bot.proactivity !== 'off' && !userTurnsOnly(bot)) return;
    const running = Object.values(draft.cutOff).flat();
    draft.attention ??= {
      kind: 'closed', at: this.ctx.now(),
      text: running.length ? `Vocs Code closed while this was still running: ${some(running)}. It may not have finished.` : 'Vocs Code closed while it was working, so it did not finish.'
    };
  }

  /** Updates stopped reaching it, maybe before the bot heard of this. */
  async switchedOff(botId: string): Promise<void> {
    const cut = (job: BotJob) => job.botId === botId && !!job.cutOff && !this.looked.has(job.id);
    if (this.ctx.state.jobs.some(cut)) await this.ctx.update((draft) => { for (const job of draft.jobs.filter(cut)) this.showCutOff(job); });
  }

  // ---- worktrees agents make themselves -------------------------------------------------------

  /** Ties a new worktree to this job only when the job's own transcript shows that it made it. */
  private async traceWorktrees(id: string): Promise<void> {
    const job = this.ctx.findJob(id);
    const root = job?.worktree && await gitRoot(job.projectRoot);
    if (!job?.worktree || !root) return;
    const entries = await listWorktrees(root) ?? [];
    const { deps, state } = this.ctx;
    const known = new Set([
      ...state.jobs.flatMap((other) => [...(other.worktree ? [other.worktree.path] : []), ...other.extras.map((extra) => extra.path)]),
      ...deps.sessions.list().filter((meta) => !meta.archived).map((meta) => meta.cwd)
    ].map((place) => worktreeKey(place)));
    const fresh: WorktreeEntry[] = [];
    for (const entry of entries) {
      if (known.has(worktreeKey(entry.path)) || entry.branch === job.worktree.branch) continue;
      const at = await registeredAt(entry.path);
      if (at !== undefined && at >= job.createdAt - 1000) fresh.push(entry);
    }
    if (!fresh.length) return;
    const said = madeWorktrees((await Promise.all(job.sessionIds.map((sessionId) => deps.sessions.transcript(sessionId)))).flat());
    const names = (name: string) => name.length > 3 && new RegExp(`(^|[^\\w.-])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(said);
    const own = fresh.filter((entry) => names(path.basename(entry.path)) || !!entry.branch && names(entry.branch));
    if (own.length) await this.ctx.editJob(id, (draft) => { draft.extras.push(...own.map((entry) => ({ path: entry.path, branch: entry.branch ?? '' }))); });
  }

  // ---- its pull request and what it leaves behind ---------------------------------------------

  touch(id: string): void { this.pr.touch(id); }
  isSending(id: string): boolean { return this.pr.isSending(id); }
  /** Whether merges into the same branch go in order, and who waits. The switch is the user's. */
  mergeQueue(): MergeQueueView | undefined { return this.pr.queueView(); }
  setMergeQueue(on: boolean): Promise<void> { return this.pr.queue.set(on); }
  tidyMergeQueue(): Promise<void> { return this.pr.tidyQueue(); }
  requestMerge(id: string, summary: string, said?: Promise<Said | undefined>, card = false): Promise<string> { return this.pr.requestMerge(id, summary, said, card); }
  restoreCards(botId: string): void { this.pr.restoreCards(botId); }
  onMergeCard(cardId: string, card: MergeCard): void { this.pr.onMergeCard(cardId, card); }
  retryCleanup(id: string, decision?: 'keep' | 'discard', agreed?: string[]): Promise<string> { return this.cleanup.retryCleanup(id, decision, agreed); }
  work(id: string): Promise<BotJobWork> { return this.cleanup.work(id); }

  // ---- ending ---------------------------------------------------------------------------------

  /** The bot says a job is over; this checks that it is. */
  async finish(id: string, outcome: 'done' | 'dropped', summary: string, byUser: boolean, keep = false): Promise<string> {
    this.touch(id);
    const over = (job: BotJob) => job.ended && job.cleanup?.state !== 'blocked' ? `It already ended: ${job.ended.summary}` : undefined;
    // Its clean-up may be under way, and nothing here has to wait for that.
    const before = over(this.ctx.job(id));
    if (before) return before;
    const said = await this.lanes.run(id, async () => {
      if (outcome === 'dropped') {
        const ending = this.ctx.job(id);
        const already = over(ending);
        if (already) return already;
        // Its card names everything that goes, and a sentence to the bot does not.
        if (ending.cleanup?.why === 'unfinished') throw new Error('A merge or rebase is half done in it. Have the job finish or cancel that with message_job first.');
        if (ending.ended && await this.cleanup.wouldLose(ending)) throw new Error('It ended with work in it, so only the user can remove that, with “Remove work” or “Remove kept work” on its card. Tell them.');
        return this.drop(id, summary, byUser);
      }
      if (isPaused(this.ctx.job(id)) && !this.isWorking(this.ctx.job(id))) throw new Error(PARTWAY);
      if (this.hasWork(this.ctx.job(id))) throw new Error('It is still working. Wait for its update, or stop it.');
      await this.pr.syncPr(id);
      const job = this.ctx.job(id);
      const already = over(job);
      if (already) return already;
      if (job.pr?.state === 'open') throw new Error('Its pull request is still open. Use request_merge, or drop the job.');
      return this.end(id, await this.changedAnything(job) ? 'landed' : 'finished', summary, keep);
    });
    if (typeof said === 'string') return said;
    const { ended, pr } = this.ctx.job(id);
    return `${await this.cleanup.answer(id, said, true)}${ended?.outcome === 'dropped' && pr?.state === 'open' ? ` Its pull request is still open on GitHub: ${pr.url}` : ''}`;
  }

  private async changedAnything(job: BotJob): Promise<boolean> {
    if (!job.worktree) return false;
    const tip = (await git(job.projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.worktree.branch}`])).stdout.trim();
    return !!tip && tip !== job.worktree.base;
  }

  private async drop(id: string, summary: string, byUser: boolean): Promise<Cleaning> {
    const job = this.ctx.job(id);
    if (!byUser && (job.pr || await this.changedAnything(job) || await this.cleanup.wouldLose(job))) {
      throw new Error('It has work in it, so only the user can drop it, with “Drop” on its card. Point them to that button.');
    }
    await this.stop(id);
    return this.end(id, 'dropped', summary);
  }

  /** The job is over from here on. Cleaning up comes next in its lane, and reports on its own. */
  private async end(id: string, outcome: BotJobOutcome, summary: string, keep = false): Promise<Cleaning> {
    const at = this.ctx.now();
    const asked = this.ctx.job(id);
    await this.ctx.editJob(id, (draft) => {
      draft.ended = { outcome, summary, at };
      // Its bot has heard what the last try ran into, and need not be woken for the same again.
      draft.cleanup = { state: 'pending', ...(draft.cleanup?.why ? { why: draft.cleanup.why } : {}), at };
      if (keep) draft.keep = true;
      else if (outcome === 'dropped') {
        delete draft.keep;
        delete draft.kept;
      }
      delete draft.discard;
      delete draft.agreed;
      delete draft.attention;
      delete draft.mergeRequest;
      delete draft.background;
      delete draft.cutOff;
      delete draft.paused;
      this.sync?.mark(draft);
    });
    this.sync?.soon();
    await this.endReview(id, 'The job ended.');
    await this.pr.settleCard(asked, 'dismissed');
    return this.cleanup.clean(id);
  }

  // ---- keeping up -----------------------------------------------------------------------------

  /** The session list changed: a job's pull request may have, too. */
  onSessionsChanged(): void {
    if (this.finishedTurns.size) this.settleSoon();
    for (const job of this.ctx.state.jobs) {
      if (job.ended) continue;
      for (const meta of this.ctx.sessionsOf(job)) {
        this.noteBackground(job, meta);
        this.watch.changed(meta);
        // Nothing else happens when it turns out not to go on by itself.
        if (this.ctx.watchBackground(meta)) setTimeout(() => this.launchNext(), this.ctx.waits.continueMs + 50).unref?.();
        if (!job.worktree) continue;
        const { url, head, checks, merge } = meta.pullRequest ?? {};
        const signature = JSON.stringify([meta.status === 'merged', url, head, checks, merge]);
        const before = this.prSignatures.get(meta.id);
        this.prSignatures.set(meta.id, signature);
        if (before !== undefined && before !== signature) this.lane(job.id, 'pull request', () => this.pr.syncPr(job.id));
      }
      this.dispatchSteer(job.id);
    }
  }

  /** Reviews and merges happen on GitHub, where no session sees them. */
  poll(): void {
    this.watch.look();
    this.showLive();
    for (const job of this.ctx.state.jobs) {
      // Nothing tells the app that another session or folder is done with what this one left.
      if (job.cleanup?.state === 'blocked' && job.cleanup.calm && !holdsWork(job.cleanup.why)) void this.cleanup.lookIfFree(job).catch(this.warn(`${job.id} cleanup`));
      if (job.ended || !job.pr) continue;
      // One that is over on GitHub but still open here was at work when that came in.
      const every = job.pr.state !== 'open' || job.pr.checks === 'running' || job.mergeRequest ? this.ctx.waits.pollMs : this.ctx.waits.pollMs * 5;
      if (this.ctx.now() - this.pr.lastAsked(job.id) >= every) this.lane(job.id, 'poll', () => this.pr.syncPr(job.id));
    }
  }

  /** After a restart: finish what was cut off and find out what happened meanwhile. */
  async recover(): Promise<void> {
    const { deps, state } = this.ctx;
    // A session opened just before a crash knows its job, even if the job never heard of it.
    const orphans = deps.sessions.list().filter((meta) => meta.bot?.role === 'job' && !meta.archived && !this.ctx.findJob(meta.bot.jobId)?.sessionIds.includes(meta.id));
    if (orphans.length) {
      await this.ctx.update((draft) => {
        // The only one of a job without any is the one it started with. Of several, nobody can tell.
        for (const job of draft.jobs) {
          const [first, ...others] = job.sessionIds.length || job.ended ? [] : orphans.filter((meta) => meta.bot?.role === 'job' && meta.bot.jobId === job.id);
          if (!first) continue;
          job.builderSessionId = others.length ? UNKNOWN_BUILDER : first.id;
          if (others.length) job.sessionIds.push(UNKNOWN_BUILDER);
        }
        for (const meta of orphans) {
          const job = meta.bot?.role === 'job' ? draft.jobs.find((entry) => meta.bot?.role === 'job' && entry.id === meta.bot.jobId) : undefined;
          if (!job || job.ended) continue;
          job.sessionIds.push(meta.id);
          if (!job.worktree && meta.worktreeBranch) job.worktree = { path: meta.cwd, branch: meta.worktreeBranch, base: null };
        }
      });
    }
    for (const job of state.jobs.filter(isOpenJob)) {
      if (job.ended) {
        if (job.cleanup?.state === 'pending') this.cleanup.clean(job.id);
        // What was in the way may be gone with the last run, and the user need not click for that.
        else if (job.cleanup?.state === 'blocked' && mayPass(job.cleanup.why) && (!discards(job) || job.agreed)) this.cleanup.cleanAgain(job.id);
        // Restarting was what it asked for, and only the user can say that it still goes.
        else if (job.cleanup?.state === 'blocked' && job.cleanup.why === 'stuck') void this.ctx.editJob(job.id, (draft) => { draft.cleanup = { state: 'blocked', why: 'other', reason: 'Its folder didn’t respond last time. Choose “Clean up again”.', at: this.ctx.now() }; });
        continue;
      }
      this.recoverJob(job.id);
    }
    this.recovering = false;
    for (const bot of state.bots) this.launchReady(bot.id);
    this.pollTimer = setInterval(() => this.poll(), this.ctx.waits.pollMs);
    this.pollTimer.unref?.();
  }

  /** Finds out what happened to a job while the app was closed, and tries again until it has that on file. */
  private recoverJob(id: string): void {
    this.behind.add(id);
    const { sessionIds, halted } = this.ctx.job(id);
    if (halted) for (const sessionId of sessionIds) this.unfiled.set(sessionId, this.unfiled.get(sessionId) ?? Symbol(sessionId));
    this.lane(id, 'recovery', async () => {
      try {
        await this.catchUp(id);
      } catch (error) {
        setTimeout(() => { if (!this.closed) this.recoverJob(id); }, this.ctx.waits.retryMs).unref?.();
        throw error;
      }
      this.behind.delete(id);
      const job = this.ctx.job(id);
      for (const meta of this.ctx.sessionsOf(job)) this.noteBackground(job, meta);
      await this.pr.syncPr(id);
      this.launchNext();
    });
    const { botId, mergeRequest } = this.ctx.job(id);
    if (mergeRequest?.cardId) this.restoreCards(botId);
  }

  private async catchUp(id: string): Promise<void> {
    const job = this.ctx.job(id);
    const stops = new Map(this.unfiled);
    // Which of them it was that was stopped has to be known before the first is on file.
    if (job.halted) for (const { id: sessionId } of this.ctx.sessionsOf(job)) {
      if (!lastTurn(job, sessionId, await this.ctx.deps.sessions.transcript(sessionId)).cut) this.stopFiled(sessionId, stops.get(sessionId));
    }
    for (const meta of this.ctx.sessionsOf(job)) {
      const items = await this.ctx.deps.sessions.transcript(meta.id);
      this.watch.remember(meta.id, items.at(-1)?.ts);
      const heard = job.seenTurns[meta.id];
      const { seen, end, turn, open, cut } = lastTurn(job, meta.id, items);
      const brief = job.briefs?.[meta.id];
      const lost = (job.background?.[meta.id] ?? []).map(({ label }) => label);
      // Its harness had refused the brief before that, and the user is still being asked about it.
      if (open && job.attention?.kind === 'start' && brief !== undefined) {
        this.stopFiled(meta.id, stops.get(meta.id));
        continue;
      }
      // It went out, and the app closed before that was saved. One its harness refused is still to come.
      if (brief !== undefined && job.attention?.kind !== 'start' && gotBrief(job, items, brief)) await this.ctx.editJob(id, (draft) => { if (draft.briefs) delete draft.briefs[meta.id]; });
      const told = items.findLastIndex((item) => item.kind === 'user' && item.bot?.kind === 'brief');
      const last = items[told];
      if (cut && !job.halted && last?.kind === 'user' && !items.slice(told + 1).some(({ kind }) => kind === 'assistant' || kind === 'tool')) {
        // It had not said or done anything yet, so it may not have got this. Telling it again does no harm.
        await this.ctx.editJob(id, (draft) => { draft.briefs = { ...draft.briefs, [meta.id]: last.text }; });
      } else if (cut) await this.turnEnded(id, meta, { id: `cut:${meta.id}:${items.at(-1)?.id}`, status: 'interrupted', cut: job.halted ? 'stopped' : 'closed' }, stops.get(meta.id), lost).then(() => this.stopFiled(meta.id, stops.get(meta.id)));
      else if (turn?.kind === 'turn' && end > seen) {
        // The app closed before that was saved.
        const limit = usageLimitOf(turn);
        if (limit && !job.paused?.sessions.includes(meta.id)) await this.limited(id, meta, limit, turn.ts);
        await this.turnEnded(id, meta, { ...turn, ...(limit ? { limit } : {}) }, stops.get(meta.id), lost);
      }
      // Its bot has heard of that turn, but not of what became of the rest.
      else if (lost.length) {
        await this.tell({ botId: job.botId, jobId: id, key: `closed:${newId('ev')}`, title: `${id} · ${job.title}`, text: closedOn(lost) }, this.ctx.jobChange(id, (draft) => { this.cutOff(draft, meta.id, lost); }));
      }
      // One that has yet to be told what to do is, once there is room.
      else if (items.some((item) => item.kind === 'user') || heard || brief !== undefined) continue;
      else if (meta.id === job.builderSessionId) await this.ctx.editJob(id, (draft) => { draft.briefs = { [meta.id]: job.brief }; });
      else {
        await this.tell({ botId: job.botId, jobId: id, key: `turn:${meta.id}`, title: `${id} · ${job.title}`, text: `Vocs Code closed before session ${job.sessionIds.indexOf(meta.id) + 1} was told what to do, and it has been lost. If it is still needed, add it again.` },
          this.ctx.jobChange(id, (draft) => { draft.seenTurns[meta.id] = 'never started'; }));
      }
    }
  }
}
