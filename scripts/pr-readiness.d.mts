import type { PlannedCheck } from './check-plan.mjs';

export interface ReadinessReason {
  code: string;
  detail: string;
}

export type CheckReuse =
  | { id: string; action: 'carry-forward' }
  | { id: string; action: 'rerun'; reason: string };

export type MergeOutcome =
  | { status: 'refused'; reason: ReadinessReason }
  | { status: 'merged'; state: 'MERGED'; mergedAt: string; mergeCommit: { oid: string } }
  | { status: 'queued'; state: 'OPEN'; mergedAt: null; mergeCommit: null; detail: string }
  | { status: 'failed'; state?: string; mergedAt?: string | null; mergeCommit?: { oid: string } | null; detail: string };

export interface ReadinessReport {
  status: 'READY' | 'NOT READY';
  pr: string;
  head: string;
  base: string;
  baseRefName: string;
  reasons: ReadinessReason[];
  reuse: CheckReuse[];
  proposed: PlannedCheck[];
  note: string;
  merge?: MergeOutcome;
}

export type ReadinessResult =
  | { exitCode: 0 | 1; report: ReadinessReport }
  | { exitCode: 2; report: { status: 'ERROR'; error: string } };

export function runReadiness(args: readonly string[]): ReadinessResult;
