export interface RunRequest {
  role: 'agent' | 'judge'; cwd: string; prompt: string; model: string; effort: string; tools: string[]; skill?: string;
  timeoutSeconds: number; maxUsd: number; signal?: AbortSignal;
}
export interface RunOutcome {
  answer: string; problem: string | null; setupError?: string; models?: string[];
  costUsd?: number | null; tokens?: number | null; requests?: number | null; retries?: number | null; usedSkill?: boolean | null;
}
export interface Runner { madeUp: boolean; version(): Promise<string>; run(request: RunRequest): Promise<RunOutcome> }
export function claudeArgs(request: Pick<RunRequest, 'role' | 'model' | 'effort' | 'tools' | 'skill' | 'maxUsd'>): string[];
export function cleanEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function readSession(output: string, options: { role: 'agent' | 'judge'; skill?: string; ended?: string | null }): RunOutcome;
export function claudeRunner(options?: { command?: string[]; env?: NodeJS.ProcessEnv }): Runner;
