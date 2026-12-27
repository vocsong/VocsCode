/**
 * Vocs Bots: named teammates above sessions. A bot has one conversation and owns jobs; a job owns
 * the sessions, worktree, branch and pull request behind one outcome. Shared by main and renderer.
 */
import type { EffortLevel, HarnessId, ModelRef, PermissionMode } from './harness-types';
import type { OngoingItem } from './ongoing';
import type { SessionMeta } from './session-types';

/** Harnesses that accept the app's tools and host-authored turns. */
export const BOT_HARNESSES = ['claude', 'pi'] as const satisfies readonly HarnessId[];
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
export const MAX_WORKING_JOBS = 3;
/** Follow-ups a bot may send to one job before the user has to weigh in. */
export const MAX_AUTO_TURNS = 10;
export const MAX_CHECK_FAILURES = 3;
export const RESTORE_DAYS = 30;
export const BOT_LIMITS = { name: 60, role: 16_000, memory: 1_000, memories: 100, title: 120, brief: 16_000 } as const;

/** What the user chooses. */
export interface BotProfile {
  name: string;
  /** What this bot is for and how it should work. */
  role: string;
  color: BotColor;
  harness: BotHarness;
  /** Absent: the harness's own default model. */
  model?: ModelRef;
  /** Absent: the app-wide default effort. A job can still ask for another. */
  effort?: EffortLevel;
  /** Project folders it may work in; `all` follows the sidebar's folder list. */
  projects: 'all' | string[];
  /** What its jobs may do unasked. Its conversation is read-only whatever this says. */
  permissionMode: PermissionMode;
  merge: 'ask' | 'auto';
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

export interface BotJob {
  id: string;
  botId: string;
  title: string;
  brief: string;
  projectRoot: string;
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
  /** What each of its sessions is to start on, until that has reached it. */
  briefs?: Record<string, string>;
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
  /** Someone stopped it, and nothing of it has worked since. */
  halted?: boolean;
  /** Someone stopped it, and nobody has carried it on since. Unlike `halted` it stays once the stop is on file. */
  stopped?: boolean;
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
  cleanup?: { state: 'pending' | 'blocked' | 'done'; reason?: string; at: number };
  /** Who confirmed the merge, for the bot's track record. */
  mergedBy?: 'you' | 'bot';
  /** Added to every snapshot, and never saved. */
  live?: BotJobLive;
}

/** What only the running app knows of a job. */
export interface BotJobLive {
  /** When something last happened in it: output, a tool call, a turn, or a command of it that did something. */
  activeAt?: number;
  /** Nothing runs and its bot is not at it, so it is the user's move. `unread`: its bot hears the last report only once the user writes. */
  next?: 'you' | 'unread';
  /** It is at work, but has shown no sign of life for so long that its bot was told. */
  stuck?: boolean;
  /** Processes its sessions left running that no harness told of, by name. Nobody hears when they end, so it is still somebody's move. */
  left?: string[];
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

export interface BotsSnapshot {
  bots: Bot[];
  jobs: BotJob[];
  suggestions: BotSuggestion[];
  restore: BotRestorePoint[];
  /** Set when saved bots could not be read; nothing is changed until it is fixed. */
  problem?: string;
}

export const EMPTY_BOTS: BotsSnapshot = { bots: [], jobs: [], suggestions: [], restore: [] };

/** Where a job stands, in the words the user sees. */
export type BotJobStatus = 'queued' | 'working' | 'background' | 'deciding' | 'idle' | 'review' | 'needs-you' | 'cleaning' | 'done' | 'dropped';

type SessionState = Pick<SessionMeta, 'status' | 'ongoing' | 'queued' | 'archived'>;

/** A command that runs on in the background this long is taken for a server or a watcher, which never ends. */
export const LEFT_RUNNING_MS = 2 * 60_000;
export const isServer = (item: OngoingItem, now: number): boolean => item.kind === 'task' && item.detail === 'local_bash' && now - item.startedAt > LEFT_RUNNING_MS;

/** What a session left running that nobody has to wait for. */
export const leftRunning = (session: SessionState, now = Date.now()): string[] => (session.ongoing ?? []).filter((item) => isServer(item, now)).map((item) => item.label);

const inTurn = (session: SessionState): boolean => session.status === 'running' || session.status === 'starting' || !!session.queued;

/**
 * A turn is running or about to, or work in the background will bring one on. This decides what has to wait: places
 * among the jobs, messages, finishing and merging. What the user is shown is `background`, which leaves nothing out.
 */
export const isWorking = (session: SessionState, now = Date.now()): boolean => inTurn(session) || !!session.ongoing?.some((item) => !isServer(item, now));

/** Everything these sessions have running in the background, longest first, whether or not anybody waits for it. */
export const background = (sessions: readonly SessionState[]): OngoingItem[] =>
  sessions.flatMap((session) => session.ongoing ?? []).filter((item) => item.kind !== 'hook').sort((a, b) => a.startedAt - b.startedAt);

/** "25m", "1h 5m", "3d". Nothing under a minute. */
export function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)}d`;
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

const LABEL = 80;
const short = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > LABEL ? `${flat.slice(0, LABEL - 1)}…` : flat;
};
const line = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join(' · ');

/** "Working in the background · 25m · npm run draw" */
function backgroundLine(items: readonly OngoingItem[], now: number): string {
  const [first] = items;
  if (!first) return '';
  return line('Working in the background', span(now - first.startedAt), `${short(first.label)}${items.length > 1 ? ` and ${items.length - 1} more` : ''}`);
}

/** When something last happened in a job, if the app knows. */
export function lastActivity({ live }: BotJob, now = Date.now()): string {
  if (live?.activeAt === undefined) return '';
  const ago = span(now - live.activeAt);
  return line(`last activity ${ago ? `${ago} ago` : 'just now'}`, live.stuck && 'may be stuck');
}

export function jobStatus(job: BotJob, sessions: readonly SessionState[]): BotJobStatus {
  if (job.ended) {
    if (job.cleanup?.state === 'blocked') return 'needs-you';
    if (job.cleanup?.state === 'pending') return 'cleaning';
    return job.ended.outcome === 'dropped' ? 'dropped' : 'done';
  }
  if (job.attention || sessions.some((session) => session.status === 'awaiting')) return 'needs-you';
  if (!job.sessionIds.length) return 'queued';
  if (sessions.some(inTurn)) return 'working';
  const behind = background(sessions).length > 0;
  if (sessions.some((session) => isWorking(session))) return behind ? 'background' : 'working';
  if (job.outbox?.length || Object.keys(job.briefs ?? {}).length) return 'queued';
  if (job.mergeRequest?.cardId && job.pr?.state === 'open') return 'needs-you';
  if (behind) return 'background';
  if (job.pr?.state === 'open') return 'review';
  return job.live?.next ? 'idle' : 'deciding';
}

/** Whether a job merges once the bot calls it ready and its checks pass, or asks the user then. */
export const mergesItself = (job: Pick<BotJob, 'mayMerge' | 'plain'>, bot: Pick<BotProfile, 'merge'>): boolean => !job.plain && (job.mayMerge ?? bot.merge === 'auto');

/** One line for a job card: what is happening, or what is wanted from the user. `merges`: see mergesItself. */
export function jobDetail(job: BotJob, status: BotJobStatus, sessions: readonly SessionState[] = [], merges = false, now = Date.now()): string {
  if (job.ended) {
    if (job.cleanup?.state === 'blocked') return job.cleanup.reason ?? 'Cleanup needs you';
    if (status === 'cleaning') return 'Cleaning up';
    const end = job.ended.outcome === 'landed' ? 'Landed' : job.ended.outcome === 'dropped' ? 'Dropped' : 'Finished';
    return `${end} · cleaned up`;
  }
  if (job.attention) return job.attention.text;
  if (sessions.some((session) => session.status === 'awaiting')) return 'Waiting for your answer in its session';
  const pr = job.pr ? `PR ${job.pr.number}` : '';
  const running = backgroundLine(background(sessions), now);
  if (status === 'needs-you') return line('Ready to merge', pr, running);
  const then = merges ? 'merges when ready' : '';
  switch (status) {
    case 'queued': return line(job.after ? 'Starts when the job before it is done' : 'Queued', running, then);
    case 'working': return line('Working', pr, then, lastActivity(job, now));
    case 'background': return line(running, lastActivity(job, now), pr, job.pr?.state === 'open' && (job.pr.checks === 'failed' ? 'checks failed' : job.pr.checks === 'running' && 'checks running'), then);
    case 'idle': return line(idleLine(job), leftLine(job.live), lastActivity(job, now), then);
    case 'review': {
      if (job.pr?.checks === 'failed') return line(pr, 'checks failed');
      // The bot called it ready, so only its checks are missing.
      if (job.mergeRequest) return line(pr, merges ? 'merges when its checks pass' : 'asks you when its checks pass');
      return line(job.pr?.checks === 'running' ? `${pr} · checks running` : `${pr} open`, then);
    }
    default: return line('The bot decides what comes next', leftLine(job.live), lastActivity(job, now), then);
  }
}

/** "Still running: vite", for what its harness knows nothing of. */
export const leftLine = (live: BotJobLive | undefined): string =>
  live?.left?.length ? `Still running: ${live.left.slice(0, 2).map(short).join(', ')}${live.left.length > 2 ? ` and ${live.left.length - 2} more` : ''}` : '';

/** Nothing runs and the bot does nothing about it, so this says who can. */
function idleLine({ live, stopped, stalls }: BotJob): string {
  if (stopped) return 'Stopped. Write to the bot to carry on.';
  const ended = stalls?.some(({ key }) => key.startsWith('ended:')) ? ' What it had in the background is over, and it did not go on.' : '';
  return `${live?.left?.length ? '' : 'Nothing is running.'}${ended} ${live?.next === 'unread' ? 'The bot reads the last report when you write to it.' : 'Write to the bot to carry on.'}`.trim();
}

/** A more exact word than the status itself, where a list has room for one word only. Follows `jobDetail`. */
export function jobPhase(job: BotJob, status: BotJobStatus, sessions: readonly SessionState[] = [], now = Date.now()): string | undefined {
  if (job.live?.stuck && (status === 'working' || status === 'background')) return 'May be stuck';
  if (status === 'background') return line('In background', span(now - (background(sessions)[0]?.startedAt ?? now)));
  if (status === 'needs-you') return job.ended || job.attention || sessions.some((session) => session.status === 'awaiting') ? undefined : 'Ready to merge';
  if (status !== 'review') return undefined;
  if (job.pr?.checks === 'failed') return 'Checks failed';
  return job.pr?.checks === 'running' ? 'Checks running' : undefined;
}

export const isOpenJob = (job: BotJob): boolean => !job.ended || job.cleanup?.state !== 'done';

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
