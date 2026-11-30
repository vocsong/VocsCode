export interface PullRequestRecord {
  url: string;
  repo: string;
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  createdAt: number;
  updatedAt: number;
  mergedAt?: number;
  closedAt?: number;
  additions: number;
  deletions: number;
  reviewDecision: 'approved' | 'changes_requested' | 'review_required' | 'none';
  checks: 'passed' | 'failed' | 'running' | 'none';
}

export interface PullRequestRefreshStatus {
  state: 'gh-missing' | 'signed-out' | 'ok' | 'partial' | 'error';
  reason?: string;
  failedRepos: number;
  lastRefreshedAt: number | null;
  backfillInProgress: boolean;
}

interface EventCounts {
  created: number;
  merged: number;
  closedUnmerged: number;
}

interface Counts extends EventCounts {
  openNow: number;
  draftsOpen: number;
}

interface MergeDuration {
  count: number;
  medianMs: number | null;
  p90Ms: number | null;
}

export interface PullRequestReport {
  counts: Counts;
  /** Only event counts have a preceding window; current open/draft state has no historical sample. */
  previous?: EventCounts;
  mergeRate: number | null;
  days: Array<EventCounts & { date: string }>;
  timeToMerge: { overall: MergeDuration; days: Array<MergeDuration & { date: string }> };
  /** Size and review shares use the created-in-range cohort. Duration rows use merges in range. */
  sizeBuckets: Record<'small' | 'medium' | 'large', number>;
  sizeVsTimeToMerge: Array<{ url: string; lines: number; durationMs: number }>;
  reviewShares: Record<PullRequestRecord['reviewDecision'], number>;
  ciPassRate: number | null;
  byRepo: Array<Counts & { repo: string; mergeRate: number | null }>;
  status: PullRequestRefreshStatus;
}

/** Later lists win ties, so a fresh observation of CI/review state can update an unchanged PR. */
export function mergePullRequestRecords(...lists: ReadonlyArray<readonly PullRequestRecord[]>): PullRequestRecord[] {
  const byUrl = new Map<string, PullRequestRecord>();
  for (const list of lists) {
    for (const record of list) {
      const old = byUrl.get(record.url);
      if (!old || record.updatedAt >= old.updatedAt) byUrl.set(record.url, record);
    }
  }
  return [...byUrl.values()];
}

export const emptyPullRequestStatus = (): PullRequestRefreshStatus => ({
  state: 'ok', failedRepos: 0, lastRefreshedAt: null, backfillInProgress: false
});

const DAY_MS = 86_400_000;
const utcStart = (ts: number): number => Math.floor(ts / DAY_MS) * DAY_MS;
const eventCounts = (): EventCounts => ({ created: 0, merged: 0, closedUnmerged: 0 });
const countsFor = (): Counts => ({ ...eventCounts(), openNow: 0, draftsOpen: 0 });
const ratio = (n: number, total: number): number | null => total ? n / total : null;
const mergeRate = ({ merged, closedUnmerged }: EventCounts): number | null => ratio(merged, merged + closedUnmerged);

function durations(samples: number[]): MergeDuration {
  samples.sort((a, b) => a - b);
  const count = samples.length;
  const low = samples[Math.floor((count - 1) / 2)];
  const high = samples[Math.floor(count / 2)];
  return {
    count,
    medianMs: low === undefined || high === undefined ? null : (low + high) / 2,
    p90Ms: samples[Math.ceil(0.9 * count) - 1] ?? null
  };
}

export function pullRequestReport(records: readonly PullRequestRecord[], dayLimit: number, now: number): PullRequestReport {
  const today = utcStart(now);
  const limit = Number.isFinite(dayLimit) ? Math.max(0, Math.floor(dayLimit)) : 0;
  const start = limit ? today - (limit - 1) * DAY_MS : -Infinity;
  const previousStart = start - limit * DAY_MS;
  const counts = countsFor();
  const previous = limit ? eventCounts() : undefined;
  const calendar = new Map<number, { events: EventCounts; times: number[] }>();
  const byRepo = new Map<string, Counts>();
  const times: number[] = [];
  const sizeBuckets = { small: 0, medium: 0, large: 0 };
  const sizeVsTimeToMerge: PullRequestReport['sizeVsTimeToMerge'] = [];
  const reviewShares = { approved: 0, changes_requested: 0, review_required: 0, none: 0 };
  let first = Infinity;
  let ciPassed = 0;
  let ciTotal = 0;

  for (const record of records) {
    const repo = byRepo.get(record.repo) ?? countsFor();
    const size = record.additions + record.deletions;
    if (record.state === 'open') {
      repo.openNow++;
      counts.openNow++;
      if (record.isDraft) {
        repo.draftsOpen++;
        counts.draftsOpen++;
      }
    }
    const events = [
      ['created', record.createdAt],
      ['merged', record.mergedAt],
      ['closedUnmerged', record.state === 'closed' && record.mergedAt === undefined ? record.closedAt : undefined]
    ] as const;
    for (const [event, ts] of events) {
      if (ts === undefined || !Number.isFinite(ts) || ts > now) continue;
      if (ts < start) {
        if (previous && ts >= previousStart) previous[event]++;
        continue;
      }
      const day = utcStart(ts);
      first = Math.min(first, day);
      const point = calendar.get(day) ?? { events: eventCounts(), times: [] };
      calendar.set(day, point);
      point.events[event]++;
      repo[event]++;
      counts[event]++;
      if (event === 'created') {
        sizeBuckets[size <= 100 ? 'small' : size <= 500 ? 'medium' : 'large']++;
        reviewShares[record.reviewDecision]++;
      } else {
        if (record.checks !== 'none') {
          ciTotal++;
          if (record.checks === 'passed') ciPassed++;
        }
        if (event === 'merged' && ts >= record.createdAt) {
          const durationMs = ts - record.createdAt;
          times.push(durationMs);
          point.times.push(durationMs);
          sizeVsTimeToMerge.push({ url: record.url, lines: size, durationMs });
        }
      }
    }
    if (repo.created || repo.merged || repo.closedUnmerged || repo.openNow) byRepo.set(record.repo, repo);
  }

  for (const key of ['approved', 'changes_requested', 'review_required', 'none'] as const) {
    reviewShares[key] = ratio(reviewShares[key], counts.created) ?? 0;
  }
  const days: PullRequestReport['days'] = [];
  const mergeDays: PullRequestReport['timeToMerge']['days'] = [];
  for (let day = limit ? start : first; day <= today; day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    const point = calendar.get(day);
    days.push({ date, ...(point?.events ?? eventCounts()) });
    mergeDays.push({ date, ...durations(point?.times ?? []) });
  }
  return {
    counts, previous, mergeRate: mergeRate(counts), days,
    timeToMerge: { overall: durations(times), days: mergeDays },
    sizeBuckets, sizeVsTimeToMerge, reviewShares, ciPassRate: ratio(ciPassed, ciTotal),
    byRepo: [...byRepo].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([repo, row]) => ({ repo, ...row, mergeRate: mergeRate(row) })),
    status: emptyPullRequestStatus()
  };
}

export function emptyPullRequestReport(now: number, dayLimit: number): PullRequestReport {
  return pullRequestReport([], dayLimit, now);
}
