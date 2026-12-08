export interface BenchmarkStep {
  tool?: string;
  args?: Record<string, unknown>;
  text?: string;
  echoToolResult?: RegExp;
  requireToolResult?: RegExp;
}
export interface BenchmarkTask {
  id: string;
  version: number;
  category: string;
  files: Record<string, string>;
  prompt: string;
  steps: BenchmarkStep[];
  /** What the grade checks, fixed when the task is written; the only grade text a record carries. */
  criterion: string;
  grade(cwd: string, reply: string): Promise<{ pass: boolean }>;
}
export const TASKS: BenchmarkTask[];
