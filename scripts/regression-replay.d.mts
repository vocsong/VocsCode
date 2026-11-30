type SideStatus = 'failed' | 'passed' | 'skipped' | 'not-collected' | 'setup-error';

interface ReplaySide {
  sha: string;
  status: SideStatus;
  reason?: string;
  message?: string;
}

export function runReplay(args: string[], cwd?: string, signal?: AbortSignal): Promise<
  | { exitCode: 2; result: { verdict: 'INCONCLUSIVE'; reason: string } }
  | { exitCode: 0 | 1; result: {
    verdict: 'CONFIRMED' | 'INCONCLUSIVE'; reason: string; seed: number | null;
    baseline: ReplaySide; candidate: ReplaySide;
  } }>;
