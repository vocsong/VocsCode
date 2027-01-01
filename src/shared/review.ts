/**
 * Reviews of a bot's jobs: the records the app keeps of them, and what the job's card shows. Shared by main and
 * renderer; keep it free of Node, Electron and DOM imports.
 */
import type { BotLimit } from './bot-limits';
import type { BotJob } from './bots';
import type { EffortLevel, HarnessId, ModelRef } from './harness-types';
import type { OwnFacts } from './own-review';

/** What a session of a job is for. A bot's own `role` text is something else. */
export type SessionRole = 'builder' | ReviewAxis | 'investigator';
/** The question a reviewer answers. Standards: correct, and by the project's rules. Spec: what was asked, no less and no more. In the order they run. */
export const REVIEW_AXES = ['standards', 'spec'] as const;
export type ReviewAxis = (typeof REVIEW_AXES)[number];
/** `harness`: a preference in the harness's own settings file. */
export type SettingSource = 'call' | 'session' | 'job' | 'bot' | 'app' | 'harness' | 'none';
export type ModelFamily = 'claude' | 'gpt' | 'gemini' | 'grok' | 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'mistral' | 'llama' | 'minimax' | 'unknown';
export type ReviewIndependence = 'same' | 'different' | 'unknown';

/** Per job: 5 sessions are planned, and past 9 each start needs the user's word. New commits and new criteria reset neither. */
export const REVIEW_LIMITS = { rounds: 2, planned: 5, sessions: 9 } as const;
/** What the app does by itself when the target branch moves, before it asks: reviews done again for a job, and moves it goes along with. */
export const BASE_LIMITS = { redone: 2, moves: 3 } as const;
export const CRITERIA_LIMITS = { count: 30, length: 1_000 } as const;
/** The harnesses the app can keep a reviewer inside its copy on. `src/main/review/harnesses.ts` says how for each. */
export const REVIEW_HARNESSES = ['claude', 'pi'] as const satisfies readonly HarnessId[];
export type ReviewHarness = (typeof REVIEW_HARNESSES)[number];
export const canReview = (harness: HarnessId): harness is ReviewHarness => (REVIEW_HARNESSES as readonly HarnessId[]).includes(harness);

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
  /** The task as accepted. The first one is the job's brief, and changed criteria make another. `criteria`: absent if the user was never asked for them. */
  briefs: { revision: number; text: string; at: number; criteria?: string[] }[];
  /** Sessions the user allowed beyond the limit. */
  granted?: number;
  /** What is allowed comes from a switch, not from a start of the user's own. Every step then asks that switch again. */
  auto?: boolean;
  /** The user agreed that one unclear or disputed finding of it may be looked into by itself. Absent in what was allowed before the app asked for that. */
  investigates?: boolean;
  /** The user wants the findings sent although one of the reviews gave no answer. */
  partial?: boolean;
  /** GitHub was last asked to test this commit again together with this tip of the target. Saved before it is asked, so it is asked once. */
  refreshed?: { head: string; base: string; at: number };
  /** The user asked for it outside a bot's job. Only in the file of those reviews. */
  own?: OwnFacts;
  /** The user paused it: nothing of it starts or is sent until they go on, and nothing of the job is merged. */
  paused?: { at: number };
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
  /** Its reviewers get what changed on the target up to that tip and matters here. */
  shown?: boolean;
  mergeBase: string;
  patchId: string;
  brief: number;
  /** Of the rules as they are on the target's tip. */
  rulesDigest: string;
  by: 'you' | 'app';
  at: number;
  /** The job had been stopped before, and the user wanted it reviewed all the same. */
  afterStop?: boolean;
  /** Axes that were left out for it and why. `attemptId`: the earlier review that still stands for it. */
  notRun?: { axis: ReviewAxis; why: string; attemptId?: string }[];
}

/** What the Spec reviewer says of one criterion. `evidence`: findings, or places in the commit. */
export interface CriterionResult { id: string; result: 'pass' | 'fail' | 'unclear'; seen: string; evidence: string[] }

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
  /** `criteria`: the user changed the criteria, on the same round. `base`: the target branch moved in a way that matters, also on the same round. */
  why: 'first' | 'recheck' | 'replacement' | 'criteria' | 'base';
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
  criteria?: CriterionResult[];
  /** It was asked once to correct the form of its report. */
  corrected?: boolean;
  /** A usage limit cut it off. It waits, and goes on in the same session. */
  limited?: boolean;
  /** The review that the app closed on, which this one was started for by itself. One of these is not replaced again. */
  replaces?: string;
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
  /** The criteria that fail by it. */
  fails?: string[];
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

/** The described test passed as it was described, so it shows no defect. Kept word for word with the proof, since an older version drops any new field of one. */
export const TEST_PASSED = 'The described test passed, so there is nothing to repair.';
/** What the described test decided, as far as the app saw it run. That goes before what any session says. */
export function decidedByTest(proof: FindingProof | undefined): 'real' | 'not-confirmed' | undefined {
  if (proof?.state === 'confirmed') return 'real';
  return proof?.state === 'not-failing' && proof.detail === TEST_PASSED && !proof.changedTest ? 'not-confirmed' : undefined;
}

/** `disputed`: the builder says it is wrong, or could not confirm it. `unclear`: nobody could show it either way. `suspicion`: the reviewer itself could not show it. */
export const QUESTION_KINDS = ['disputed', 'unclear', 'suspicion'] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];
/** `existing`: it was there before the change. `interaction`: two changes together. */
export const DIAGNOSES = ['reproduced', 'infrastructure', 'existing', 'interaction', 'unresolved'] as const;
export type DiagnosisResult = (typeof DIAGNOSES)[number];
export const INVESTIGATION_STATUSES = ['queued', 'running', 'answered', 'interrupted', 'stopped', 'stale'] as const;
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];

/** What an investigator makes of its question. An opinion with evidence: it settles nothing and lifts no required check. */
export interface Diagnosis {
  result: DiagnosisResult;
  because: string;
  /** What "reproduced" rests on. The investigator itself runs nothing. */
  basis?: 'output' | 'code';
  /** The steps that lead there. */
  path: string[];
  evidence: { place: string; shows: string }[];
  notChecked: string[];
}

/** One question about one finding, answered by a session of its own that only reads. Kept beside the reviews, never among them. */
export interface Investigation {
  v: 1;
  /** Made like that of a review, so an older version takes its session for a review that is over. */
  id: string;
  scopeId: string;
  candidateId: string;
  findingId: string;
  kind: QuestionKind;
  question: string;
  by: 'you' | 'app';
  /** What it is bound to besides the commit. Under another one its answer is only history. */
  generation: number;
  brief: number;
  /** Who gets the code, and a digest of the address, as it was agreed to. */
  sendsTo: string;
  route: string;
  status: InvestigationStatus;
  detail?: string;
  diagnosis?: Diagnosis;
  sessionId?: string;
  settings?: ReviewSettings;
  builderModel?: string;
  independence?: ReviewIndependence;
  manifest?: string;
  limitations?: string[];
  /** Its answer as sent, by hash. */
  report?: string;
  corrected?: boolean;
  limited?: boolean;
  /** The one the app closed on, which this was started for by itself. */
  replaces?: string;
  /** The job had been stopped before, and the user asked all the same. */
  afterStop?: boolean;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
}
export const isLiveInvestigation = ({ status }: Pick<Investigation, 'status'>): boolean => status === 'queued' || status === 'running';

/** Saved before anything is started or sent. */
export interface ReviewOperation {
  v: 1;
  id: string;
  scopeId: string;
  attemptId: string;
  /** The reviews whose findings one packet answers. Absent: only `attemptId`. */
  attemptIds?: string[];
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

/** Whether what was found for one candidate still holds at `head`, once it lands on `to`. Made before a merge, each time the target moved. */
export interface BaseCheck {
  v: 1;
  id: string;
  scopeId: string;
  candidateId: string;
  head: string;
  from: { name: string; sha: string };
  to: string;
  /** The revision of the task that counted then. */
  brief: number;
  /** What moved there and matters to the change. */
  files: string[];
  /** The reviews that have to be done again. None: it survives. */
  redo: ReviewAxis[];
  /** Why, in a few words. */
  reason: string;
  /** They can't be merged as they are. */
  conflict?: boolean;
  /** The job has commits of its own since, so this is no question of the target any more. */
  newer?: boolean;
  at: number;
}

/** The last commit a job handed over. `over`: nothing comes of it any more, for the reason in `note`, if there is one to tell. */
export interface HandedOver { v: 1; jobId: string; head: string; at: number; over?: boolean; note?: string }

export interface ReviewState {
  version: 1;
  scopes: DeliveryScope[];
  candidates: ReviewCandidate[];
  attempts: ReviewAttempt[];
  findings: ReviewFinding[];
  operations: ReviewOperation[];
  /** Absent in a file from before there were any. */
  baseChecks?: BaseCheck[];
  /** Absent as long as there was none. An older version keeps them unread. */
  investigations?: Investigation[];
  /** Switches the user agreed to with an investigation. Beside `auto`, which an older version refuses with a field it doesn't know. Only `src/main/review/auto.ts` reads them. */
  autoInvestigates?: unknown;
  /** The switches of `review-auto.ts`, as they were saved. Only `src/main/review/auto.ts` reads them. */
  auto?: unknown;
  /** Commits that were handed over, one per job, as `HandedOver`. Only `src/main/review/recovery.ts` reads them. */
  handed?: unknown;
  /** Version 2 of this file: the switch, places and merges of `merge-queue.ts`. Only `src/main/integration/operations.ts` reads them. */
  mergeQueue?: unknown;
  mergeItems?: unknown;
  mergeOperations?: unknown;
  /** The switches of `Tuning`. Only `src/main/verification/tuning.ts` reads them. */
  tuning?: unknown;
}

/** What the user can do about a job's review. `start` names the commit they were shown. */
/** `criteria`: absent keeps those the job has. `more`: they saw that this goes past the limit. `investigate`: they were told that a dispute after the repair may cost one more session. */
export type ReviewAction = { action: 'start'; head: string; agreement: string; repair: boolean; investigate?: boolean; criteria?: string[]; more?: boolean } | { action: 'investigate'; finding: string; agreement: string; more?: boolean } | { action: 'stop' | 'pause' | 'resume' | 'repair' | 'no-repair' };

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
  /** What is left for this job. A start that needs more than `most` has to be allowed. */
  sessions: { planned: number; most: number };
  /** Standards has no result for this commit yet. */
  standards: boolean;
  /** Those the job has, or `suggested` ones taken from its task. */
  criteria: string[];
  suggested?: boolean;
  /** Why a reviewer that passed before would look again. */
  again?: string[];
  /** The criteria Spec has judged this commit by. */
  judged?: string[];
  /** It is only held because nothing is left to check: other criteria can still be. */
  revisable?: boolean;
  /** Findings can still go to the builder. */
  repairable: boolean;
}

/** What looking into one finding would do, shown before it does. */
export interface InvestigationQuote extends Pick<ReviewQuote, 'jobId' | 'held' | 'head' | 'harness' | 'model' | 'effort' | 'sendsTo' | 'agreement' | 'used' | 'sessions'> {
  finding: string;
  ref: string;
  question: string;
  /** This question has been looked into already. */
  again?: boolean;
}

export const sameCriteria = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((text, at) => text === other[at]);
/** What a start with these criteria runs. The dialog and the app both ask this, so what is shown is what starts. */
export const axesOf = ({ standards, judged }: Pick<ReviewQuote, 'standards' | 'judged'>, criteria: readonly string[]): ReviewAxis[] => [
  ...(standards ? ['standards' as const] : []), ...(criteria.length && !(judged && sameCriteria(judged, criteria)) ? ['spec' as const] : [])
];
export const criterionId = (at: number): string => `AC${at + 1}`;

const MARKER = /^\s*(?:[-*•]\s+(?:\[[ xX]\]\s+)?|\(?\d{1,2}[.)]\s+|AC\d{1,2}\s*[:.)-]\s*)/;
/** One criterion per line, without the mark of a list. */
export const criteriaOf = (text: string): string[] => [...new Set(text.split('\n').map((line) => line.replace(MARKER, '').trim().slice(0, CRITERIA_LIMITS.length).trim()).filter(Boolean))].slice(0, CRITERIA_LIMITS.count);
/** The criteria a task seems to name: the list under such a heading, else its numbered list. Only a suggestion. */
export function criteriaIn(task: string): string[] {
  const lines = task.split('\n');
  const heading = lines.findIndex((line) => /^\W*(?:acceptance(?: criteria)?|criteria|done (?:when|means))\W*$/i.test(line));
  const from = heading < 0 ? lines : lines.slice(heading + 1);
  const isItem = (line: string) => heading < 0 ? /^\s*(?:\(?\d{1,2}[.)]\s+|AC\d)/.test(line) : MARKER.test(line);
  const start = from.findIndex(isItem);
  if (start < 0 || (heading >= 0 && from.slice(0, start).some((line) => line.trim()))) return [];
  const list = from.slice(start);
  // Another heading or paragraph ends it.
  const end = list.findIndex((line) => line.trim() && !isItem(line) && !/^\s{2,}/.test(line));
  const items: string[] = [];
  for (const line of end < 0 ? list : list.slice(0, end)) {
    if (isItem(line)) items.push(line);
    else if (line.trim()) items.push(`${items.pop() ?? ''} ${line.trim()}`);
  }
  return criteriaOf(items.join('\n'));
}

export interface JobReviewRound extends Pick<ReviewAttempt, 'id' | 'axis' | 'round' | 'why' | 'status' | 'detail' | 'sessionId' | 'settings' | 'independence' | 'inspected' | 'limitations' | 'startedAt' | 'endedAt'> {
  head: string;
  /** What it rests on is gone or was changed. */
  unverifiable?: boolean;
  /** It waits for this, and then goes on in its session. */
  limit?: BotLimit;
  target: { name: string; sha: string };
  /** With their words as they were for this review. */
  criteria?: (CriterionResult & { text: string })[];
  /** `earlier`: what the builder said to it, and what the app saw, before this recheck named it again. */
  findings: (Omit<ReviewFinding, 'v' | 'attemptId'> & { earlier?: Pick<ReviewFinding, 'proof' | 'answer'> })[];
}

export interface JobInvestigation extends Pick<Investigation, 'id' | 'findingId' | 'kind' | 'question' | 'by' | 'status' | 'detail' | 'diagnosis' | 'sessionId' | 'settings' | 'independence' | 'limitations'> {
  limit?: BotLimit;
  /** About another commit or other criteria than count now. */
  outdated?: boolean;
  unverifiable?: boolean;
}

/** One job's reviews, as its card shows them. */
export interface JobReview {
  jobId: string;
  repair: boolean;
  /** By the user, until they go on. */
  paused?: boolean;
  /** What starts by itself waits, for this reason. */
  waits?: string;
  used: number;
  most: number;
  rounds: JobReviewRound[];
  /** What stands for each axis now. `id`: its review. `why`: it was left out for this commit. `base`: what a moved target branch means for it. Neither one's result ever speaks for the other. */
  axes: { axis: ReviewAxis; id?: string; why?: string; base?: string }[];
  /** The findings are with the builder, or could not be sent. */
  repairing?: { state: 'waiting' | 'sent' | 'held' | 'answered'; detail?: string };
  /** The builder's commits since are not part of any review. */
  outdated?: boolean;
  /** The commit it still counts for although it is not the reviewed one: only the target branch was taken in. */
  covers?: string;
  investigations?: JobInvestigation[];
  /** Findings that can be looked into. `waits`: why the app doesn't do it by itself although reviews are automatic. */
  questions?: { findingId: string; kind: QuestionKind; again?: boolean }[];
  questionsWait?: string;
}

export const STATUS_WORDS: Record<ReviewStatus, string> = {
  queued: 'Waiting to start', running: 'Reviewing', passed: 'Nothing found', changes: 'Changes needed', inconclusive: 'Inconclusive', interrupted: 'Interrupted', stopped: 'Stopped', stale: 'Out of date'
};
export const INDEPENDENCE_WORDS: Record<ReviewIndependence, string> = { same: 'Same model family', different: 'Different model family', unknown: 'Model family unknown' };

export const DIAGNOSIS_WORDS: Record<DiagnosisResult, string> = {
  reproduced: 'Reproduced', infrastructure: 'Only the computer or its setup', existing: 'Was there before', interaction: 'Two changes together', unresolved: 'Unresolved'
};
/** What a diagnosis rests on and leaves open, in the app's own words. */
export function diagnosisBasis({ result, basis }: Pick<Diagnosis, 'result' | 'basis'>): string {
  const rests = result !== 'reproduced' ? '' : basis === 'output' ? ' It rests on output the app saw in the builder’s session.' : ' It rests on a path in the code.';
  return `Nothing was run for this: the investigator only read.${rests}${result === 'existing' ? ' Every required check still has to pass.' : ''} It is an opinion and settles nothing.`;
}

export const AXIS_WORDS: Record<ReviewAxis, string> = { standards: 'Standards', spec: 'Spec' };

export const currentRounds = ({ axes, rounds }: Pick<JobReview, 'axes' | 'rounds'>): JobReviewRound[] => axes.flatMap(({ id }) => rounds.find((round) => round.id === id) ?? []);
/** From what matters most to what matters least. */
const WORST: readonly ReviewStatus[] = ['running', 'queued', 'changes', 'inconclusive', 'interrupted', 'stopped', 'stale', 'passed'];
/** Of all axes together: a pass on one never hides what another found, or that it gave no answer. */
export function overallStatus(review: Pick<JobReview, 'axes' | 'rounds'>): ReviewStatus | undefined {
  const all = currentRounds(review).map(({ status }) => status);
  return WORST.find((status) => all.includes(status));
}

/** What a pull request still needs besides this review. A review is advice and lifts none of it. */
export function missingForPullRequest(job: Pick<BotJob, 'pr' | 'plain'>, review: JobReview, mergesItself: boolean): string[] {
  const last = review.rounds.at(-1);
  if (!last || job.plain) return [];
  const { pr } = job;
  const open = pr?.state === 'open';
  return [
    ...(overallStatus(review) === 'passed' && !review.outdated && !currentRounds(review).some(({ unverifiable }) => unverifiable) ? [] : ['A clean review of the latest commit, as advice: it holds nothing back']),
    ...(open ? [] : ['An open pull request']),
    ...(open && pr.head !== last.head && pr.head !== review.covers ? ['The reviewed commit in the pull request'] : []),
    ...(open && pr.checks !== 'passed' ? [pr.checks === 'failed' ? 'Passing checks (they failed)' : pr.checks === 'running' ? 'Checks, which are still running' : 'Checks'] : []),
    'Independent verification, where the project asks for it: a reviewer only reads',
    ...(mergesItself ? [] : ['Your merge decision'])
  ];
}
