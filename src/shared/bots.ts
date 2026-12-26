/**
 * Vocs Bots: named teammates above sessions. A bot has one conversation and owns jobs; a job owns
 * the sessions, worktree, branch and pull request behind one outcome. Shared by main and renderer.
 */
import type { EffortLevel, HarnessId, ModelRef, PermissionMode } from './harness-types';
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
}

/** The bot judged a pull request ready at one exact commit. */
export interface BotMergeRequest {
  head: string;
  base: string;
  summary: string;
  at: number;
  /** The user's own words allowing this merge, checked against what they typed. */
  allowedBy?: string;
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
  /** The message in the bot's chat that asked for it. */
  askedIn?: string;
  /** Follow-ups that wait for a free place among the jobs that work at once. */
  outbox?: { text: string; effort?: EffortLevel }[];
  /** Starts only after this job lands or finishes. */
  after?: string;
  /** Branch to start from; absent is the project's default. */
  from?: string;
  /** In the order they were opened; the first created the worktree. Empty while queued. */
  sessionIds: string[];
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
  /** Something only the user can settle. */
  attention?: { kind: 'limit' | 'start' | 'merge' | 'cleanup'; text: string; at: number };
  /** Follow-ups the bot sent since the user last wrote. */
  autoTurns: number;
  checkFailures: number;
  /** Merge requests the user turned down. */
  sentBack: number;
  /** Comments and review state on the pull request the bot has already been told about. */
  seenReview?: { comments: number; decision?: string };
  /** Last turn each session finished that the bot has been told about. */
  seenTurns: Record<string, string>;
  ended?: { outcome: BotJobOutcome; summary: string; at: number };
  cleanup?: { state: 'pending' | 'blocked' | 'done'; reason?: string; at: number };
  /** Who confirmed the merge, for the bot's track record. */
  mergedBy?: 'you' | 'bot';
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
export type BotJobStatus = 'queued' | 'working' | 'deciding' | 'review' | 'needs-you' | 'cleaning' | 'done' | 'dropped';

type SessionState = Pick<SessionMeta, 'status' | 'ongoing' | 'queued' | 'archived'>;

const isWorking = (session: SessionState): boolean =>
  session.status === 'running' || session.status === 'starting' || !!session.queued || !!session.ongoing?.length;

export function jobStatus(job: BotJob, sessions: readonly SessionState[]): BotJobStatus {
  if (job.ended) {
    if (job.cleanup?.state === 'blocked') return 'needs-you';
    if (job.cleanup?.state === 'pending') return 'cleaning';
    return job.ended.outcome === 'dropped' ? 'dropped' : 'done';
  }
  if (job.attention || sessions.some((session) => session.status === 'awaiting')) return 'needs-you';
  if (!job.sessionIds.length) return 'queued';
  if (sessions.some(isWorking)) return 'working';
  if (job.outbox?.length) return 'queued';
  if (job.mergeRequest?.cardId && job.pr?.state === 'open') return 'needs-you';
  return job.pr?.state === 'open' ? 'review' : 'deciding';
}

/** A merge is on its way and only its checks are missing: it still happens, or comes to the user, unless someone stops it. */
export const mergeWaits = ({ mergeRequest }: BotJob): boolean => !!mergeRequest && !mergeRequest.cardId;

/** One line for a job card: what is happening, or what is wanted from the user. */
export function jobDetail(job: BotJob, status: BotJobStatus, sessions: readonly SessionState[] = []): string {
  if (job.ended) {
    if (job.cleanup?.state === 'blocked') return job.cleanup.reason ?? 'Cleanup needs you';
    if (status === 'cleaning') return 'Cleaning up';
    const end = job.ended.outcome === 'landed' ? 'Landed' : job.ended.outcome === 'dropped' ? 'Dropped' : 'Finished';
    return `${end} · cleaned up`;
  }
  if (job.attention) return job.attention.text;
  if (sessions.some((session) => session.status === 'awaiting')) return 'Waiting for your answer in its session';
  switch (status) {
    case 'queued': return job.after ? 'Starts when the job before it is done' : 'Queued';
    case 'working': return job.pr ? `Working · PR ${job.pr.number}` : 'Working';
    case 'needs-you': return `Ready to merge · PR ${job.pr?.number}`;
    case 'review': return job.pr?.checks === 'failed' ? `PR ${job.pr.number} · checks failed` : mergeWaits(job) ? `PR ${job.pr?.number} · merge waits for its checks` : job.pr?.checks === 'running' ? `PR ${job.pr.number} · checks running` : `PR ${job.pr?.number} open`;
    default: return 'Waiting for the bot';
  }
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
