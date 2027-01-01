export interface Break {
  id: string;
  /** What the mistake would do to the user. */
  why: string;
  file: string;
  /** In `file` exactly once. */
  find: string;
  replace: string;
  testFile: string;
  /** Its full name, with those of every `describe` around it. */
  test: string;
}
export interface BreakResult { id: string; status: 'caught' | 'survived' | 'invalid' | 'timed-out'; detail: string; ms: number }

export function checkList(list: unknown): void;
export function runMutations(options: {
  root: string; list: readonly Break[]; dir?: string; timeoutMs?: number; atOnce?: number;
  onResult?: (result: BreakResult) => void; warn?: (text: string) => void;
}): Promise<BreakResult[]>;
