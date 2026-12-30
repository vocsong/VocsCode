export type Version = 'A' | 'B';
export type Verdict = 'faster' | 'within-limit' | 'slower' | 'cant-tell' | 'not-valid';
export type Statistic = 'mean' | 'median' | 'p95' | 'p99';
export interface AbbaPlan {
  name: string;
  a: string;
  b: string;
  workload: string[];
  metric: string;
  unit: string;
  statistic: Statistic;
  acceptedSlowdownPercent: number;
  minSamplesPerRun: number;
  confidence: number;
  minBlocks: number;
  maxBlocks: number;
  warmupRuns: number;
  runTimeoutSeconds: number;
  maxBusyPercent: number;
}
export type AbbaPlanInput = Omit<AbbaPlan, 'warmupRuns' | 'runTimeoutSeconds' | 'maxBusyPercent'> & Partial<AbbaPlan>;
export interface Look {
  blocks: number;
  changePercent: number;
  lowerPercent: number;
  upperPercent: number;
  verdict: Exclude<Verdict, 'not-valid'>;
}
export interface MachineInfo {
  hardware: { platform: string; release: string; arch: string; cpu: string | null; cores: number; memoryBytes: number; node: string };
  powerMode: string | null;
}
export interface EarlierAttempt { attempt: string; verdict: Verdict | 'unfinished'; reason: string; blocks: number; restartReason?: string }
export interface AbbaResult {
  schemaVersion: 1;
  comparison: string;
  valid: boolean;
  verdict: Verdict;
  reason: string;
  completed: boolean;
  blocks: number;
  looks: Look[];
  busiestPercent: number | null;
  finishedAt: string;
  earlierAttempts: EarlierAttempt[];
  otherComparisons: Array<EarlierAttempt & { comparison: string; name: string; metric: string }>;
}
export interface MeasureInput { version: Version; build: string; plan: AbbaPlan; base: string; signal?: AbortSignal; block: number | null; sequence: number }
export interface MeasureOutcome { samples?: number[]; problem?: string; errors?: string }
export const METHOD: string;
export function parsePlan(input: unknown, base?: string): AbbaPlan;
export function plannedLooks(minBlocks: number, maxBlocks: number): number[];
export function blockOrder(index: number): Version[];
export function parseArgs(argv: string[]): { plan?: string; dryRun: boolean; restart?: string; help: boolean };
export function statisticOf(samples: number[], statistic: Statistic): number;
export function tCritical(confidence: number, df: number): number;
export function blockLogRatio(runs: Array<{ version: Version; value: number }>): number;
export function examine(ratios: number[], settings: { acceptedSlowdownPercent: number; confidence: number; looks: number }): Look;
export function buildDigest(folder: string): Promise<string>;
export function machineInfo(): Promise<MachineInfo>;
export function summarize(input: { plan: AbbaPlan; machine: MachineInfo; result: AbbaResult; raw: { looks: number[]; sameBuild: boolean; restartReason?: string } }): string;
export function compare(input: unknown, options: {
  resultsRoot: string;
  base?: string;
  dryRun?: boolean;
  restart?: string;
  signal?: AbortSignal;
  log?: (line: string) => void;
  measure?: (input: MeasureInput) => Promise<MeasureOutcome>;
  machine?: () => Promise<MachineInfo>;
  busy?: (ms: number) => Promise<number | null>;
}): Promise<{ folder: string; result: AbbaResult }>;
export function exitCode(result: { verdict: Verdict }): number;
export function main(argv: string[], options?: { resultsRoot?: string }): Promise<number>;
