export const TRACKING_TITLE: string;

export type SignalPlan = { action: 'open' | 'comment' | 'close' | 'none'; body?: string; failing?: string[] };

export function planSignal(input: {
  conclusion: string;
  jobs: { name: string; conclusion: string | null }[];
  sha: string;
  runUrl: string;
  openIssue?: number;
}): SignalPlan;

export function runSignal(env: Record<string, string | undefined>, gh?: (args: string[]) => string): SignalPlan;
