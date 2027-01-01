/**
 * Vocs Bots: named teammates above sessions. A bot has one conversation and owns jobs; a job owns
 * the sessions, worktree, branch and pull request behind one outcome. Shared by main and renderer.
 */
import { background, backgroundLine, holdLine, idleLine, inTurn, lastActivity, leftLine, line, livePhase, type BotJobLive } from './bot-activity';
import { limitText, limitWhen, type BotLimit, type JobPause } from './bot-limits';
import type { JobReview } from './review';
import type { OwnReview } from './own-review';
import type { AutoView } from './review-auto';
import type { MergeQueueView } from './merge-queue';
import type { Tuning } from './verification';
import type { AutoCompactionThreshold, EffortLevel, HarnessId, ModelRef, PermissionMode } from './harness-types';
import type { OngoingItem } from './ongoing';
import type { SessionMeta } from './session-types';

/** Conversation runtimes. Antigravity accepts direct user turns only. */
export const BOT_HARNESSES = ['claude', 'pi', 'antigravity'] as const satisfies readonly HarnessId[];
/** The app may not prompt such a conversation by itself, so no update, check-in or reminder ever wakes this bot. */
export const userTurnsOnly = ({ harness }: { harness: HarnessId }): boolean => harness === 'antigravity';
export type BotHarness = (typeof BOT_HARNESSES)[number];

/** How far a bot goes without being asked. No level lets it start new work or merge on its own. */
export const BOT_PROACTIVITY = ['off', 'jobs', 'suggest'] as const;
export type BotProactivity = (typeof BOT_PROACTIVITY)[number];
export const PROACTIVITY_LABELS: Record<BotProactivity, { label: string; description: string }> = {
  off: { label: 'Off', description: 'Only replies when you write. Job updates wait until then.' },
  jobs: { label: 'My jobs only', description: 'Follows up on work you approved. Never suggests anything.' },
  suggest: { label: 'Jobs and suggestions', description: 'Also checks in now and then, and may suggest one next step.' }
};

export const BOT_COLORS = ['blue', 'violet', 'green', 'amber', 'rose', 'teal'] as const;
export type BotColor = (typeof BOT_COLORS)[number];

/** Jobs that may work at once for one bot; the rest queue. */
export const WORKING_JOBS = { min: 1, default: 3, max: 20 } as const;
/** Follow-ups a bot may send to one job before the user has to weigh in. */
export const MAX_AUTO_TURNS = 10;
export const MAX_CHECK_FAILURES = 3;
export const RESTORE_DAYS = 30;
export const BOT_LIMITS = { name: 60, role: 16_000, memory: 1_000, memories: 100, title: 120, brief: 16_000, decisions: 5, suggestions: 3, question: 300, why: 600, option: 80, does: 500, words: 4_000, hold: 200 } as const;

/** How large a bot's chat, or one of its jobs, may grow before older messages are summarised. `app`: whatever Settings says. */
export const BOT_CONTEXT_LIMITS = ['100k', '150k', '200k', '250k', '300k', '500k', '50%', '75%', '90%', 'app'] as const satisfies readonly (AutoCompactionThreshold | 'app')[];
export type BotContextLimit = (typeof BOT_CONTEXT_LIMITS)[number];
/** Also what a bot has that was saved without one. */
export const DEFAULT_CONTEXT_LIMITS = { chat: '250k', job: '300k' } as const satisfies Record<'chat' | 'job', BotContextLimit>;

/** What the user chooses. */
export interface BotProfile {
  name: string;
  maxWorkingJobs?: number;
  /** What this bot is for and how it should work. */
  role: string;
  color: BotColor;
  harness: BotHarness;
  /** New job sessions only. Absent: inherit the conversation's harness and model. */
  jobHarness?: BotHarness;
  /** Absent: the harness's own default model. */
  model?: ModelRef;
  /** For its chat and its jobs; see `botEffort`. */
  effort?: EffortLevel;
  /** Absent: `DEFAULT_CONTEXT_LIMITS`. */
  contextLimit?: BotContextLimit;
  jobContextLimit?: BotContextLimit;
  /** Project folders it may work in; `all` follows the sidebar's folder list. */
  projects: 'all' | string[];
  /** What its jobs may do unasked. Its conversation is read-only whatever this says. */
  permissionMode: PermissionMode;
  merge: 'ask' | 'auto';
  /** Absent: once a pull request is merged, the user's own copy of its target branch is brought up to date. */
  afterMerge?: 'leave';
  proactivity: BotProactivity;
  /** Local hours in which it may check in. */
  hours: { from: number; to: number };
}

export interface BotMemory {
  id: string;
  text: string;
  by: 'you' | 'bot';
  at: number;
}

export interface Bot extends BotProfile {
  id: string;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  /** Its conversation; null until one is opened, and again after "Start fresh". */
  chatSessionId: string | null;
  memory: BotMemory[];
  /** A usage limit stopped it, and the user wants to write before it goes on. */
  held?: boolean;
  /** It was loaded from an older copy, so nothing reaches it until the user writes. */
  restored?: boolean;
  /** Added to a snapshot while a usage limit keeps it waiting. Never saved. */
  limit?: BotLimit;
}

export interface BotJobPr {
  /** When the app first saw it, and first saw this head. */
  openedAt?: number;
  headAt?: number;
  url: string;
  number: number;
  state: 'open' | 'merged' | 'closed';
  head?: string;
  base?: string;
  checks: 'running' | 'passed' | 'failed' | 'none' | 'unknown';
  merge: 'ready' | 'blocked' | 'unknown';
  /** Some comments on it could not be read. */
  incomplete?: boolean;
}

/** The bot judged a pull request ready at one exact commit. */
export interface BotMergeRequest {
  head: string;
  base: string;
  summary: string;
  at: number;
  /** Where the job stood when the bot asked. A merge without a card only goes out while it still stands there. */
  asOf?: string;
  /** The card that asks, once it is posted. */
  cardId?: string;
  /** What that card says about why the user is asked. */
  reason?: string;
}

export interface BotRestorePoint {
  id: string;
  /** The job it was kept for; absent for something removed as a leftover. */
  jobId?: string;
  root: string;
  /** Under `refs/vocs-code/restore/`. */
  ref: string;
  sha: string;
  branch: string;
  /** The last commit holds files that were never committed. */
  uncommitted: boolean;
  /** Its content is on the target branch, only its own commits are not. Kept without a word, in case the two were not the same after all. */
  landed?: boolean;
  label: string;
  at: number;
  expiresAt: number;
}

export interface BotJobWorktree {
  path: string;
  branch: string;
}

export type BotJobOutcome = 'landed' | 'finished' | 'dropped';

/**
 * Why an ended job still has its folder or branch. `commits`: they are not on the target branch. `files`: they were never committed.
 * `shared`, `branch`: somebody else uses its folder or branch. The rest is what stood in the way of removing it.
 */
export const BOT_HELD = ['commits', 'files', 'unfinished', 'shared', 'branch', 'open', 'stuck', 'locked', 'nested', 'submodules', 'large', 'repo', 'git', 'changed', 'other'] as const;
export type BotHeld = (typeof BOT_HELD)[number];

export interface BotJobCleanup {
  /** `pending` also while the app waits to try again by itself. */
  state: 'pending' | 'blocked' | 'done';
  /** While `pending`: what the last try ran into, if there was one. */
  why?: BotHeld;
  /** Nobody has to do anything about it. Without it, a blocked one needs the user. */
  calm?: boolean;
  /** What the user reads, and the bot too. It says what to do, unless it is calm. While `pending`: which program has to close before the next try. */
  reason?: string;
  at: number;
}

/** How bringing the user's own copy of the target branch up to date goes, once the pull request was merged. */
export interface BotJobSync {
  branch: string;
  /** `todo`: about to, or it waits for a session. `held`: until this app closes. `skipped`: there is nothing to update. `failed`: tried again after the next merge and at the next start. */
  state: 'todo' | 'held' | 'done' | 'skipped' | 'failed';
  /** What it waits for, or why it was not done, as the end of a sentence. */
  reason?: string;
  /** This app runs from that folder, still as it was before. */
  restart?: boolean;
}

/** The line on an ended job's card. The bot reads the same words. */
export function syncText({ branch, state, reason, restart }: BotJobSync): string {
  const local = `Merged. Your local ${branch}`;
  switch (state) {
    case 'todo': return reason ? `${local} is updated ${reason}.` : `${local} is being updated.`;
    case 'held': return `${local} is updated when you close Vocs Code, because it runs from that folder.`;
    case 'done': return `${local} is up to date.${restart ? ' Restart Vocs Code to use the new version.' : ''}`;
    default: return `${local} was not updated: ${reason ?? 'Git could not do it'}.`;
  }
}

/** What an ended job still holds, and so what removing it takes away. */
export interface BotJobWork {
  folders: string[];
  branches: string[];
  /** Not on the target branch. */
  commits: number;
  /** Never committed. */
  files: string[];
  /** All of it, as `agreed` on a job. Whoever removes it hands this back, so nothing goes that was not shown. */
  agreed: string[];
}

export interface BotJob {
  id: string;
  /** Pin the override when requested, including while waiting on another job. */
  jobHarness?: BotProfile['jobHarness'];
  botId: string;
  title: string;
  brief: string;
  projectRoot: string;
  /** A level asked for in this job alone. Absent, a session opened for it takes the bot's own at that moment. */
  effort?: EffortLevel;
  createdAt: number;
  updatedAt: number;
  /** Follow-ups that wait for its turn to end, or for a free place among the jobs that work at once. */
  outbox?: { text: string; effort?: EffortLevel }[];
  /** Starts only after this job lands or finishes. */
  after?: string;
  /** Branch to start from; absent is the project's default. */
  from?: string;
  /** In the order they were opened; the first created the worktree. Empty while queued. */
  sessionIds: string[];
  /** The session that does the work. Follow-ups go to it and to no other, even once it is gone. Always the first of `sessionIds`, so a file that an older version saved without this still says which it is. */
  builderSessionId?: string;
  /** What each of its sessions is to start on, until that has reached it. */
  briefs?: Record<string, string>;
  /** What a session added later was opened for. Unlike `briefs` it stays, because a compaction can take the message away. */
  ownBriefs?: Record<string, string>;
  /** The project is a plain folder: its jobs work in it directly, one at a time. */
  plain?: boolean;
  /** Absent until it starts, and for a plain folder. */
  worktree?: BotJobWorktree & { base: string | null };
  /** Worktrees the job's agents made themselves, traced through its transcript. */
  extras: BotJobWorktree[];
  /** Where cleanup was moving its folders, so an interrupted one can find them again. */
  moved?: string[];
  pr?: BotJobPr;
  mergeRequest?: BotMergeRequest;
  /** What the user decided for this job alone: merge without asking once it is ready, or ask. Absent, it goes by the bot's own setting. */
  mayMerge?: boolean;
  /** The bot wants the user's own word for this one, so they are asked even if merges are let through. Only the user's button takes it away. */
  ownWord?: boolean;
  /** Someone stopped it, and nothing of it has worked since. */
  halted?: boolean;
  /** A usage limit stopped it. Ask `isPaused`. */
  paused?: JobPause;
  /** Added to a snapshot while a usage limit keeps it waiting. Never saved. */
  limit?: BotLimit;
  /** Someone stopped it, and nobody has carried it on since. Unlike `halted` it stays once the stop is on file. */
  stopped?: boolean;
  /** Its bot leaves it at rest on purpose, and why. Only set at rest, and gone as soon as anything goes on in it. */
  hold?: { why: string; at: number };
  /** What the app has told its bot about it standing still since its last turn began or ended, each once. `key`: what kind, and in which session. */
  stalls?: { key: string; at: number }[];
  /** What each of its sessions has running in the background right now, saved so that a restart can tell what was cut off. */
  background?: Record<string, { id: string; label: string }[]>;
  /** Its sessions that were at work when the app closed and have not worked since, each with what it had running in the background. */
  cutOff?: Record<string, string[]>;
  /** Something only the user can settle. `closed`: the app closed on it, and its bot does not bring that up by itself. */
  attention?: { kind: 'limit' | 'start' | 'merge' | 'cleanup' | 'closed'; text: string; at: number };
  /** Follow-ups the bot sent since the user last wrote. */
  autoTurns: number;
  checkFailures: number;
  /** Merge requests the user turned down. */
  sentBack: number;
  /** Comments and review state on the pull request the bot has already been told about. */
  seenReview?: { comments: string[]; decision?: string };
  /** Where its branches stood when it last reported, and every other commit its bot was told of since. */
  reported?: string[];
  /** The last thing in each session's transcript that the bot has been told about: the end of a turn, or where one was cut off. */
  seenTurns: Record<string, string>;
  ended?: { outcome: BotJobOutcome; summary: string; at: number };
  cleanup?: BotJobCleanup;
  /** Absent unless its pull request was merged and its bot updates the user's branch after that. */
  sync?: BotJobSync;
  /** What it has that is not merged or committed stays on purpose. Its bot or the user said so. */
  keep?: boolean;
  /** The same from before it was carried on, so a build that Git leaves out is not lost with its next end. */
  kept?: boolean;
  /** The user wants that removed. It gets a restore point first. */
  discard?: boolean;
  /** What it had when the user said so: only that is removed. A line for each branch tip and each file that is uncommitted or ignored. */
  agreed?: string[];
  /** Who confirmed the merge, for the bot's track record. */
  mergedBy?: 'you' | 'bot';
  /** Added to every snapshot, and never saved. */
  live?: BotJobLive;
}

export interface BotSuggestion {
  id: string;
  botId: string;
  title: string;
  reason: string;
  projectRoot: string;
  brief: string;
  state: 'open' | 'started' | 'later' | 'never';
  at: number;
}

/** One answer the user can give, with everything it allows. */
export interface BotDecisionOption {
  label: string;
  /** What happens then, in full. */
  does: string;
  /** It lets the bot start this one job, once. */
  starts?: { projectRoot: string; title: string };
  /** The level that job may run at; without one to start, the job the question is about. */
  effort?: EffortLevel;
  /** The job the question is about may go on, past a limit or a hold. */
  goesOn?: boolean;
}

/** A question on a card that waits, while the bot goes on. */
export interface BotDecision {
  id: string;
  botId: string;
  /** The job it is about. The question closes with it. */
  jobId?: string;
  question: string;
  why: string;
  options: BotDecisionOption[];
  /** Index of the option the bot recommends. */
  recommended: number;
  /** More than one may be chosen. */
  many?: boolean;
  /** `replaced`: the bot asked the same again. `over`: its job ended. */
  state: 'open' | 'answered' | 'dismissed' | 'withdrawn' | 'replaced' | 'over';
  /** Only the user's own window writes this. */
  answer?: { chosen: number[]; words?: string };
  /** Chosen options whose job was started, so none is started twice. */
  started?: number[];
  at: number;
}

/** What a choice allows beyond what the bot may do anyway. The card and the bot read the same words. */
export function optionEffect({ starts, effort, goesOn }: BotDecisionOption, about?: string): string | undefined {
  if (starts) return `Starts a job in ${starts.projectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? starts.projectRoot}: “${starts.title}”${effort ? `, at ${effort} effort` : ''}`;
  return effort || goesOn ? `Lets ${about ? `“${about}”` : 'the job'} go on${effort ? ` at ${effort} effort` : ''}` : undefined;
}

export interface JobRecap {
  sessionId: string;
  /** The real chat message that closed this interval, absent while growing. */
  before?: string;
  /** `state`: where the job stood when the row was written. Rows from before it was recorded have none. */
  rows: { jobId: string; title: string; text: string; url?: string; source?: string; state?: BotJobStatus }[];
}

/** The user stopped everything the app starts by itself. `problem`: why it is stopped although nobody can tell whether they did. */
export interface AutomationStop { at: number; problem?: string }

export interface BotsSnapshot {
  /** Absent while automation goes on. */
  automation?: AutomationStop;
  /** Jobs that were reviewed. */
  reviews?: JobReview[];
  /** Reviews the user asked for in sessions of their own. */
  ownReviews?: OwnReview[];
  /** Why no job can be reviewed: the saved reviews can't be read. */
  reviewProblem?: string;
  /** Which jobs are reviewed without a click. Absent as long as nothing was ever switched. */
  autoReviews?: AutoView;
  /** Absent while merges go without an order. */
  mergeQueue?: MergeQueueView;
  /** Absent while both switches are off. */
  tuning?: Tuning;
  recaps?: JobRecap[];
  bots: Bot[];
  jobs: BotJob[];
  suggestions: BotSuggestion[];
  /** Questions on cards, also those that are answered. */
  decisions?: BotDecision[];
  restore: BotRestorePoint[];
  /** Set when saved bots could not be read; nothing is changed until it is fixed. */
  problem?: string;
  /** What a window that has just opened has to tell the user. Given out once. */
  notice?: string;
}

export const EMPTY_BOTS: BotsSnapshot = { bots: [], jobs: [], suggestions: [], restore: [] };

/** Where a job stands, in the words the user sees. */
export const BOT_JOB_STATUSES = ['queued', 'working', 'background', 'paused', 'deciding', 'idle', 'on-hold', 'review', 'needs-you', 'cleaning', 'kept', 'done', 'dropped'] as const;
export type BotJobStatus = (typeof BOT_JOB_STATUSES)[number];

type SessionState = Pick<SessionMeta, 'status' | 'ongoing' | 'queued' | 'archived'>;

/** A command that runs on in the background this long is taken for a server or a watcher, which never ends. */
export const LEFT_RUNNING_MS = 2 * 60_000;
export const isServer = (item: OngoingItem, now: number): boolean => item.kind === 'task' && item.detail === 'local_bash' && now - item.startedAt > LEFT_RUNNING_MS;

/** What a session left running that nobody has to wait for. */
export const leftRunning = (session: SessionState, now: number): string[] => (session.ongoing ?? []).filter((item) => isServer(item, now)).map((item) => item.label);

/** A turn is running or about to, or work in the background will bring one on. */
export const isWorking = (session: SessionState, now = Date.now()): boolean =>
  session.status === 'running' || session.status === 'starting' || !!session.queued || !!session.ongoing?.some((item) => !isServer(item, now));

/** A usage limit stopped it, and it stands still until that is over or the user carries it on. It is neither stuck nor done. */
export const isPaused = (job: Pick<BotJob, 'paused' | 'ended'>): boolean => !!job.paused && !job.ended;

export function jobStatus(job: BotJob, sessions: readonly SessionState[]): BotJobStatus {
  if (job.ended) {
    if (job.cleanup?.state === 'blocked') return job.cleanup.calm ? 'kept' : 'needs-you';
    if (job.cleanup?.state === 'pending') return 'cleaning';
    return job.ended.outcome === 'dropped' ? 'dropped' : 'done';
  }
  // Whoever stopped it before it began knows that, and it asks for nothing.
  const stopped = job.stopped && job.attention?.kind === 'start';
  if (job.attention && !stopped || sessions.some((session) => session.status === 'awaiting')) return 'needs-you';
  if (!job.sessionIds.length) return stopped ? 'idle' : 'queued';
  if (sessions.some(inTurn)) return 'working';
  if (isPaused(job) && job.limit?.needsYou && !job.limit.off) return 'needs-you';
  const behind = background(sessions).length > 0;
  if (sessions.some((session) => isWorking(session))) return 'background';
  // What nobody waits for, such as a server, is only named beside it.
  if (isPaused(job)) return 'paused';
  if (stopped) return 'idle';
  if (job.outbox?.length || Object.keys(job.briefs ?? {}).length) return job.live?.starting ? 'working' : 'queued';
  if (job.mergeRequest?.cardId && job.pr?.state === 'open') return 'needs-you';
  if (behind) return 'background';
  if (job.hold && job.live?.next === 'bot') return 'on-hold';
  if (job.pr?.state === 'open') return 'review';
  return job.live?.next ? 'idle' : 'deciding';
}

/** The level a bot's jobs run at when none was asked for. Undefined: neither it nor the app has one, so the harness decides. */
export const botEffort = (bot: Pick<BotProfile, 'effort'>, appDefault: EffortLevel | undefined): EffortLevel | undefined => bot.effort ?? appDefault;

/** Whether a job merges once the bot calls it ready and its checks pass, or asks the user then. */
export const mergesItself = (job: Pick<BotJob, 'mayMerge' | 'ownWord' | 'plain'>, bot: Pick<BotProfile, 'merge'>): boolean => !job.plain && !job.ownWord && (job.mayMerge ?? bot.merge === 'auto');

const TO_DO = { limit: 'Tell the bot how to go on.', start: 'Choose “Try again”, or drop the job.', closed: 'Write to the bot to carry on.', merge: '', cleanup: '' } as const;
/** What happened, and what the user can do about it. */
export function attentionText({ kind, text }: NonNullable<BotJob['attention']>): string {
  const said = text.trim();
  return `${said}${/[.!?…]$/.test(said) ? '' : '.'} ${TO_DO[kind]}`.trim();
}

/** One line for a job card: what is happening, or what is wanted from the user. `merges`: see mergesItself. */
export function jobDetail(job: BotJob, status: BotJobStatus, sessions: readonly SessionState[] = [], merges = false, now = Date.now()): string {
  const detail = detailOf(job, status, sessions, merges, now);
  // Whatever else there is to say: the card offers Stop for it, and names what outlived one.
  const left = job.ended ? '' : leftLine(job.live);
  return detail.includes(left) ? detail : line(detail, left);
}

function detailOf(job: BotJob, status: BotJobStatus, sessions: readonly SessionState[], merges: boolean, now: number): string {
  if (job.ended) {
    const end = job.ended.outcome === 'landed' ? 'Landed' : job.ended.outcome === 'dropped' ? 'Dropped' : 'Finished';
    if (job.cleanup?.state === 'blocked') return line(status === 'kept' && end, job.cleanup.reason ?? 'It could not be cleaned up. Choose “Clean up again”, or ask the bot.');
    if (status === 'cleaning') return line('Cleaning up', job.cleanup?.reason);
    return `${end} · cleaned up`;
  }
  if (job.attention) return attentionText(job.attention);
  if (sessions.some((session) => session.status === 'awaiting')) return 'It has a question. Open its session and answer it.';
  const pr = job.pr ? `PR ${job.pr.number}` : '';
  const running = backgroundLine(background(sessions), now);
  if (isPaused(job) && status !== 'working') return line(limitText(job.limit, now, sessions.some((session) => isWorking(session, now))), running);
  if (status === 'needs-you') return line('Ready to merge', pr, running, 'confirm or dismiss it above the message box in the chat');
  const then = merges ? 'merges when ready' : '';
  switch (status) {
    case 'queued': return line(job.limit ? `Queued · usage limit · ${limitWhen(job.limit, now, 'starts')}` : job.after ? 'Starts when the job before it is done' : 'Queued', running, then);
    case 'working': return line('Working', pr, then, lastActivity(job, now));
    case 'background': return line(running, lastActivity(job, now), pr, job.pr?.state === 'open' && (job.pr.checks === 'failed' ? 'checks failed' : job.pr.checks === 'running' && 'checks running'), then);
    case 'idle': return line(idleLine(job), leftLine(job.live), lastActivity(job, now), then);
    case 'on-hold': return line(holdLine(job), job.pr?.state === 'open' && line(pr, job.pr.checks === 'failed' ? 'checks failed' : job.pr.checks === 'running' && 'checks running'), leftLine(job.live), lastActivity(job, now), then);
    case 'review': {
      if (job.pr?.checks === 'failed') return line(pr, 'checks failed');
      // The bot called it ready, so only its checks are missing.
      if (job.mergeRequest) return line(pr, merges ? 'merges when its checks pass' : 'asks you when its checks pass');
      return line(job.pr?.checks === 'running' ? `${pr} · checks running` : `${pr} open`, then);
    }
    default: return line(job.live?.reviewing ? 'Its commit is being reviewed' : 'The bot decides what comes next', leftLine(job.live), lastActivity(job, now), then);
  }
}

/** A more exact word than the status itself, where a list has room for one word only. Follows `jobDetail`. */
export function jobPhase(job: BotJob, status: BotJobStatus, sessions: readonly SessionState[] = [], now = Date.now()): string | undefined {
  if (status === 'working' || status === 'background') return livePhase(job, status, sessions, now);
  if (status === 'kept') return job.cleanup?.why === 'shared' || job.cleanup?.why === 'branch' ? 'Still in use' : undefined;
  if (status === 'needs-you') return job.ended || job.attention || isPaused(job) || sessions.some((session) => session.status === 'awaiting') ? undefined : 'Ready to merge';
  if (status === 'deciding' && job.live?.reviewing) return 'Reviewing';
  if (status !== 'review') return undefined;
  if (job.pr?.checks === 'failed') return 'Checks failed';
  return job.pr?.checks === 'running' ? 'Checks running' : undefined;
}

/** It is under way, or still has a folder or branch that nobody else may clear. */
export const isOpenJob = (job: BotJob): boolean => !job.ended || job.cleanup?.state !== 'done';

/** It ended and nobody has to do anything more about it, even if it still holds work. The lists of what is going on leave it out. */
export const isOverJob = (job: BotJob): boolean => !!job.ended && (job.cleanup?.state === 'done' || job.cleanup?.state === 'blocked' && !!job.cleanup.calm);

/** Whether a bot may work in this folder. `folders` is the sidebar's project list. */
export function botProjects(bot: Pick<BotProfile, 'projects'>, folders: readonly string[]): readonly string[] {
  return bot.projects === 'all' ? folders : bot.projects;
}

/** The project a session works in. A bot's conversation has none: its folder is the bot's own. */
export const projectOf = (session: Pick<SessionMeta, 'bot' | 'config'> | undefined): string | undefined =>
  session?.bot?.role === 'chat' ? undefined : session?.config.projectRoot;

/** Channels only the desktop's own window may use. */
export const isBotsChannel = (channel: string): boolean => channel.startsWith('bots:');

/** A worktree or branch no session or job accounts for. */
export interface Leftover {
  /** Stable for one scan. */
  id: string;
  root: string;
  kind: 'worktree' | 'branch';
  path?: string;
  branch?: string;
  head: string;
  /** Nothing in it is unique: its commits already landed and it has no uncommitted files. */
  safe: boolean;
  /** What it holds, or why it is safe. */
  detail: string;
  /** Why it cannot be removed at all right now. */
  blocked?: string;
  /** Made or used in the last day, so somebody may still be on it even if it holds nothing yet. */
  recent?: boolean;
  lastCommitAt?: number;
  /** Ignored entries that go with the folder, such as node_modules. */
  ignored?: string[];
}

export interface LeftoverScan {
  id: string;
  root: string;
  items: Leftover[];
  /** Worktrees left out because a session or job is using them. */
  inUse: number;
  problem?: string;
}

export interface LeftoverResult {
  id: string;
  ok: boolean;
  detail?: string;
}

const LATE_NOTE = ' got your last message. It gets it with its next turn.';
/** What a bot's chat says about a message the app closed on; the chat shows it although it hides other notices. */
export const lateNote = (name: string): string => `Vocs Code closed before ${name}${LATE_NOTE}`;
export const isLateNote = (text: string): boolean => text.endsWith(LATE_NOTE);
