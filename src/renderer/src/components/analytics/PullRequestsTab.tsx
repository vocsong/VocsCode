/** Delivery metrics for authored GitHub pull requests in project repos and their fork parents. */
import React from 'react';
import type { PullRequestReport } from '@shared/analytics/pull-requests';
import { ChartCard, DataTable, LineChart, seriesTable } from './charts';
import { delta, fmtCompact, fmtDayLong, fmtMs, fmtPct, METRICS, plural, type ChartSeries, type Scope } from './model';
import { KpiGrid, StatTile } from './tiles';

const ACTIVITY = 'Pull request activity per day';
const TREND = 'Time to merge per day';
const DAY_MS = 86_400_000;
const SIZES = [
  { key: 'small', label: 'Small', lines: '≤100' },
  { key: 'medium', label: 'Medium', lines: '101–500' },
  { key: 'large', label: 'Large', lines: '>500' }
] as const;
const REVIEWS = [
  { key: 'approved', label: 'Approved' },
  { key: 'changes_requested', label: 'Changes requested' },
  { key: 'review_required', label: 'Review required' },
  { key: 'none', label: 'None' }
] as const;

function fmtDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms === 0) return '0s';
  return ms >= DAY_MS ? `${Math.floor(ms / DAY_MS)}d ${Math.floor(ms % DAY_MS / 3_600_000)}h` : fmtMs(ms);
}

function RefreshStatus({ status }: { status: PullRequestReport['status'] }) {
  const refreshed = status.lastRefreshedAt === null ? null : new Date(status.lastRefreshedAt).toISOString();
  const notes: string[] = [];
  if (status.backfillInProgress) notes.push('Backfill in progress');
  if (status.state === 'partial') notes.push(`Couldn't load ${plural(status.failedRepos, 'repo')}`);
  if (status.state === 'error') notes.push("Couldn't refresh GitHub pull requests.");
  return (
    <div className="afoot" role="status">
      <div>
        {refreshed && <>Last refreshed <time dateTime={refreshed}>{fmtDayLong(refreshed.slice(0, 10))} · {refreshed.slice(11, 16)} UTC</time></>}
        {refreshed && notes.length > 0 && ' · '}{notes.join(' · ')}
      </div>
    </div>
  );
}

export function PullRequestsTab({ report, scope }: { report: PullRequestReport; scope: Scope }): React.JSX.Element {
  const { counts, previous, status, days, timeToMerge } = report;
  if (status.state === 'gh-missing' || status.state === 'signed-out') {
    return <div className="chart-empty">{status.state === 'gh-missing' ? 'Install the GitHub CLI, then run ' : 'Sign in to GitHub with '}<code>gh auth login</code> to load your pull requests.</div>;
  }

  const statusLine = <RefreshStatus status={status} />;
  if (!counts.created && !counts.merged && !counts.closedUnmerged && !counts.openNow) {
    return <>{statusLine}{!status.backfillInProgress && <div className="chart-empty">No pull requests to show.</div>}</>;
  }

  const dates = days.map((day) => day.date);
  const activity: ChartSeries[] = [
    { key: 'created', label: 'Created', color: 'var(--chart-1)', values: days.map((day) => day.created) },
    { key: 'merged', label: 'Merged', color: 'var(--chart-3)', values: days.map((day) => day.merged) },
    { key: 'closed', label: 'Closed without merging', color: 'var(--chart-4)', values: days.map((day) => day.closedUnmerged) }
  ];
  const mergeDates = timeToMerge.days.map((day) => day.date);
  const durations: ChartSeries[] = [
    { key: 'median', label: 'Median', color: 'var(--chart-3)', values: timeToMerge.days.map((day) => day.medianMs) },
    { key: 'p90', label: 'p90', color: 'var(--chart-2)', values: timeToMerge.days.map((day) => day.p90Ms) }
  ];
  const previousLabel = previous && scope.previousLabel;

  return (
    <>
      {statusLine}
      <KpiGrid caption={previousLabel ? `Change is against the ${previousLabel}.` : undefined}>
        <StatTile label="Created" value={fmtCompact(counts.created)} delta={delta(counts.created, previous?.created)} />
        <StatTile label="Merged" value={fmtCompact(counts.merged)} delta={delta(counts.merged, previous?.merged)} />
        <StatTile label="Closed without merging" value={fmtCompact(counts.closedUnmerged)} delta={delta(counts.closedUnmerged, previous?.closedUnmerged)} />
        <StatTile label="Open now" value={fmtCompact(counts.openNow)} sub={plural(counts.draftsOpen, 'draft')} title="Current state, regardless of date range" />
        <StatTile label="Merge rate" value={fmtPct(report.mergeRate)} title="Share of PRs resolved in the range that merged" />
        <StatTile label="Median time to merge" value={fmtDuration(timeToMerge.overall.medianMs)} sub={`p90: ${fmtDuration(timeToMerge.overall.p90Ms)}`} />
        <StatTile label="CI pass rate" value={fmtPct(report.ciPassRate)} title="Share of resolved PRs with checks that passed on their final head commit" />
      </KpiGrid>
      <ChartCard title={ACTIVITY} subtitle={scope.label} table={seriesTable(dates, activity, fmtCompact)} wide>
        <LineChart dates={dates} series={activity} format={fmtCompact} integer ariaLabel={ACTIVITY} />
      </ChartCard>
      <ChartCard title={TREND} subtitle={`By merge date · ${scope.label}`} table={seriesTable(mergeDates, durations, fmtDuration)} wide>
        <LineChart dates={mergeDates} series={durations} format={fmtDuration} axis={METRICS.duration.axis} ariaLabel={TREND} sparse />
      </ChartCard>
      <div className="agrid">
        <ChartCard title="PR size" subtitle="PRs created in range · additions + deletions">
          <DataTable ariaLabel="PR size" table={{ columns: [{ label: 'Size' }, { label: 'Lines changed' }, { label: 'PRs', numeric: true }], rows: SIZES.map(({ key, label, lines }) => [label, lines, fmtCompact(report.sizeBuckets[key])]) }} />
        </ChartCard>
        <ChartCard title="Review outcomes" subtitle="PRs created in range">
          <DataTable ariaLabel="Review outcomes" table={{ columns: [{ label: 'Outcome' }, { label: 'Share', numeric: true }], rows: REVIEWS.map(({ key, label }) => [label, fmtPct(counts.created ? report.reviewShares[key] : null)]) }} />
        </ChartCard>
      </div>
      <ChartCard title="Size vs time to merge" subtitle="PRs merged in range" wide>
        {report.sizeVsTimeToMerge.length ? <DataTable ariaLabel="Size vs time to merge" table={{
          columns: [{ label: 'Pull request' }, { label: 'Lines changed', numeric: true }, { label: 'Time to merge', numeric: true }],
          rows: report.sizeVsTimeToMerge.map(({ url, lines, durationMs }) => [url.replace(/^https:\/\/github\.com\//i, ''), fmtCompact(lines), fmtDuration(durationMs)])
        }} /> : <div className="chart-empty">No merge durations in this range.</div>}
      </ChartCard>
      <ChartCard title="By repository" subtitle={`${scope.label} · open and drafts reflect current state`} wide>
        <DataTable ariaLabel="Pull requests by repository" table={{
          columns: [{ label: 'Repository' }, ...['Created', 'Merged', 'Closed without merging', 'Open now', 'Drafts', 'Merge rate'].map((label) => ({ label, numeric: true }))],
          rows: report.byRepo.map((row) => [row.repo, fmtCompact(row.created), fmtCompact(row.merged), fmtCompact(row.closedUnmerged), fmtCompact(row.openNow), fmtCompact(row.draftsOpen), fmtPct(row.mergeRate)])
        }} />
      </ChartCard>
      <div className="afoot">Days are UTC. Created, merged and closed counts use the date of each event.</div>
    </>
  );
}
