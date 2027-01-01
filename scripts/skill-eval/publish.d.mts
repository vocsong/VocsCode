import type { Verdict } from './score.mjs';

export type Step = 'locked' | 'ready' | 'moved-away' | 'moved-in' | 'recorded';
/** Called after each step of a change, so a test can stop it there. */
type OnStep = (step: Step) => void | Promise<void>;
export interface DecisionRecord {
  schemaVersion: 1; id: string; decision: 'publish' | 'keep-current'; skill: string; versions: { current: string; proposed: string };
  comparison: string; evidence: Record<'frozen.json' | 'result.json' | 'runs.jsonl', string>; madeUp: boolean; verdict: Verdict; result: string;
  target: string | null; by: string; reason: string; decidedAt: string;
}
export function review(options: { comparison: string; target: string }): Promise<{ text: string; reasons: string[]; code: string | null }>;
export function recordDecision(options: { comparison: string; target?: string; approve?: string; by?: string; reason?: string }): Promise<DecisionRecord>;
export function publish(options: { comparison: string; confirm?: string; onStep?: OnStep }): Promise<{ target: string }>;
export function undo(options: { comparison: string; confirm?: string; by?: string; reason?: string; onStep?: OnStep }): Promise<{ target: string }>;
export function recover(options: { target: string }): Promise<'nothing-to-do' | 'not-started' | 'taken-back' | 'finished'>;
export function main(argv: string[], options?: { print?: (line: string) => void }): Promise<number>;
