// Type declarations for the Linux S0 sandbox diagnostic

export interface BinaryPin {
  readonly version: string;
  readonly sha256: string;
}

export const BINARY_PIN: BinaryPin;

export interface CheckResult {
  expected: string;
  observed: string;
}

export interface PreflightResult {
  schema: number;
  purpose: string;
  policy: string;
  qualification: 'PASS' | 'PARTIAL' | 'BLOCKED';
  runtime: { version: string; binary: string } | null;
  platform: { os: string; release: string; arch: string } | null;
  reason: string;
  checks: Record<string, CheckResult>;
  cleanup: 'complete' | 'retained' | 'not-run';
}

export interface ProbeInput {
  runtime?: { version: string; binary: string };
  platform?: { os: string; release: string; arch: string };
  checks?: Record<string, string>;
  cleanup?: string;
  blocked?: boolean;
  reason?: string;
}

export function evaluatePreflight(input: ProbeInput): PreflightResult;
export function probe(bin?: string): ProbeInput;
