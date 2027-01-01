import type { TestMatrix } from '../src/shared/test-matrix';

export const ARTIFACT_PREFIX: string;
export const REPORT_FILE: string;
export const PROBLEMS: Record<string, string>;
export const EXEMPTIONS: Record<string, string>;
export interface ExpectedGroup {
  suite: string; title: string; system: 'linux' | 'windows' | 'macos'; arch: string; shards: number; job: string; runner: string;
  runs: ('develop-pr' | 'release')[]; unless?: string; skips: 'none' | 'declared'; package?: true;
}
export interface Expected { groups: ExpectedGroup[]; uncounted: { title: string; system: string; job: string }[]; systemsNotRun: string[] }
export interface MatrixInput {
  expected: Expected; kind: 'develop-pr' | 'release'; exempt?: Record<string, boolean>; commit: string; runId: number | null;
  jobs: { name: string; conclusion: string | null; labels: string[] }[] | undefined; reports: { artifact: string; report: unknown }[];
}
export function parseReport(value: unknown): object | undefined;
export function exemptions(files: string[], checkout: string): Record<'documents' | 'no-builder-code' | 'no-bot-code', boolean>;
export function checkMatrix(input: MatrixInput): Pick<TestMatrix, 'verdict' | 'expected' | 'arrived' | 'groups' | 'uncounted' | 'unexpected' | 'systemsNotRun'>;
export function summary(matrix: unknown): string;
export function readReports(dir: string): { artifact: string; report: unknown }[];
