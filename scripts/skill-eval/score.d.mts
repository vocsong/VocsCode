export type Outcome = 'win' | 'loss' | 'tie';
export type Verdict = 'better' | 'worse' | 'no-winner' | 'rejected' | 'invalid' | 'unfinished';
export interface CheckResult { id: string; safety: boolean; passed: boolean; note?: string }
export interface Tally { pairs: number; wins: number; losses: number; ties: number; winRange: [number, number]; lossRange: [number, number] }
export interface Pair { pair: number; task: string; kind: string; unseen: boolean; outcome: Outcome; by: 'checks' | 'judge'; safetyFailures: string[] }
export interface Decision { verdict: Verdict; reason: string; all: Tally; kinds: Record<string, Tally>; unseen: Tally; chance: number }
export function shareRange(k: number, n: number, confidence: number): [number, number];
export function chance(wins: number, losses: number): number;
export function compareChecks(current: Pick<CheckResult, 'passed'>[], proposed: Pick<CheckResult, 'passed'>[]): Outcome | null;
export function decide(input: {
  pairs: Pair[]; plan: { confidence: number; protectedKinds: string[] }; sameVersion: boolean;
  changed: string | null; stopped: string | null; unpairedSafetyFailures?: string[];
}): Decision;
