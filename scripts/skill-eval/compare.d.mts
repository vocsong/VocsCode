import type { Runner } from './claude.mjs';
import type { Decision } from './score.mjs';

export type Version = 'current' | 'proposed';
export interface Result extends Decision {
  schemaVersion: 1; madeUp: boolean; calls: { most: number; made: number; chargedUsd: number }; modelsSeen: string[];
  earlier: { folder: string; verdict: string | null }[]; finishedAt: string;
}
export interface PlannedPair { pair: number; task: string; repeat: number; runOrder: Version[]; judgeOrder: Version[] }
export function schedule(tasks: { id: string }[], repeats: number): PlannedPair[];
export function hide(value: string, hints: string[]): string;
export function readJudgement(reply: string): { better: 1 | 2 | 'same'; reason: string } | null;
export function loadPlan(planFile: string): Promise<unknown>;
export function folderDigest(folder: string, wanted?: (file: string) => boolean): Promise<string>;
export function compare(planFile: string, options: { runner: Runner; resultsRoot: string; signal?: AbortSignal; log?: (line: string) => void }): Promise<{ folder: string; result: Result }>;
export function exitCode(result: Pick<Result, 'verdict' | 'madeUp'>): number;
export function main(argv: string[], options?: { resultsRoot?: string; paidRunner?: () => Runner; print?: (line: string) => void }): Promise<number>;
