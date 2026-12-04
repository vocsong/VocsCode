export function evaluatePreflight(input?: unknown): {
  schema: 1;
  purpose: 'diagnostic-only';
  policy: string;
  qualification: 'BLOCKED';
  runtime: { version: string; sha256: string } | null;
  reason: string;
  unconfinedAControl: 'read' | 'unproven';
  launch: string;
  cleanup: 'complete' | 'incomplete' | 'not-run';
  route: { selected: 'unobserved'; effective: 'unknown' };
  checks: Record<string, { expected: string; observed: 'unproven' }>;
};
