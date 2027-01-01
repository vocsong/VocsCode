/**
 * Whether every expected test group of a CI run really ran, as its closing check saw it
 * (`scripts/matrix-check.mjs`). A report only: it holds nothing and is no permission to merge.
 */

export type TestSystem = 'linux' | 'windows' | 'macos';
export const TEST_SYSTEMS: Record<TestSystem, string> = { linux: 'Linux', windows: 'Windows', macos: 'macOS' };

/** What can be wrong with a group. `{}` is replaced by the problem's detail. */
export const MATRIX_PROBLEMS = {
  missing: 'No report arrived.',
  duplicate: 'It was reported {} times.',
  'wrong-commit': 'It tested another commit, {}.',
  'wrong-run': 'Its report is from another run.',
  'wrong-system': 'It ran on {}.',
  'wrong-artifact': 'Its report came under another name, {}.',
  malformed: 'Its report can’t be read.',
  'no-results': 'The tests left no results.',
  'zero-tests': 'No test ran.',
  failed: 'Failed tests: {}.',
  'run-failed': 'The test run itself didn’t end well.',
  skipped: 'Tests skipped that should run: {}.',
  'same-tests': 'It ran the same files as {}.',
  'no-package': 'It doesn’t name the package it opened.',
  'no-job': 'Its job is not in this run.',
  'job-not-successful': 'Its job ended as {}.',
  'jobs-unknown': 'GitHub’s list of jobs couldn’t be read.'
} as const;
export type MatrixProblemCode = keyof typeof MATRIX_PROBLEMS;
export interface MatrixProblem { code: MatrixProblemCode; detail?: string | undefined }

export const MATRIX_EXEMPTIONS = {
  documents: 'only documents changed',
  'no-builder-code': 'no Builder code changed',
  'no-bot-code': 'nothing the bots test depends on changed'
} as const;

export interface MatrixGroup {
  suite: string;
  title: string;
  system: TestSystem;
  arch: string;
  shard: number;
  shards: number;
  job: string;
  artifact: string;
  /** null: nobody said. Never shown as zero. */
  tests: { run: number; failed: number; skipped: number } | null;
  package?: { name: string; sha256: string } | undefined;
  /** `other-run`: it belongs to another kind of run, such as a push to develop. */
  state: 'ok' | 'problem' | 'not-applicable' | 'other-run';
  reason?: keyof typeof MATRIX_EXEMPTIONS | undefined;
  problems: MatrixProblem[];
}

export interface TestMatrix {
  schemaVersion: 1;
  repository: string | null;
  kind: 'develop-pr' | 'release';
  /** What was tested. For a pull request that is the merge of `head` into its target. */
  commit: string;
  head: string;
  runId: number | null;
  attempt: number | null;
  /** Where the list of expected groups came from. `change`: from the change itself, since its target had none. */
  source: 'target' | 'commit' | 'change';
  verdict: 'complete' | 'incomplete' | 'nothing-expected';
  expected: number;
  arrived: number;
  groups: MatrixGroup[];
  /** Jobs that run tests without counting them. */
  uncounted: Array<{ title: string; system: TestSystem; job: string; state: 'uncounted' | 'problem' | 'not-applicable'; problems: MatrixProblem[] }>;
  /** Reports that belong to no expected group. */
  unexpected: string[];
  systemsNotRun: TestSystem[];
}

export const matrixProblemText = ({ code, detail }: MatrixProblem): string => MATRIX_PROBLEMS[code].replace('{}', () => detail ?? 'unknown');

/** `held`: why there is nothing to show. */
export type JobTestMatrix = { matrix: TestMatrix; url: string } | { held: string };
