/**
 * Runs jobs from request to cleanup. The bot and the user say what should happen; what is finished,
 * landed or safe to remove is decided here, from sessions, Git and GitHub.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { inTurn, type BotJobLive } from '../../shared/bot-activity';
import {
  attentionText, isOpenJob, isPaused, isWorking, leftRunning, mergesItself, MAX_AUTO_TURNS, MAX_CHECK_FAILURES, WORKING_JOBS, type Bot, type BotJob, type BotJobCleanup, type BotJobOutcome, type BotJobPr, type BotJobWork, type BotRestorePoint, userTurnsOnly
} from '../../shared/bots';
import { closestPermissionMode } from '../../shared/harness-meta';
import { resolveNewSessionDefaults } from '../../shared/session-defaults';
import type { EffortLevel, GitMergeRequest, MergeCard, SessionEvent, SessionMeta, TranscriptItem } from '../../shared/types';
import { readUsageLimit, usageLimitOf, type LimitedTurn, type UsageLimit } from '../../shared/usage-limit';
import { git, gitFolderBranch, gitRoot } from '../git/exec';
import type { PrComment, PrFacts } from '../git/github';
import { UNCONFIRMED } from '../git/pr-merge';
import { resolveRoleSession } from '../review/roles';
import type { MergeHold } from '../review/service';
import { errorMessage } from '../util/async';
import { diskFs, onDisk } from '../util/disk-fs';
import { isWithin, samePath } from '../util/paths';
import { ADDED, count, discards, explain, holdsWork, LEFT_ALONE, mayPass, some, unmerged } from './cleanup';
import { Lanes, newId, UNKNOWN_BUILDER, type BotContext, type NewEvent } from './context';
import type { BotLimits } from './limits';
import type { LocalSync } from './local-sync';
import { mergeCommand, refusedJobs } from './merge-words';
import { jobLine, LIMIT_OVER, LIMITED_JOB, lookFirst, syncNews } from './prompts';
import { Steps, Stuck } from './steps';
import type { BotEvent, BotState } from './store';
import { isStallNews, isStallOf, JobWatch } from './watch';
import {
  absent, checkoutState, deleteBranch, dropRestorePoint, expiry, finishRemoval, Held, isAncestor, isHalfRemoved, LandedChanges, listWorktrees, projectBase, registeredAt, removeCheckout, saveRestorePoint, worktreeKey, type WorktreeEntry
} from './worktrees';

/** GitHub lists a new commit's checks some seconds after the push, so none yet doesn't mean there are none. */
const CHECKS_APPEAR_MS = 90_000;
/** How long GitHub may take to work out whether a pull request can be merged, before the user is asked instead. */
const CONFIRMS_MS = 10 * 60_000;
/** How long after Windows said that it is about to end every program an agent that goes away counts as ended by it. */
const SYSTEM_ENDS_MS = 60_000;

const UNREAD = 'Nothing was merged, because the user wrote something you haven’t read yet. End your turn, read it, and ask again only if it still stands.';
const CHANGED = 'Nothing was merged, because something changed after you asked: the user wrote or clicked something, or the job went on. Ask again only if it still stands.';
const ASKED = 'The user was already asked about this commit.';

/** Takes back what the bot asked for, unless the user has a card for it to decide on. */
const withdraw = (job: BotJob): void => { if (!job.mergeRequest?.cardId) delete job.mergeRequest; };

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
const BUSY = 'It is still working. Wait for its update.';
const PARTWAY = 'A usage limit stopped it partway, so it can’t be merged or finished before it has gone on.';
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

/** What the user wrote, when a turn answers them. */
export interface Said {
  item: string;
  text: string;
}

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
interface Cleaning {
  cleaning: Promise<string>;
}

/** Said to whoever wants to remove the work, too. */
const UNREADABLE = 'The app can’t read this project, so it can’t tell what would go. If the project is gone for good, delete the job’s folder yourself and try again.';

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

/** Long output keeps its opening and its end, where agents put the point and the result. */
export function shorten(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit / 2)}\n[…]\n${trimmed.slice(-limit / 2)}`;
}

/** What somebody wrote on a pull request, and where. */
export const commentText = ({ author = 'Someone', where, body }: PrComment, limit: number, note = ''): string => `${author}${where ? ` on ${where}` : ''}${note}: ${shorten(body, limit)}`;

const textsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
/** However a command quoted it. */
const bare = (text: string): string => text.replace(/[\s\\"'`]+/g, '');
const POSTS = /\bgh\b[^]*\b(?:comment|review|api|create|edit)\b/;
const FROM_FILE = /(?:--body-file|--input|-F)\b|=@/;

/**
 * Whether a job seems to have written this comment itself. It posts from the user's own GitHub account, so
 * this looks for the words in what its commands posted around then. Only a guess: it decides whether the
 * comment wakes the bot, never whether the bot gets to read it.
 */
function looksPostedBy(inputs: readonly { at: number; texts: string[] }[], { author, body, createdAt }: PrComment, account: string | undefined): boolean {
  if (!author || author !== account || createdAt === undefined) return false;
  const around = inputs.filter(({ at }) => createdAt > at - 60_000 && createdAt < at + 10 * 60_000).flatMap(({ texts }) => texts);
  const posting = around.filter((text) => POSTS.test(text));
  const words = bare(body);
  // A few letters turn up in any command, so a short one has to stand there on its own.
  if (posting.some((text) => body.length < 20 ? text.includes(`"${body}"`) || text.includes(`'${body}'`) : bare(text).includes(words))) return true;
  const written = (text: string) => bare(text) === words || bare(/<<-?\s*(["']?)(\w+)\1[^\n]*\n([^]*?)\n\s*\2/.exec(text)?.[3] ?? '') === words;
  return posting.some((text) => FROM_FILE.test(text)) && around.some(written);
}

/** Its agent got this brief and began on it, or was stopped there. That it was written down is not enough: it may never have got through. */
function gotBrief(job: BotJob, items: readonly TranscriptItem[], brief: string): boolean {
  const at = items.findLastIndex((item) => item.kind === 'user' && !!item.bot && item.text.includes(brief));
  return at >= 0 && (!!job.halted || items.slice(at + 1).some((item) => item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'turn' && item.status !== 'interrupted'));
}

/** A comment as it reads now. Edited, it is news again. */
const versionOf = ({ id, body }: PrComment): string => `${id}:${createHash('sha256').update(body).digest('hex').slice(0, 12)}`;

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
  /** Rises with everything that can change whether a job should merge: what the user writes and clicks, and what the job itself does. */
  private readonly changes = new Map<string, number>();
  private readonly run = randomUUID();
  /** News a bot was shown when it asked to merge, ahead of the update that brings it. */
  private readonly shown = new Set<string>();
  /** One merge at a time into each target branch, so that none goes out on a tip another has just moved. */
  private readonly targets = new Lanes();
  /** Since when GitHub can't say whether a job's pull request can be merged. */
  private readonly undecided = new Map<string, number>();
  /** Jobs whose merge GitHub has right now, which is too late to stop. */
  private readonly sending = new Set<string>();
  /** The last message each bot took a command to merge one job from, and which job. */
  private readonly commands = new Map<string, { item: string; job: string }>();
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
  /** Jobs whose last clean-up was given up while something in it still holds on to their folder. */
  private readonly stuck = new Set<string>();
  /** Clean-ups that ran into something that may pass: how often each was tried again, and when it is next. */
  private readonly retries = new Map<string, { tries: number; timer: NodeJS.Timeout }>();
  /** Clean-ups that wait for somebody else to be done, while the app looks whether they are. */
  private readonly looking = new Set<string>();
  /** Whose bot was told that it hears how the clean-up went. */
  private readonly promised = new Set<string>();
  private readonly prSignatures = new Map<string, string>();
  private readonly polledAt = new Map<string, number>();
  private readonly watch: JobWatch;
  /** What the window was last shown of each job that only the running app knows. */
  private readonly shownLive = new Map<string, BotJobLive>();
  private settleTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private closed = false;
  /** Reviews of these jobs. `holds`: a reviewer is at work, in the job's own place. `isActive`: one goes on by itself. `blocks`: nothing may be merged past it. */
  reviews?: { holds(id: string): boolean; blocks(id: string): boolean; isActive(id: string): boolean; stop(id: string, detail: string): Promise<unknown>; soon(): void; builderStopped(id: string): void; beforeMerge(id: string, pr: { url: string; head: string; base: string }, may: () => boolean): Promise<MergeHold> };

  /** Brings the user's own branch up to date after a merge. */
  sync?: LocalSync;

  constructor(
    private readonly ctx: BotContext,
    /** Saves news for the bot in one step with the change it is news of. */
    private readonly tell: (news: NewEvent | readonly NewEvent[], change?: (draft: BotState) => void) => Promise<void>,
    /** News a bot has not been given yet. */
    private readonly unheard: (botId: string) => readonly BotEvent[],
    /** Whether the user wrote something that has not reached the bot yet. */
    private readonly unread: (botId: string) => boolean,
    /** Whether the user changed the bot since its harness was told who it is. */
    private readonly outdated: (botId: string) => boolean,
    private readonly onLanded: (botId: string) => void,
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
    clearTimeout(this.settleTimer);
    clearInterval(this.pollTimer);
    for (const { timer } of this.retries.values()) clearTimeout(timer);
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
    await this.ctx.update((draft) => { draft.jobs.push(job); also?.(draft); });
    this.launchReady(botId);
    return job;
  }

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

  onEvent(sessionId: string, event: SessionEvent): void {
    if (this.ctx.deps.sessions.get(sessionId)?.bot?.role === 'job') this.watch.onEvent(sessionId, event);
  }

  holdsBack(event: BotEvent): boolean { return this.watch.holdsBack(event); }

  live(job: BotJob, unread = this.ctx.state.events.some((event) => event.jobId === job.id && !event.quiet)): BotJobLive {
    const activeAt = this.watch.activeAt(job);
    const chat = this.ctx.state.bots.find((bot) => bot.id === job.botId)?.chatSessionId;
    const answering = chat ? this.ctx.deps.sessions.get(chat)?.status : undefined;
    const left = this.watch.left(job);
    const reviewing = !!this.reviews?.isActive(job.id);
    const more = this.isWorking(job) || reviewing || this.reports(job) || answering === 'running' || answering === 'starting' || unread && !this.deaf(job.botId);
    return { ...(this.isHeld(job.id) ? { starting: true } : {}), ...(reviewing ? { reviewing } : {}), ...(activeAt === undefined ? {} : { activeAt }), ...(more ? {} : { next: unread ? 'unread' : 'you' }), ...(this.watch.isStuck(job) ? { stuck: true } : {}), ...(left.length ? { left } : {}), ...(this.unsure.has(job.id) ? { unsure: true } : {}) };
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
    if (this.openJobs(job.botId).filter(takesPlace).length >= limit) return true;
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
    const jobs = this.openJobs(botId).filter(({ id }) => !this.isStopping(id) && !this.isStopUnsaved(id));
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
    if (!job || job.ended || job.sessionIds.length) return;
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
      const over = await this.within(work.then(() => true, () => true), this.ctx.waits.stuckMs);
      if (!over) this.ctx.deps.log('warn', `bots: ${id} still has no worktree in ${root}, so other jobs there go first`);
    });
    if (!opened) throw new Error('It did not get its turn.');
    return opened;
  }

  /** What comes of it, or nothing if that takes longer. */
  private async within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
    } finally { clearTimeout(timer); }
  }

  /** Another go at a job that could not start: with a new session, or with those that never got what they are for. */
  async retryStart(id: string): Promise<void> {
    if (this.isStopUnsaved(id)) await this.settleStops(id);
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
    if (this.closed || this.interrupting.has(id)) return;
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
    if (!job || job.ended || job.paused || this.isStuck(job) || this.behind.has(id) || this.paused.has(id) || this.interrupting.has(id)) return;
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
    if (this.stuck.has(id)) throw new Error('Its last clean-up has not let go of its folder yet. Restart Vocs Code first.');
    if (!job.sessionIds.length) throw new Error('It has not started yet.');
    if (job.paused?.off && !byUser) throw new Error(HELD);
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
        const { ended, cleanup, attention, paused, keep, discard, agreed } = job;
        await this.ctx.editJob(id, (draft) => { Object.assign(draft, { ...(ended ? { ended } : {}), ...(cleanup ? { cleanup } : {}), ...(keep ? { keep } : {}), ...(discard ? { discard } : {}), ...(agreed ? { agreed } : {}), ...(attention ? { attention } : {}), ...(paused?.off && draft.paused ? { paused } : {}) }); if (now && counted) draft.autoTurns--; });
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
    return jobLine(this.limits.shown(job), this.ctx.sessionsOf(job), bot, stopped ? `${sessions.length && sessions.length < job.sessionIds.length ? 'One of its sessions' : 'It'} was stopped. What it said until then follows later.` : undefined);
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

  /** Where a job stands right now. After a restart it never matches what was saved, so the bot decides again. */
  private asOf(id: string): string { return `${this.run}:${this.changes.get(id) ?? 0}`; }

  /** Called the moment something happens, so a merge that is being prepared right then doesn't go out either. */
  touch(id: string): void { this.changes.set(id, (this.changes.get(id) ?? 0) + 1); }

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
    const { paused, stalls, stopped } = this.ctx.findJob(id) ?? {};
    // Also when a refusal or a stop is still being saved: this comes after it.
    if (paused || this.refusing.has(sessionId) || stalls || stopped || this.halts.has(id) || this.watch.isTelling(id)) void this.ctx.update((draft) => {
      this.ctx.jobChange(id, (job) => {
        const refused = job.paused?.sessions.filter((other) => other !== sessionId) ?? [];
        if (job.paused && refused.length) job.paused.sessions = refused;
        else delete job.paused;
        if (fresh) goesOn(job, sessionId);
        delete job.stopped;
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

  /** GitHub has its merge right now, so nothing can stop that any more. */
  isSending(id: string): boolean { return this.sending.has(id); }

  /**
   * From here on these jobs ask before they merge, even one whose merge is being prepared right now.
   * Says whether one was going to merge by itself, unless GitHub has that merge already.
   */
  async askFirst(jobs: readonly BotJob[], byUser: boolean, also?: (job: BotJob) => void): Promise<boolean> {
    for (const { id } of jobs) this.touch(id);
    const going = jobs.filter((job) => !job.ended && mergesItself(job, this.ctx.bot(job.botId)) && !this.sending.has(job.id));
    await this.tell(byUser ? going.map((job) => this.mergeNews(job, 'The user wants to be asked before this one is merged.')) : [], (draft) => {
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
    await this.tell({ ...this.mergeNews(job, `The user lets this one merge without being asked again.${waits ? ' If its pull request is ready, call request_merge.' : ''}`), ...(waits ? { quiet: false } : {}) },
      this.ctx.jobChange(id, (draft) => { draft.mayMerge = true; delete draft.ownWord; }));
    if (job.mergeRequest) this.lane(id, 'merge', () => this.syncPr(id));
  }

  private mergeNews({ id, botId, title }: BotJob, text: string): NewEvent {
    return { botId, jobId: id, key: `merge:${id}`, title: `${id} · ${title}`, quiet: true, text };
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
      const reported = await this.tips(this.ctx.job(id));
      await this.ctx.editJob(id, (draft) => { draft.reported = reported; });
      await this.syncPr(id, 'turn');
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
    const left = leftRunning(this.ctx.deps.sessions.get(meta.id) ?? meta);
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

  // ---- the pull request -----------------------------------------------------------------------

  /** A branch name can be reused, so a pull request counts only if it carries this job's own commits. */
  private async belongs(job: BotJob, facts: PrFacts): Promise<boolean> {
    if (job.pr?.url === facts.url) return true;
    const root = job.projectRoot;
    if (!job.worktree || !facts.head) return false;
    const tip = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.worktree.branch}`])).stdout.trim();
    const start = job.worktree.base ?? (await git(root, ['merge-base', tip || 'HEAD', (await projectBase(root, job.from))?.sha ?? 'HEAD'])).stdout.trim();
    if (!tip || !start || await isAncestor(root, facts.head, start)) return false;
    return facts.head === tip || await isAncestor(root, facts.head, tip) || await isAncestor(root, tip, facts.head);
  }

  /** Where the job's own branches stand. */
  private async tips(job: BotJob): Promise<string[]> {
    const branches = [...(job.worktree ? [job.worktree] : []), ...job.extras].flatMap(({ branch }) => branch || []);
    return (await Promise.all(branches.map(async (branch) => (await git(job.projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.trim()))).filter(Boolean);
  }

  /** Its pull request as it is right now: null when there is none, undefined when GitHub could not be asked. */
  private async findPr(job: BotJob): Promise<PrFacts | null | undefined> {
    if (!job.worktree) return null;
    const targets = [
      { root: job.projectRoot, branch: job.worktree.branch },
      ...this.ctx.sessionsOf(job).flatMap((meta) => meta.pullRequest ? [{ url: meta.pullRequest.url }] : []),
      ...(job.pr ? [{ url: job.pr.url }] : [])
    ];
    let asked = true;
    for (const target of targets) {
      const facts = await this.ctx.deps.github.facts(target);
      if (facts && await this.belongs(job, facts)) return facts;
      if (facts === undefined) asked = false;
    }
    return asked ? null : undefined;
  }

  /** What was written on the pull request since the bot last heard, and whether the job seems to have written it. */
  private async newComments(job: BotJob, facts: PrFacts): Promise<{ text: string; own: boolean }[]> {
    const seen = job.seenReview?.comments ?? [];
    const fresh = facts.comments.filter((comment) => !seen.includes(versionOf(comment)));
    if (!fresh.length) return [];
    const inputs = (await Promise.all(job.sessionIds.map((id) => this.ctx.deps.sessions.transcript(id)))).flat()
      .flatMap((item) => item.kind === 'tool' ? [{ at: item.ts, texts: textsIn(item.input) }] : []);
    return fresh.map((comment) => {
      const own = looksPostedBy(inputs, comment, facts.author);
      const edited = seen.some((version) => version.startsWith(`${comment.id}:`));
      return { own, text: commentText(comment, 1500, own ? ', probably the job itself' : edited ? ' (edited)' : '') };
    });
  }

  /** `why`: a turn of the job is over and gets reported, or the bot is about to ask for a merge, which decides about an older request too. Says whether GitHub could be asked. */
  private async syncPr(id: string, why?: 'turn' | 'asking'): Promise<boolean> {
    const asking = why === 'asking';
    const job = this.ctx.findJob(id);
    if (!job?.worktree || job.ended) return true;
    this.polledAt.set(id, this.ctx.now());
    const facts = await this.findPr(job);
    if (!facts) return facts === null;
    const before = job.pr?.url === facts.url ? job.pr : undefined;
    const now = this.ctx.now();
    const next: BotJobPr = {
      url: facts.url, number: facts.number, state: facts.state, ...(facts.head ? { head: facts.head } : {}), ...(facts.base ? { base: facts.base } : {}), checks: facts.checks, merge: facts.merge,
      openedAt: before?.openedAt ?? now, headAt: before && before.head === facts.head ? before.headAt ?? now : now, ...(facts.incomplete ? { incomplete: true } : {})
    };
    const open = next.state === 'open';
    const moved = !!before && before.head !== next.head;
    const failed = open && next.checks === 'failed' && (before?.checks !== 'failed' || moved);
    const passed = open && next.checks === 'passed' && (before?.checks !== 'passed' || moved);
    const comments = open ? await this.newComments(job, facts) : [];
    const changesAsked = open && facts.decision === 'CHANGES_REQUESTED' && job.seenReview?.decision !== facts.decision;
    const elsewhere = !!job.mergeRequest && open && !!next.base && job.mergeRequest.base !== next.base;
    const outdated = elsewhere || !!job.mergeRequest && open && job.mergeRequest.head !== next.head;
    // Whoever pushed it: the bot has only heard about what the job reported. A job at work, or just done, reports soon.
    const unreported = open && !!next.head && !job.reported?.includes(next.head) && (why === 'turn' || !this.isBusy(job) && !this.reports(job));
    const failures = failed ? job.checkFailures + 1 : passed ? 0 : job.checkFailures;
    const stuck = failed && failures >= MAX_CHECK_FAILURES;

    const news: NewEvent[] = [];
    const say = (key: string, text: string, quiet = false) => news.push({ botId: job.botId, jobId: id, key: `${key}:${id}`, title: `${id} · ${job.title}`, text, ...(quiet ? { quiet } : {}) });
    if (failed) say('checks', `Checks failed on ${next.url} at ${next.head?.slice(0, 8)}.${stuck ? ` That is ${failures} times in a row: stop and tell the user.` : ''}`);
    const reviewed = comments.length > 0 || changesAsked;
    // What the bot asked for before it reads this may not stand any more.
    const onHold = reviewed && !!job.mergeRequest && !job.mergeRequest.cardId;
    if (reviewed) {
      // Each stands by itself: a later one doesn't say what an earlier one said.
      say(`review.${newId('ev')}`, `${changesAsked ? 'Changes were requested' : count(comments.length, 'new comment')} on ${next.url}.${comments.length ? `\n${comments.map(({ text }) => text).join('\n\n')}` : ''}${onHold && !asking ? '\nThe merge you asked for is on hold. If it still stands, call request_merge again.' : ''}`,
        !onHold && !changesAsked && comments.every(({ own }) => own));
    }
    if (facts.conflicts && open && (moved || !before)) say('conflicts', `${next.url} conflicts with ${next.base}.`);
    if (elsewhere) say('commits', `${next.url} goes to ${next.base} now, not to ${job.mergeRequest?.base}, which you asked to merge it into. Look at it and ask again.`);
    else if (outdated) say('commits', `${next.url} has new commits since you asked to merge it. Look at them and ask again.`);
    else if (unreported) say('commits', `${next.url} is at ${next.head?.slice(0, 8)}, which is not what this job last reported. Look at what changed before you ask to merge it.`);
    if (passed && !asking && (!job.mergeRequest || onHold || outdated)) say('checks', `Checks passed on ${next.url}.`);
    const change = this.ctx.jobChange(id, (draft) => {
      draft.pr = next;
      draft.checkFailures = failures;
      if (next.head && (outdated || unreported)) draft.reported = [...draft.reported ?? [], next.head];
      // One that couldn't be read this time is not new the next.
      draft.seenReview = { comments: [...new Set([...draft.seenReview?.comments ?? [], ...facts.comments.map(versionOf)])], ...(facts.decision ? { decision: facts.decision } : {}) };
      if (outdated || failed || !open) delete draft.mergeRequest;
      else if (onHold) withdraw(draft);
      if (stuck) draft.attention = { kind: 'limit', text: `Its checks failed ${failures} times in a row.`, at: now };
    });
    if (news.length) await this.tell(news, change);
    else await this.ctx.update(change);
    if (outdated || failed || !open) await this.settleCard(job, next.state === 'merged' ? 'merged' : 'dismissed');
    if (!open) await this.followGitHub(id, next.state);
    else if (!asking && this.ctx.job(id).mergeRequest) await this.tryMerge(id);
    return true;
  }

  /** Merged or closed on GitHub, by anyone. A session still at work finishes its turn first. */
  private async followGitHub(id: string, state: BotJobPr['state']): Promise<void> {
    const job = this.ctx.job(id);
    if (this.isBusy(job)) return;
    if (state === 'merged') {
      await this.ctx.editJob(id, (draft) => { draft.mergedBy ??= 'you'; });
      await this.end(id, 'landed', `Pull request ${job.pr?.number} was merged.`);
    } else await this.end(id, 'dropped', `Pull request ${job.pr?.number} was closed without merging.`);
  }

  // ---- merging --------------------------------------------------------------------------------

  /** A message that says only "merge it" lets one job through; one that says "merge both" lets every job through that the bot asks about in that turn. */
  private isTold(job: BotJob, said: Said | undefined): boolean {
    const command = said && mergeCommand(said.text, job);
    if (!said || !command) return false;
    const last = this.commands.get(job.botId);
    if (command === 'one' && last?.item === said.item && last.job !== job.id) return false;
    this.commands.set(job.botId, { item: said.item, job: job.id });
    return true;
  }

  /** The bot judged the current head ready. Whether that is enough to merge is not the bot's call. `said`: what the user wrote, when this turn answers them. `card`: ask them in any case. */
  requestMerge(id: string, summary: string, said?: Promise<Said | undefined>, card = false): Promise<string> {
    // Saved whatever comes of this call: a later one, or a new commit, must not get past it.
    const flagged = card ? this.ctx.editJob(id, (draft) => { draft.ownWord = true; }) : undefined;
    const told = said?.catch((error: unknown): undefined => { this.warn(`${id} could not read the user’s message`)(error); });
    const { botId, ended } = this.ctx.job(id);
    if (ended) return Promise.resolve(`It already ended: ${ended.summary}`);
    if (this.unread(botId)) return Promise.resolve(flagged).then(() => UNREAD);
    if (this.isStopUnsaved(id)) return Promise.resolve(flagged).then(() => this.settleStops(id)).then(() => this.requestMerge(id, summary, said, card));
    const asOf = this.asOf(id);
    // This turn began before the user changed the bot. That is enough to ask them, and to merge the next one decides.
    const outdated = this.outdated(botId);
    const read = new Set(this.shown);
    return this.lanes.run(id, async () => {
      await flagged;
      const current = await this.syncPr(id, 'asking');
      const allowed = await told;
      const job = this.ctx.job(id);
      const { pr } = job;
      if (job.ended) return `It already ended: ${job.ended.summary}`;
      if (this.asOf(id) !== asOf) return CHANGED;
      const go = this.isTold(job, allowed);
      const notReady = isPaused(job) && !this.isWorking(job) ? PARTWAY : this.hasWork(job) ? BUSY : this.reports(job) ? 'It has just finished a turn. Wait for its update.'
        : !current && !pr ? 'GitHub could not be asked. Try again in a moment.' : pr?.state !== 'open' || !pr.head || !pr.base ? 'It has no open pull request.' : undefined;
      if (notReady && !go) throw new Error(notReady);
      const failed = !notReady && pr?.checks === 'failed';
      // Not its checks, nor that it was quiet: both are looked at anyway.
      const news = this.unheard(botId).filter((event) => (event.jobId ?? id) === id && !event.key.startsWith('checks:') && !isStallNews(event) && !read.has(event.id));
      const ask = !notReady && !failed && !news.length && pr?.head && pr.base ? { head: pr.head, base: pr.base } : undefined;
      // Something the user clicks from here on is saved after this, so it wins.
      await this.ctx.editJob(id, (draft) => {
        if (go && !card) draft.mayMerge = true;
        const before = draft.mergeRequest?.head === ask?.head ? draft.mergeRequest : undefined;
        if (ask) draft.mergeRequest = { ...ask, summary, at: before?.at ?? this.ctx.now(), asOf: outdated ? 'before a change' : asOf, ...(before?.reason ? { reason: before.reason } : {}), ...(before?.cardId ? { cardId: before.cardId } : {}) };
      });
      if (notReady) return `The user lets this one merge without being asked again, but it isn’t ready: ${notReady} Ask again then.`;
      if (failed) throw new Error('Its checks failed. Fix them first.');
      if (news.length) {
        for (const event of news) this.shown.add(event.id);
        return `Nothing was merged, because of something you haven’t read yet.\n${news.map((event) => event.text).join('\n')}\nIf the merge still stands, call request_merge again.`;
      }
      // What was seen before may have changed. The request stands, so the next look goes on from here.
      if (!current) return 'GitHub could not be asked just now, so nothing was merged yet. The app looks again in a minute, and tells you how it goes.';
      return this.tryMerge(id, !outdated);
    });
  }

  /** What may happen to a request right now. Nothing here waits for anything, so the answer still holds when the merge goes out. */
  private leave(id: string, again: boolean): 'merge' | 'ask' | 'changed' | 'busy' {
    const job = this.ctx.job(id);
    const stands = job.mergeRequest?.asOf === this.asOf(id);
    if (!job.mergeRequest || again && !stands) return 'changed';
    if (this.hasWork(job)) return 'busy';
    // A card can always be shown: then the user decides.
    if (!mergesItself(job, this.ctx.bot(job.botId))) return 'ask';
    return stands ? 'merge' : 'changed';
  }

  /** `again`: someone just asked for it, so a card that is already up doesn't end it here. */
  private async tryMerge(id: string, again = false): Promise<string> {
    const job = this.ctx.job(id);
    const { pr, mergeRequest: request } = job;
    if (!pr || !request || pr.head !== request.head || pr.base !== request.base) return 'The pull request changed. Look at it and ask again.';
    if (pr.checks === 'running' || pr.checks === 'unknown') return 'Its checks are still running. The app carries on when they pass, and tells you if they don’t.';
    if (request.cardId && !again) return ASKED;
    let leave = this.leave(id, again);
    let failure: string | undefined;
    let held: MergeHold | undefined;
    if (leave === 'ask') {
      held = await this.reviews?.beforeMerge(id, { url: pr.url, ...request }, () => false);
      leave = this.leave(id, again);
      if (held?.wait && (leave === 'merge' || leave === 'ask')) return held.wait;
      if (leave === 'merge') return 'The user has just let it through. The app looks again in a minute, and tells you how it goes.';
    }
    if (leave === 'merge') {
      if (pr.checks === 'none' && this.ctx.now() - (pr.headAt ?? 0) < CHECKS_APPEAR_MS) return 'Its checks may not have started yet. The app looks again in a moment, and tells you how it goes.';
      const ready = pr.incomplete ? 'Some of its comments could not be read.' : await this.readyMerge(request.head, request.base, pr.url);
      if (typeof ready === 'string') failure = ready;
      else if (this.leave(id, again) === 'merge') {
        failure = await this.targets.run(`${job.projectRoot}\n${request.base}`, async () => {
          // The last thing before it goes: the target can have moved until now.
          held = await this.reviews?.beforeMerge(id, { url: pr.url, ...request }, () => this.leave(id, again) === 'merge');
          return held?.wait ?? held?.ask ?? this.sendMerge(id, again, ready);
        });
        if (!failure) {
          await this.confirmMerged(id, 'bot');
          return 'Merged.';
        }
      }
      // GitHub takes a while to answer. If the request was taken back since, it doesn't matter what GitHub said.
      leave = this.leave(id, again);
      if (held?.wait && (leave === 'merge' || leave === 'ask')) return held.wait;
      if (failure && !held?.ask && leave === 'merge' && this.reviews?.blocks(id)) return 'A review of it has just begun, so nothing was merged. The app looks again after that.';
      if (leave !== 'merge') failure = undefined;
      const hesitates = failure === UNCONFIRMED ? this.undecided.get(id) ?? this.ctx.now() : undefined;
      if (hesitates === undefined) this.undecided.delete(id);
      else {
        this.undecided.set(id, hesitates);
        if (this.ctx.now() - hesitates < CONFIRMS_MS) return 'GitHub has not worked out yet whether it can be merged. The app looks again in a minute, and tells you how it goes.';
      }
    }
    // Its report takes back what was asked, and the bot decides then.
    if (leave === 'busy' || leave === 'changed' && this.reports(job)) return 'Nothing was merged, because the job is at work again or has only just finished. You’ll be told when it reports.';
    if (leave === 'changed') {
      // Whoever took it back knows, or has told the bot.
      if (!this.ctx.job(id).mergeRequest) return CHANGED;
      await this.tell(again ? [] : { ...this.mergeNews(job, `${pr.url} is ready to merge, but the user wrote to you or changed something about you, or Vocs Code was restarted, after you asked for that. If it still stands, call request_merge again.`), key: `ready:${id}`, quiet: false },
        this.ctx.jobChange(id, withdraw));
      return CHANGED;
    }
    if (request.cardId) return failure ? `It could not be merged: ${failure} The user still has the card for it.` : ASKED;
    const bot = this.ctx.bot(job.botId);
    const chat = bot.chatSessionId;
    if (!chat) throw new Error('The bot’s conversation is gone.');
    const reason = held?.ask && (!failure || failure === held.ask) ? held.ask : failure ? `It could not be merged for you: ${failure}` : job.ownWord && (job.mayMerge ?? bot.merge === 'auto') ? `${bot.name} wants your own word for this one, although it may merge.` : job.mayMerge === false ? 'This job asks before it is merged.' : 'This bot is set to always ask.';
    const card: MergeCard = { url: pr.url, head: request.head, base: request.base, summary: request.summary, reason, sessionId: chat, source: 'tool' };
    const cardId = this.ctx.deps.sessions.postCard(chat, { text: `Merge requested: ${pr.url} — ${request.summary}`, mergeRequest: card });
    await this.ctx.editJob(id, (draft) => { if (draft.mergeRequest) Object.assign(draft.mergeRequest, { cardId, reason }); });
    this.ctx.deps.notify(chat, bot.name, `Ready to merge: ${job.title}`, 'approval');
    return 'The user was asked, with a card in this chat. Don’t ask again; you’ll be told what they decide.';
  }

  /** The card that asks about this job, if it is in the bot's current conversation. */
  private async cardOf({ botId, mergeRequest }: BotJob): Promise<Extract<TranscriptItem, { kind: 'info' }> | undefined> {
    const chat = this.ctx.bot(botId).chatSessionId;
    if (!chat || !mergeRequest?.cardId || !this.ctx.deps.sessions.get(chat)) return undefined;
    const card = (await this.ctx.deps.sessions.transcript(chat)).find((item) => item.id === mergeRequest.cardId);
    return card?.kind === 'info' ? card : undefined;
  }

  /** A card can go with the conversation it was in, or with a message that was edited. The question still stands, so it is asked again. */
  restoreCards(botId: string): void {
    for (const { id } of this.openJobs(botId).filter((job) => job.mergeRequest?.cardId)) {
      this.lane(id, 'card', async () => {
        const job = this.ctx.job(id);
        if (!job.mergeRequest?.cardId || await this.cardOf(job)) return;
        await this.ctx.editJob(id, (draft) => { delete draft.mergeRequest?.cardId; });
        await this.tryMerge(id);
      });
    }
  }

  /** `job` as it was when it asked. A card nobody can act on any more says so, instead of failing when it is clicked. */
  private async settleCard(job: BotJob, outcome: 'merged' | 'dismissed'): Promise<void> {
    const card = await this.cardOf(job);
    const chat = this.ctx.bot(job.botId).chatSessionId;
    if (chat && card?.mergeRequest && !card.mergeRequest.outcome) this.ctx.deps.sessions.resolveMergeCard(chat, card, outcome);
  }

  /** What to send to merge the exact commit that was judged, or why that can't be. */
  private async readyMerge(head: string, base: string, url: string): Promise<GitMergeRequest | string> {
    const preview = await this.ctx.deps.github.preview(url);
    if ('error' in preview) return preview.error;
    if (preview.warning) return preview.warning;
    if (preview.hasHooks) return 'This branch has merge hooks.';
    if (preview.head !== head || preview.base !== base) return 'It changed after it was checked.';
    const method = preview.drafts.SQUASH ? 'SQUASH' as const : 'MERGE' as const;
    const draft = preview.drafts[method];
    return draft ? { url, head, base, method, ...draft } : 'GitHub offers no merge method for it.';
  }

  private async sendMerge(id: string, again: boolean, request: GitMergeRequest): Promise<string | undefined> {
    try {
      // GitHub is asked about it once more before it gets the merge, so only then is it too late to stop.
      const result = await this.ctx.deps.github.merge(request, () => {
        if (this.leave(id, again) !== 'merge' || this.reviews?.blocks(id)) return false;
        this.sending.add(id);
        return true;
      });
      return result.ok ? undefined : result.output ?? 'GitHub did not confirm the merge.';
    } finally { this.sending.delete(id); }
  }

  /** GitHub confirmed the merge itself; its lists can still say "open" for a moment. */
  private async confirmMerged(id: string, by: 'you' | 'bot'): Promise<void> {
    const asked = this.ctx.job(id);
    await this.ctx.editJob(id, (draft) => {
      draft.mergedBy = by;
      delete draft.mergeRequest;
      if (draft.pr) draft.pr.state = 'merged';
    });
    await this.settleCard(asked, 'merged');
    await this.followGitHub(id, 'merged');
  }

  /** The user answered a merge card in the bot's conversation. A card settled for them has no open request behind it. */
  onMergeCard(cardId: string, card: MergeCard): void {
    const job = this.ctx.state.jobs.find(({ ended, pr, mergeRequest: request }) => !ended && !!request
      // The card is up a moment before its id is saved.
      && (request.cardId ? request.cardId === cardId : pr?.url === card.url && request.head === card.head));
    if (!job || !card.outcome) return;
    if (card.outcome === 'merged') {
      this.lane(job.id, 'merge', () => this.confirmMerged(job.id, 'you'));
      return;
    }
    this.touch(job.id);
    this.lane(job.id, 'merge', async () => {
      await this.tell({ botId: job.botId, jobId: job.id, key: `merge:${job.id}`, title: `${job.id} · ${job.title}`, quiet: true, text: 'The user dismissed the merge request. Don’t ask again until something changed or they say so.' },
        this.ctx.jobChange(job.id, (draft) => { draft.sentBack++; draft.mayMerge = false; delete draft.mergeRequest; }));
    });
  }

  // ---- ending and cleaning up -----------------------------------------------------------------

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
        if (ending.ended && await this.wouldLose(ending)) throw new Error('It ended with work in it, so only the user can remove that, with “Remove work” or “Remove kept work” on its card. Tell them.');
        return this.drop(id, summary, byUser);
      }
      if (isPaused(this.ctx.job(id)) && !this.isWorking(this.ctx.job(id))) throw new Error(PARTWAY);
      if (this.hasWork(this.ctx.job(id))) throw new Error('It is still working. Wait for its update, or stop it.');
      await this.syncPr(id);
      const job = this.ctx.job(id);
      const already = over(job);
      if (already) return already;
      if (job.pr?.state === 'open') throw new Error('Its pull request is still open. Use request_merge, or drop the job.');
      return this.end(id, await this.changedAnything(job) ? 'landed' : 'finished', summary, keep);
    });
    if (typeof said === 'string') return said;
    const { ended, pr } = this.ctx.job(id);
    return `${await this.answer(id, said, true)}${ended?.outcome === 'dropped' && pr?.state === 'open' ? ` Its pull request is still open on GitHub: ${pr.url}` : ''}`;
  }

  /** How cleaning up went, or that it is still going: whoever asked can't wait for that forever. */
  private async answer(id: string, { cleaning }: Cleaning, toBot = false): Promise<string> {
    const said = await this.within(cleaning, this.ctx.waits.answerMs);
    if (said === undefined && toBot) this.promised.add(id);
    return said ?? `${this.ctx.job(id).ended?.summary ?? ''} Its clean-up is still going, and is reported once it is over.`.trim();
  }

  private async changedAnything(job: BotJob): Promise<boolean> {
    if (!job.worktree) return false;
    const tip = (await git(job.projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.worktree.branch}`])).stdout.trim();
    return !!tip && tip !== job.worktree.base;
  }

  /** Something of a job is nowhere else, or was to stay. Also when nobody can say. */
  private async wouldLose(job: BotJob): Promise<boolean> {
    try {
      const look = await this.look(job);
      return !!look?.plan.some((step) => step.changed.length || step.keep.some((tip) => tip.unmerged) || (job.keep || job.kept) && step.ignored.length);
    } catch (error) {
      if (error instanceof Held) return true;
      throw error;
    }
  }

  private async drop(id: string, summary: string, byUser: boolean): Promise<Cleaning> {
    const job = this.ctx.job(id);
    if (!byUser && (job.pr || await this.changedAnything(job) || await this.wouldLose(job))) {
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
    await this.settleCard(asked, 'dismissed');
    return this.clean(id);
  }

  private clean(id: string): Cleaning {
    const cleaning = this.lanes.run(id, async () => this.closed ? 'It is cleaned up the next time Vocs Code starts.' : this.cleanUp(id));
    cleaning.catch(this.warn(`${id} cleanup`));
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
        this.launchNext();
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
    await this.tell({ botId: job.botId, jobId: id, key: `end:${id}`, title: `${id} · ${job.title}`, text: `${message}${syncNews(this.ctx.findJob(id)?.sync)}`, ...(quiet ? { quiet } : {}) }, this.ctx.jobChange(id, (draft) => {
      draft.cleanup = cleanup;
      if (cleanup.state === 'done') delete draft.agreed;
    }));
    if (this.ctx.findJob(id)?.ended?.outcome === 'landed') this.onLanded(job.botId);
    this.launchNext();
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
  private cleanAgain(id: string): void {
    this.lane(id, 'cleanup', async () => {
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
    return this.answer(id, await this.lanes.run(id, async () => {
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
  private async lookIfFree(job: BotJob): Promise<void> {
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
    await this.repos.run(worktreeKey(root), () => {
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
        if (before !== undefined && before !== signature) this.lane(job.id, 'pull request', () => this.syncPr(job.id));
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
      if (job.cleanup?.state === 'blocked' && job.cleanup.calm && !holdsWork(job.cleanup.why)) void this.lookIfFree(job).catch(this.warn(`${job.id} cleanup`));
      if (job.ended || !job.pr) continue;
      // One that is over on GitHub but still open here was at work when that came in.
      const every = job.pr.state !== 'open' || job.pr.checks === 'running' || job.mergeRequest ? this.ctx.waits.pollMs : this.ctx.waits.pollMs * 5;
      if (this.ctx.now() - (this.polledAt.get(job.id) ?? 0) >= every) this.lane(job.id, 'poll', () => this.syncPr(job.id));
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
        if (job.cleanup?.state === 'pending') this.clean(job.id);
        // What was in the way may be gone with the last run, and the user need not click for that.
        else if (job.cleanup?.state === 'blocked' && mayPass(job.cleanup.why) && (!discards(job) || job.agreed)) this.cleanAgain(job.id);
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
      await this.syncPr(id);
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
