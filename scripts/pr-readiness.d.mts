import type { PlannedCheck } from './check-plan.mjs';

export interface ReadinessReason {
  code: string;
  detail: string;
}

export type CheckReuse =
  | { id: string; action: 'carry-forward' }
  | { id: string; action: 'rerun'; reason: string };

interface MergeReadback {
  state?: string;
  mergedAt?: string | null;
  mergeCommit?: { oid: string } | null;
  headRefOid?: string;
  mergeStateStatus?: string;
}

export type MergeOutcome =
  | { status: 'refused'; reason: ReadinessReason }
  | (MergeReadback & { status: 'merged'; state: 'MERGED'; headRefOid: string; warning?: string })
  | (MergeReadback & { status: 'queued'; state: 'OPEN'; detail: string })
  | (MergeReadback & { status: 'failed'; detail: string });

export interface ReadinessReport {
  status: 'READY' | 'NOT READY';
  pr: string;
  head: string;
  base: string;
  baseRefName: string;
  reasons: ReadinessReason[];
  warnings: ReadinessReason[];
  reuse: CheckReuse[];
  proposed: PlannedCheck[];
  note: string;
  merge?: MergeOutcome;
}

export type ReadinessResult =
  | { exitCode: 0 | 1; report: ReadinessReport }
  | { exitCode: 2; report: { status: 'ERROR'; error: string } };

export function runReadiness(args: readonly string[]): ReadinessResult;
