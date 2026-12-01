import { describe, expect, it } from 'vitest';
import { emptyPullRequestReport, mergePullRequestRecords, pullRequestReport, type PullRequestRecord } from '../src/shared/analytics/pull-requests';

const day = 86_400_000;
const utc = (n: number) => Date.UTC(2026, 4, n);
const now = utc(10) + day / 2;

function pr(number: number, patch: Partial<PullRequestRecord> = {}): PullRequestRecord {
  const repo = patch.repo ?? 'owner/project';
  return {
    url: `https://github.com/${repo}/pull/${number}`, repo, number, title: 'A PR', state: 'open',
    isDraft: false, createdAt: utc(8), updatedAt: utc(10), additions: 100, deletions: 0,
    reviewDecision: 'none', checks: 'none', ...patch
  };
}

describe('pull request report', () => {
  it('attributes events independently on UTC days, with an equal preceding window', () => {
    const report = pullRequestReport([
      pr(1, { createdAt: utc(7) + day - 1, state: 'merged', mergedAt: utc(8), closedAt: utc(8) }),
      pr(2, { state: 'closed', closedAt: utc(10) }),
      pr(3, { createdAt: utc(1), isDraft: true }),
      pr(4, { repo: 'owner/another', state: 'merged', mergedAt: utc(10) }),
      pr(5, { createdAt: utc(4), state: 'closed', closedAt: utc(7) }),
      pr(6, { createdAt: utc(5), state: 'merged', mergedAt: utc(5) })
    ], 3, now);
    expect(report.counts).toEqual({ created: 2, merged: 2, closedUnmerged: 1, openNow: 1, draftsOpen: 1 });
    expect(report.previous).toEqual({ created: 2, merged: 1, closedUnmerged: 1 });
    expect(report.mergeRate).toBeCloseTo(2 / 3);
    expect(report.days).toEqual([
      { date: '2026-05-08', created: 2, merged: 1, closedUnmerged: 0 },
      { date: '2026-05-09', created: 0, merged: 0, closedUnmerged: 0 },
      { date: '2026-05-10', created: 0, merged: 1, closedUnmerged: 1 }
    ]);
    expect(report.byRepo).toEqual([
      { repo: 'owner/another', created: 1, merged: 1, closedUnmerged: 0, openNow: 0, draftsOpen: 0, mergeRate: 1 },
      { repo: 'owner/project', created: 1, merged: 1, closedUnmerged: 1, openNow: 1, draftsOpen: 1, mergeRate: 0.5 }
    ]);
  });

  it('summarizes merge durations, size and review cohorts, and CI over resolved PRs with checks', () => {
    const report = pullRequestReport([
      pr(1, { state: 'merged', mergedAt: utc(9), reviewDecision: 'approved', checks: 'passed' }),
      pr(2, { state: 'merged', mergedAt: utc(10), additions: 490, deletions: 10, reviewDecision: 'review_required' }),
      pr(3, { state: 'closed', closedAt: utc(10), additions: 500, deletions: 1, reviewDecision: 'changes_requested', checks: 'failed' }),
      pr(4, { additions: 101, checks: 'passed' }),
      pr(5, { createdAt: utc(1), state: 'merged', mergedAt: utc(10), checks: 'running' })
    ], 3, now);
    expect(report.timeToMerge.overall).toEqual({ count: 3, medianMs: 2 * day, p90Ms: 9 * day });
    expect(report.timeToMerge.days).toEqual([
      { date: '2026-05-08', count: 0, medianMs: null, p90Ms: null },
      { date: '2026-05-09', count: 1, medianMs: day, p90Ms: day },
      { date: '2026-05-10', count: 2, medianMs: 5.5 * day, p90Ms: 9 * day }
    ]);
    expect(report.sizeBuckets).toEqual({ small: 1, medium: 2, large: 1 });
    expect(report.sizeVsTimeToMerge).toEqual([
      { url: pr(1).url, lines: 100, durationMs: day },
      { url: pr(2).url, lines: 500, durationMs: 2 * day },
      { url: pr(5).url, lines: 100, durationMs: 9 * day }
    ]);
    expect(report.reviewShares).toEqual({ approved: 0.25, changes_requested: 0.25, review_required: 0.25, none: 0.25 });
    expect(report.ciPassRate).toBeCloseTo(1 / 3);
  });

  it('fills all-time days from the first event, and leaves rates undefined by using null for no sample', () => {
    const all = pullRequestReport([pr(1, { createdAt: utc(1) })], 0, now);
    expect(all.previous).toBeUndefined();
    expect(all.days).toHaveLength(10);
    expect(all.mergeRate).toBeNull();
    expect(all.ciPassRate).toBeNull();
    expect(emptyPullRequestReport(now, 7).days).toHaveLength(7);
    expect(emptyPullRequestReport(now, 0).days).toEqual([]);
  });

  it('dedupes by URL and never replaces a newer record with an older version', () => {
    const newest = pr(1, { state: 'merged', mergedAt: utc(10) });
    const other = pr(1, { repo: 'other/repo' });
    expect(mergePullRequestRecords([pr(1, { updatedAt: utc(8) })], [newest, other], [pr(1, { updatedAt: utc(9) })])).toEqual([newest, other]);
  });
});
