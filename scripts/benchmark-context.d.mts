export const RECORD_SCHEMA: number;
export function stable(value: unknown): string;
export function behaviourDigest(record: unknown, traces: unknown[]): string;
export interface RunMetrics {
  inferences: number;
  completedInferences: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  peakPromptTokens: number | null;
  contextBytes: number | null;
  observerErrors: number;
  compactions: number;
}
export function runMetrics(traces: Array<Record<string, any>>): RunMetrics;
export function summarize(records: Array<{ taskId: string; taskVersion: string; outcome: string; metrics: { inferences: number; inputTokens: number | null } }>): string;
export function parseArgs(argv: string[]): { out?: string; tasks: string[]; repeat: number; resume: boolean; dryRun: boolean; tasksModule?: string };
export function categoryBytes(traces: Array<Record<string, any>>): Record<string, number>;
export function categoryMetrics(traces: Array<Record<string, any>>): Record<string, number>;
export function traceProblem(traces: Array<{ sequence: number; kind: string }>, providerRequests: number): string | null;
export function storedTraces(out: string, record: Record<string, any>): Promise<{ traces?: Array<Record<string, any>>; problem?: string }>;
export function approvalDecision(
  title: string, project: string, options?: { resolveTool?: (path: string, cwd: string) => string },
): { allow: boolean; reason?: string };
export function inheritedInstructions(dir: string): Promise<string[]>;
export function afterCleanup(outcome: string, state: { workerStopped: boolean; folderRemoved: boolean }, limitations: string[]): string;
export function recordedCriterion(task: { criterion?: unknown }): string;
export function stopWorker(child: import("node:child_process").ChildProcess, closed: Promise<unknown>): Promise<boolean>;
export function recordMetrics(traces: Array<Record<string, any>>, extra: { providerRequests: number; wallMs: number }): Record<string, number | null>;
export const EVAL_RUN_FILE: string;
export const PLAN_FILE: string;
export const LOCK_FILE: string;
export function outputScope(relativeOut: string, tracksFiles: boolean): string[];
export interface BenchmarkPlan {
  planId: string;
  tasks: Array<{ id: string; version: string }>;
  trialsPerTask: number;
  custom: boolean;
  digests: { suite: string; grader: string; fixtures: string };
}
export function evalRunProblems(record: Record<string, any>): string[];
export function evalRunRecord(input: {
  records: Array<Record<string, any>>;
  plan: BenchmarkPlan;
  provenance: { baseCommit: string; worktreeDirty: boolean | null; route?: Record<string, string>; [key: string]: unknown };
  producerVersion: string;
  traces: Record<string, string>;
  unchanged?: boolean;
}): { record?: Record<string, any>; skipped?: string };
