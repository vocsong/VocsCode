/** What checks and reviews of one project took, from what the app and the engine have on file. Read only; nothing here is an estimate. */

/** `p95` needs at least this many values: with fewer, one value alone decides it. */
export const P95_SAMPLE = 20;

/** Times in milliseconds. What nobody recorded is counted in `unknown` and never becomes zero. */
export interface Spread { median: number | null; p95: number | null; total: number; sample: number; unknown: number }

export interface ReviewCosts {
  /** Reviewer and investigator sessions that are over. */
  sessions: number;
  /** Until one started, at work, and both together. */
  waiting: Spread;
  running: Spread;
  total: Spread;
  /** As the harness counted them. `unknown`: sessions without a count. */
  tokens: { total: number; sample: number; unknown: number };
  /** As the harness reports it. A subscription doesn't bill it. */
  usd: { total: number; sample: number; unknown: number };
}

export interface CheckCost { check: string; running: Spread }

export interface CheckCosts {
  /** Reports they come from, and the time these span. */
  reports: number;
  since: number | null;
  runs: Spread;
  /** The ones that took longest together. */
  checks: CheckCost[];
  /** Runs on the same base, files, tools and definition as an earlier one. Whether they were needed is another question. */
  repeated: { runs: number; ms: number };
  /** Reports that could not be read, and older ones that were not looked at. */
  unreadable: number;
  older: number;
}

export interface ProjectCosts { reviews: ReviewCosts; checks: CheckCosts; at: number }

export function spread(values: readonly (number | undefined)[]): Spread {
  const known = values.filter((value) => value !== undefined && Number.isFinite(value) && value >= 0).map(Number).sort((a, b) => a - b);
  const at = (share: number): number | null => known[Math.max(Math.ceil(known.length * share) - 1, 0)] ?? null;
  return { median: at(0.5), p95: known.length >= P95_SAMPLE ? at(0.95) : null, total: known.reduce((sum, value) => sum + value, 0), sample: known.length, unknown: values.length - known.length };
}
