/**
 * Reviews the user asks for outside a bot's job: a session's change, one of their own commits, or files as they are now.
 * Shared by main and renderer; keep it free of Node, Electron and DOM imports.
 */
import type { EffortLevel, HarnessId, ModelRef } from './harness-types';
import { AXIS_WORDS, isLiveReview, STATUS_WORDS, type JobReview, type JobReviewRound } from './review';

/** Stands where a review of a job names its bot. No bot has this id, so an older app version finds none for it and can't start it. */
export const OWN_REVIEWS = 'own-reviews';
export const OWN_LIMITS = { files: 2_000, bytes: 50 * 1024 * 1024, commits: 30 } as const;

/** `change`: every commit of the session's branch. `files`: as they are now, with or without Git. */
export type OwnWhat = { kind: 'change' } | { kind: 'commit'; sha: string } | { kind: 'files'; files: string[] };
export type OwnRunner = { kind: 'session' } | { kind: 'bot'; botId: string };
export interface FileDigest { path: string; /** Absent for a file that was deleted. */ sha256?: string }
export interface LeftOut { path: string; why: string }

/** What the user agreed to have reviewed, beside what every review keeps. */
export interface OwnFacts {
  sessionId: string;
  /** The folder it was read from: a checkout, or a plain folder. */
  root: string;
  kind: OwnWhat['kind'];
  /** No Git: nothing here has a commit, and nothing can be merged. */
  plain: boolean;
  title: string;
  /** Files by their content, for `files`. */
  files?: FileDigest[];
  leftOut: LeftOut[];
  /** Whose settings it runs on, in words. */
  runs: string;
  agreement: string;
  /** Taken off the session's view. It stays listed in the Changes panel. */
  hidden?: boolean;
}

export interface OwnReview extends Pick<JobReview, 'rounds' | 'axes'>, Pick<OwnFacts, 'sessionId' | 'kind' | 'plain' | 'title' | 'files' | 'leftOut' | 'runs' | 'hidden'> {
  id: string;
  /** What it was compared with, where there is something. */
  target?: string;
  /** It is not that any more: other commits, or other content. */
  outdated?: string;
  createdAt: number;
}

/** What a click would do right now, and what there is to choose from. Asking starts nothing. */
export interface OwnQuote {
  plain: boolean;
  /** The folder whose code it is. */
  root: string;
  /** Why it can't start. */
  held?: string;
  what?: OwnWhat;
  /** The branch the session's change is compared with, and how many commits it has. */
  change?: { target: string; commits: number };
  commits: { sha: string; title: string; at: number }[];
  files: string[];
  /** There are more than can be offered. */
  moreFiles?: number;
  leftOut: LeftOut[];
  runners: { runner: OwnRunner; name: string }[];
  /** All of this is there once something is chosen to run it on. */
  harness?: HarnessId;
  model?: ModelRef;
  effort?: EffortLevel;
  sendsTo?: string;
  /** Stands for everything shown. A start names it, so nothing else is started. */
  agreement?: string;
}

export interface OwnRequest { sessionId: string; what: OwnWhat; on: OwnRunner; agreement: string; task: string; criteria: string[] }

export const isLiveOwn = ({ rounds }: Pick<OwnReview, 'rounds'>): boolean => rounds.some(isLiveReview);

const said = (round: JobReviewRound): string[] => [
  `## ${AXIS_WORDS[round.axis]}: ${STATUS_WORDS[round.status]}`,
  ...(round.detail ? [round.detail] : []),
  ...(round.criteria ?? []).map(({ id, text, result, seen }) => `- ${id} (${result}): ${text}. ${seen}`),
  ...round.findings.map(({ ref, impact, location, expected, observed, path, test }) => [
    `### ${ref}: ${impact}`, `Place: ${location}`, `Expected: ${expected}`, `Observed: ${observed}`, ...(path.length ? [`Steps: ${path.join(' → ')}`] : []),
    ...(test ? [`A test that should fail now, “${test.name}” in ${test.file}, with “${test.failsWith}”:`, `~~~~\n${test.body}\n~~~~`] : [])
  ].join('\n'))
];

/** The whole result as text, to keep or to pass on. */
export function reportText(review: OwnReview): string {
  const head = review.plain ? undefined : review.rounds[0]?.head;
  return [
    `# Review: ${review.title}`,
    ...(review.kind === 'files' ? [`Files as they were, by content:\n${(review.files ?? []).map(({ path, sha256 }) => `- ${path} ${sha256 ? `sha256 ${sha256}` : '(deleted)'}`).join('\n')}`] : head ? [`Commit ${head}`] : []),
    ...(review.outdated ? [review.outdated] : []),
    ...(review.leftOut.length ? [`Left out:\n${review.leftOut.map(({ path, why }) => `- ${path}: ${why}`).join('\n')}`] : []),
    ...review.rounds.flatMap(said),
    'Read only: nothing was run. This is advice.'
  ].join('\n\n');
}

/** What the session is told if the user sends it the findings. */
export const findingsMessage = (review: OwnReview): string => `I had this reviewed, and here is what the reviewer reported. It only read the code and can be wrong, so check each finding first. Fix the ones that hold, and tell me which don't and why.\n\n${reportText(review)}`;
