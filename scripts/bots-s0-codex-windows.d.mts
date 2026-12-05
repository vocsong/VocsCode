export const BINARY_PIN: Readonly<{ version: string; sha256: string }>;
export function finishFixture(dir: string, nativeLaunchAttempted: boolean): 'complete' | 'retained-or-incomplete';
export function pinnedBinary(file: string | undefined): boolean;
export function removeFixture(dir: string, budget: { left: number }, depth?: number): void;
export function evaluatePreflight(input?: unknown): {
  schema: 1;
  purpose: 'diagnostic-only';
  policy: string;
  qualification: 'BLOCKED';
  runtime: { version: string; sha256: string } | null;
  reason: string;
  unconfinedAControl: 'read' | 'unproven';
  launch: string;
  cleanup: 'complete' | 'incomplete' | 'retained-or-incomplete' | 'not-run';
  route: { selected: 'unobserved'; effective: 'unknown' };
  checks: Record<string, { expected: string; observed: 'unproven' }>;
};
