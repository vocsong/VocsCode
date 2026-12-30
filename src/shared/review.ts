/**
 * Reviews of a bot's jobs: the records the app keeps of them, and what the job's card shows. Shared by main and
 * renderer; keep it free of Node, Electron and DOM imports.
 */
import type { BotJob } from './bots';
import type { EffortLevel, HarnessId, ModelRef } from './harness-types';

/** What a session of a job is for. A bot's own `role` text is something else. */
export type SessionRole = 'builder' | 'standards';
export type ReviewAxis = 'standards';
/** `harness`: a preference in the harness's own settings file. */
export type SettingSource = 'call' | 'job' | 'bot' | 'app' | 'harness' | 'none';
export type ModelFamily = 'claude' | 'gpt' | 'gemini' | 'grok' | 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'mistral' | 'llama' | 'minimax' | 'unknown';
export type ReviewIndependence = 'same' | 'different' | 'unknown';

/** One axis: 2 sessions are planned and 4 are the most a job gets. New commits reset neither. */
export const REVIEW_LIMITS = { rounds: 2, planned: 2, sessions: 4 } as const;
export const REVIEW_HARNESS: HarnessId = 'claude';

/** What the user allowed for one job, and what its reviews are measured against. Holds the builder too, since an older app version drops that from the bots' own file. */
export interface DeliveryScope {
  v: 1;
  id: string;
  botId: string;
  jobId: string;
  jobTitle: string;
  projectRoot: string;
  /** The branch it is to land on. */
  target: string;
  builderSessionId: string;
  /** Rises when the user changes what is allowed, or stops it. What was asked for before that no longer counts. */
  generation: number;
  /** Confirmed defects may go back to the builder, once. */
  repair: boolean;
  /** Who gets the code, as the user was told, and a digest of the address behind that. */
  sendsTo?: string;
  route?: string;
  /** The task as accepted. The first one is the job's brief. */
  briefs: { revision: number; text: string; at: number }[];
  createdAt: number;
  updatedAt: number;
}

/** One commit handed over for review. Never changed. */
export interface ReviewCandidate {
  v: 1;
  id: string;
  scopeId: string;
  head: string;
  /** Tip of the target branch at that time, and where the job left it. */
  target: { name: string; sha: string };
  mergeBase: string;
  patchId: string;
  brief: number;
  /** Of the rules as they are on the merge base. */
  rulesDigest: string;
  by: 'you' | 'app';
  at: number;
}

/** `asked`: chosen by the app. `reported`: named by the harness, absent if it did not say. */
export interface ReviewSettings {
  harness: HarnessId;
  asked: { model?: ModelRef; effort?: EffortLevel };
  source: { harness: SettingSource; model: SettingSource; effort: SettingSource };
  reported?: { model?: string; effort?: EffortLevel };
}

export const REVIEW_STATUSES = ['queued', 'running', 'passed', 'changes', 'inconclusive', 'interrupted', 'stopped', 'stale'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const isLiveReview = ({ status }: Pick<ReviewAttempt, 'status'>): boolean => status === 'queued' || status === 'running';
/** It gave an answer, whichever. */
export const isAnswered = ({ status }: Pick<ReviewAttempt, 'status'>): boolean => status === 'passed' || status === 'changes' || status === 'inconclusive';

export interface ReviewAttempt {
  v: 1;
  id: string;
  scopeId: string;
  candidateId: string;
  axis: ReviewAxis;
  round: number;
  why: 'first' | 'recheck' | 'replacement';
  generation: number;
  sessionId?: string;
  settings?: ReviewSettings;
  builderModel?: string;
  independence?: ReviewIndependence;
  /** Digest of everything in its copy. */
  manifest?: string;
  status: ReviewStatus;
  /** One sentence for the card, where the status alone doesn't say why. */
  detail?: string;
  /** The report as sent, by hash, under `review-artifacts`. */
  report?: string;
  inspected?: string[];
  limitations?: string[];
  /** It was asked once to correct the form of its report. */
  corrected?: boolean;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
}

export const FINDING_CLASSES = ['defect', 'criterion', 'suspicion', 'taste', 'missing-proof', 'policy'] as const;
export type FindingClass = (typeof FINDING_CLASSES)[number];

export interface DescribedTest { file: string; name: string; body: string; failsWith: string }

/** What the app itself saw of a described test in the builder's session. */
export interface FindingProof {
  /** `unseen`: no run the app could see. `not-failing`: it ran and did not fail as described, or could not run. */
  state: 'confirmed' | 'not-failing' | 'unseen';
  detail: string;
  run?: { command: string; exitCode?: number; output: string };
  /** The same test passed after the change. */
  passed?: { command: string; output: string };
  /** The builder's test is not the described one. */
  changedTest?: { described: string; actual: string };
}

export interface ReviewFinding {
  v: 1;
  id: string;
  attemptId: string;
  /** The reviewer's own name for it, such as F1. */
  ref: string;
  classification: FindingClass;
  impact: string;
  location: string;
  expected: string;
  observed: string;
  path: string[];
  test?: DescribedTest;
  /** Definite enough to go to the builder. */
  actionable: boolean;
  proof?: FindingProof;
  answer?: { said: 'fixed' | 'not-confirmed' | 'disputed'; reason: string };
}

/** Saved before anything is started or sent. */
export interface ReviewOperation {
  v: 1;
  id: string;
  scopeId: string;
  attemptId: string;
  action: 'start-review' | 'send-repair';
  generation: number;
  /** The commit it was meant for. */
  head: string;
  /** `intent`: nobody can tell yet whether it happened. `sent`: the builder has it, or gets it next. `held`: it did not go out, or that is unclear, and it is not tried again by itself. */
  state: 'intent' | 'sent' | 'done' | 'held' | 'failed';
  detail?: string;
  at: number;
  settledAt?: number;
}

export interface ReviewState {
  version: 1;
  scopes: DeliveryScope[];
  candidates: ReviewCandidate[];
  attempts: ReviewAttempt[];
  findings: ReviewFinding[];
  operations: ReviewOperation[];
}

/** What the user can do about a job's review. `start` names the commit they were shown. */
export type ReviewAction = { action: 'start'; head: string; agreement: string; repair: boolean } | { action: 'stop' | 'repair' | 'no-repair' };

/** What pressing Review would do, shown before it does. */
export interface ReviewQuote {
  jobId: string;
  /** Why it can't be reviewed right now. */
  held?: string;
  head?: string;
  target?: string;
  harness: HarnessId;
  model?: ModelRef;
  effort?: EffortLevel;
  /** Who gets the code: a provider, and its address where that is not its usual one. */
  sendsTo: string;
  /** Stands for all of this. A start names it, so nothing else than what was shown is started, and only once. */
  agreement: string;
  round: number;
  used: number;
  /** What this start may still use, a repair with its recheck included. */
  sessions: { planned: number; most: number };
}

export interface JobReviewRound extends Pick<ReviewAttempt, 'id' | 'round' | 'why' | 'status' | 'detail' | 'sessionId' | 'settings' | 'independence' | 'inspected' | 'limitations' | 'startedAt' | 'endedAt'> {
  head: string;
  /** What it rests on is gone or was changed. */
  unverifiable?: boolean;
  target: { name: string; sha: string };
  findings: Omit<ReviewFinding, 'v' | 'attemptId'>[];
}

/** One job's reviews, as its card shows them. */
export interface JobReview {
  jobId: string;
  repair: boolean;
  used: number;
  most: number;
  rounds: JobReviewRound[];
  /** The findings are with the builder, or could not be sent. */
  repairing?: { state: 'waiting' | 'sent' | 'held' | 'answered'; detail?: string };
  /** The builder's commits since are not part of any review. */
  outdated?: boolean;
}

export const STATUS_WORDS: Record<ReviewStatus, string> = {
  queued: 'Waiting to start', running: 'Reviewing', passed: 'Nothing found', changes: 'Changes needed', inconclusive: 'Inconclusive', interrupted: 'Interrupted', stopped: 'Stopped', stale: 'Out of date'
};
export const INDEPENDENCE_WORDS: Record<ReviewIndependence, string> = { same: 'Same model family', different: 'Different model family', unknown: 'Model family unknown' };

/** What a pull request still needs besides this review. A review is advice and lifts none of it. */
export function missingForPullRequest(job: Pick<BotJob, 'pr' | 'plain'>, review: JobReview, mergesItself: boolean): string[] {
  const last = review.rounds.at(-1);
  if (!last || job.plain) return [];
  const { pr } = job;
  const open = pr?.state === 'open';
  return [
    ...(last.status === 'passed' && !review.outdated ? [] : ['A clean review of the latest commit, as advice: it holds nothing back']),
    ...(open ? [] : ['An open pull request']),
    ...(open && pr.head !== last.head ? ['The reviewed commit in the pull request'] : []),
    ...(open && pr.checks !== 'passed' ? [pr.checks === 'failed' ? 'Passing checks (they failed)' : pr.checks === 'running' ? 'Checks, which are still running' : 'Checks'] : []),
    'Independent verification, where the project asks for it: a reviewer only reads',
    ...(mergesItself ? [] : ['Your merge decision'])
  ];
}
