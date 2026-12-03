/**
 * The analytics dashboard against a stubbed summary: range requests, tab switching, legend and
 * table toggles, the unattributed footnote and opening a live session.
 */
/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsDayPoint, AnalyticsSummary, SessionMeta, UsageSessionRecord } from '../src/shared/types';
import { emptyReliabilityReport } from '../src/shared/analytics/reliability';
import { codeOutputReport, emptyCodeOutputReport } from '../src/shared/analytics/code-output';
import { emptyPullRequestReport } from '../src/shared/analytics/pull-requests';
import type { ExecutionRecord, TurnRecord } from '../src/shared/analytics/records';
import { addCounters, addSlice, emptyCounters, emptyDimensions, harnessModelKey } from '../src/shared/usage-rollup';

const DAY = 86_400_000;
const now = Date.now();
const dateOf = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString().slice(0, 10);

function sliced(daysAgo: number, rows: { id: string; harness: 'claude' | 'pi'; model: string; project: string; costUsd: number; turns: number; toolCalls?: number; inputTokens?: number; cacheReadTokens?: number }[]): AnalyticsDayPoint {
  const usage = emptyCounters();
  const by = emptyDimensions();
  for (const r of rows) {
    const delta = { costUsd: r.costUsd, turns: r.turns, toolCalls: r.toolCalls ?? 0, inputTokens: r.inputTokens ?? 1000, cacheReadTokens: r.cacheReadTokens ?? 500, outputTokens: 100, speedTokens: 100, speedMs: 1000 };
    addCounters(usage, delta);
    addSlice(by.harness, r.harness, r.harness, delta, r.id);
    addSlice(by.model, `p/${r.model}`, r.model, delta, r.id);
    addSlice(by.harnessModel, harnessModelKey(r.harness, `p/${r.model}`), `p/${r.model}`, delta, r.id);
    addSlice(by.project, r.project, r.project, delta, r.id);
  }
  by.tool = { Bash: { calls: usage.toolCalls, errors: 0, declined: 0, durationMs: 0 } };
  return { date: dateOf(daysAgo), usage: { ...usage, by } };
}

const days: AnalyticsDayPoint[] = [
  sliced(3, [
    { id: 's1', harness: 'claude', model: 'opus', project: 'G:/proj/a', costUsd: 2, turns: 4, toolCalls: 6 },
    { id: 's2', harness: 'pi', model: 'glm', project: 'G:/proj/b', costUsd: 1, turns: 2 }
  ]),
  // A day written before per-dimension tracking existed: totals only.
  { date: dateOf(2), usage: { ...emptyCounters(), costUsd: 0.5, turns: 1, toolCalls: 2 } },
  sliced(1, [{ id: 's1', harness: 'claude', model: 'opus', project: 'G:/proj/a', costUsd: 3, turns: 2 }])
];

const rec = (id: string, harness: 'claude' | 'pi', model: string, costUsd: number, turns: number): UsageSessionRecord => ({
  id,
  title: `Session ${id}`,
  harness,
  provider: 'p',
  model,
  projectRoot: 'G:/proj/a',
  createdAt: now - 4 * DAY,
  updatedAt: now - DAY,
  usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0, reasoningTokens: 0, costUsd, turns },
  toolCalls: 3,
  speed: { tokens: 100, ms: 1000 }
});

const summary: AnalyticsSummary = {
  totals: { inputTokens: 3000, outputTokens: 300, cacheReadTokens: 1500, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 6.5, turns: 9 },
  speed: { tokens: 300, ms: 3000 },
  days,
  previous: { ...emptyCounters(), costUsd: 3.25, turns: 3, toolCalls: 4 },
  byHarness: [],
  byModel: [],
  byHarnessModel: [],
  byProject: [],
  modelRates: [{ key: 'p/opus', label: 'p/opus', usdPerMTok: 2, usdPerCall: 0.5, costUsd: 5, tokens: 2_500_000, calls: 10 }],
  toolTotals: { calls: 8, errors: 0, declined: 0, durationMs: 0 },
  tools: [{ name: 'Bash', calls: 8, errors: 0, declined: 0, durationMs: 0 }],
  modelTools: [],
  harnessTools: [],
  harnessModelTools: [],
  files: [],
  sessions: [rec('s1', 'claude', 'opus', 5, 6), rec('s2', 'pi', 'glm', 1, 2), rec('s3', 'pi', 'glm', 0.5, 1)],
  sessionCount: 3,
  activeDays: 3,
  firstDay: days[0].date,
  reliability: emptyReliabilityReport(now),
  codeOutput: emptyCodeOutputReport(now),
  pullRequests: emptyPullRequestReport(now, 30)
};

/** One finished turn of a session that wrote code: the calls that added `lines`, and the verdict. */
function codeTurn(
  sessionId: string,
  harness: string,
  model: string,
  lines: number[],
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number },
  costUsd: number
): { records: ExecutionRecord[]; turns: TurnRecord[] } {
  const startTs = now - DAY;
  const records = lines.map((addedLines, i) => ({
    v: 3,
    id: `${sessionId}:t${i}`,
    sessionId,
    ts: startTs + i * 1000,
    endTs: startTs + i * 1000,
    harness,
    model,
    // The later calls are the same turn's subagent work: delegated lines, counted, not subtracted.
    role: i === 0 ? 'parent' : 'subagent',
    projectRoot: 'G:/proj/a',
    os: 'win32',
    turn: 1,
    ingest: 'live',
    facts: {} as ExecutionRecord['facts'],
    derived: {} as ExecutionRecord['derived'],
    addedLines
  })) as ExecutionRecord[];
  return { records, turns: [{ v: 3, id: `${sessionId}:turn:1`, sessionId, turn: 1, harness, model, projectRoot: 'G:/proj/a', startTs, status: 'completed', ingest: 'live', usage: { ...usage, cacheWriteTokens: 0, costUsd } }] };
}

/** A turn that only answered: tokens spent, no line written, so its tokens belong to no rate. */
function noCodeTurn(sessionId: string): TurnRecord {
  return {
    v: 3,
    id: `${sessionId}:turn:2`,
    sessionId,
    turn: 2,
    harness: 'claude',
    model: 'anthropic/opus',
    projectRoot: 'G:/proj/a',
    startTs: now - DAY,
    status: 'completed',
    ingest: 'live',
    usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 400_000, cacheWriteTokens: 0, costUsd: 0.5 }
  };
}

const canMock = vi.fn<(channel: string) => boolean>(() => true);
const invokeMock = vi.fn().mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32',
  invoke: invokeMock,
  can: canMock,
  on: vi.fn().mockReturnValue(() => undefined)
};

import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { AnalyticsDashboard } from '../src/renderer/src/components/AnalyticsDashboard';
import { TOKEN_KINDS } from '../src/renderer/src/components/analytics/model';
import { useStore } from '../src/renderer/src/store';

const liveSession = (id: string): SessionMeta =>
  ({
    id,
    title: `Session ${id}`,
    createdAt: 0,
    updatedAt: 0,
    config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' },
    cwd: 'G:/proj/a',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
  }) as SessionMeta;

function reset() {
  invokeMock.mockClear();
  canMock.mockReset();
  canMock.mockReturnValue(true);
  summary.pullRequests = emptyPullRequestReport(now, 30);
  summary.modelTools = [];
  summary.harnessTools = [];
  summary.harnessModelTools = [];
  summary.codeOutput = emptyCodeOutputReport(now);
  useStore.setState({ sessions: [liveSession('s1'), liveSession('s2')], activeId: null, view: 'analytics', analyticsTab: 'overview', analyticsRange: 30 });
}

afterEach(cleanup);

describe('analytics dashboard', () => {
  it('shows seeded Pull requests analytics and the Overview merged tile', async () => {
    reset();
    const counts = { created: 5, merged: 3, closedUnmerged: 1, openNow: 2, draftsOpen: 1 };
    const overall = { count: 3, medianMs: 3_600_000, p90Ms: 7_200_000 };
    summary.pullRequests = {
      ...summary.pullRequests, counts, previous: { created: 4, merged: 2, closedUnmerged: 2 },
      mergeRate: 0.75, ciPassRate: 0.5,
      days: [{ date: dateOf(1), created: 2, merged: 0, closedUnmerged: 1 }, { date: dateOf(0), created: 3, merged: 3, closedUnmerged: 0 }],
      timeToMerge: { overall, days: [{ date: dateOf(0), ...overall }] },
      sizeBuckets: { small: 2, medium: 2, large: 1 },
      sizeVsTimeToMerge: [{ url: 'https://github.com/sample/widget/pull/1', lines: 250, durationMs: 3_600_000 }],
      reviewShares: { approved: 0.6, changes_requested: 0.2, review_required: 0, none: 0.2 },
      byRepo: [{ repo: 'sample/widget', ...counts, mergeRate: 0.75 }],
      status: { state: 'partial', failedRepos: 2, lastRefreshedAt: now, backfillInProgress: true }
    };
    const { container } = render(<AnalyticsDashboard />);
    const ui = within(container);
    const tile = (label: string) => ui.getByText(label, { selector: '.kpi-label' }).closest('.kpi');
    await waitFor(() => expect(tile('PRs merged')?.querySelector('.kpi-value')?.textContent).toBe('3'));
    expect(tile('PRs merged')?.querySelector('.kpi-delta')?.textContent).toBe('▲ +50%');
    expect(tile('PRs merged')?.querySelector('.spark')).toBeTruthy();
    const tab = ui.getByRole('tab', { name: 'Pull requests' });
    expect(tab.previousElementSibling?.textContent?.trim()).toBe('Code output');
    fireEvent.click(tab);
    expect(Array.from(container.querySelectorAll('.kpi-value'), (el) => el.textContent)).toEqual(['5', '3', '1', '2', '75%', '1h 0m', '50%']);
    expect(Array.from(container.querySelectorAll('.kpi-delta'), (el) => el.textContent)).toEqual(['▲ +25%', '▲ +50%', '▼ -50%']);
    expect(tile('Open now')?.textContent).toContain('1 draft');
    expect(tile('Median time to merge')?.textContent).toContain('p90: 2h 0m');
    expect(ui.getByRole('status').textContent).toContain("Couldn't load 2 repos");
    expect(ui.getByRole('status').textContent).toContain('Backfill in progress');
    expect(ui.getByRole('status').textContent).toContain('Last refreshed');
    expect(ui.getByText('sample/widget')).toBeTruthy();
    expect(ui.getByText('60%')).toBeTruthy();
    expect(ui.getByText('250')).toBeTruthy();
    const events = ui.getByRole('heading', { name: 'Pull request activity per day' }).closest('section')!;
    expect(within(events).getByRole('img', { name: 'Pull request activity per day' })).toBeTruthy();
    fireEvent.click(within(events).getByTitle('Show as table'));
    expect(within(events).getAllByRole('cell').slice(1, 4).map((cell) => cell.textContent)).toEqual(['3', '3', '0']);
    const trend = ui.getByRole('heading', { name: 'Time to merge per day' }).closest('section')!;
    fireEvent.click(within(trend).getByTitle('Show as table'));
    expect(within(trend).getAllByRole('cell').slice(1).map((cell) => cell.textContent)).toEqual(['1h 0m', '2h 0m']);
  });

  function renderPullRequestReport(report: Partial<AnalyticsSummary['pullRequests']>) {
    reset();
    summary.pullRequests = { ...summary.pullRequests, counts: { created: 1, merged: 1, closedUnmerged: 0, openNow: 0, draftsOpen: 0 }, ...report };
    useStore.setState({ analyticsTab: 'pullRequests' });
    return within(render(<AnalyticsDashboard />).container);
  }

  it('shows coincident median and p90 as a filled dot inside a hollow ring without shifting the values', async () => {
    const sample = { count: 1, medianMs: 3_600_000, p90Ms: 3_600_000 };
    const ui = renderPullRequestReport({ timeToMerge: { overall: sample, days: [{ date: dateOf(0), ...sample }] } });
    const chart = await ui.findByRole('img', { name: 'Time to merge per day' });
    const [dot, ring] = chart.querySelectorAll('circle');
    expect(dot.getAttribute('cx')).toBe(ring.getAttribute('cx'));
    expect(dot.getAttribute('cy')).toBe(ring.getAttribute('cy'));
    expect(dot.style.fill).toBe('var(--chart-3)');
    expect(ring.style.fill).toBe('none');
    expect(ring.style.stroke).toBe('var(--chart-2)');
    expect(Number(ring.getAttribute('r'))).toBeGreaterThan(Number(dot.getAttribute('r')));
    fireEvent.click(ui.getByTitle('Hide p90'));
    expect(chart.querySelectorAll('circle')).toHaveLength(1);
    expect(chart.querySelector('circle')?.style.fill).toBe('var(--chart-3)');
  });

  it('shows discrete stacked daily event counts with an integer axis', async () => {
    const ui = renderPullRequestReport({ days: [
      { date: dateOf(2), created: 1, merged: 0, closedUnmerged: 0 },
      { date: dateOf(1), created: 0, merged: 0, closedUnmerged: 0 },
      { date: dateOf(0), created: 1, merged: 1, closedUnmerged: 0 }
    ] });
    const chart = await ui.findByRole('img', { name: 'Pull request activity per day' });
    const columns = chart.querySelectorAll('.chart-col');
    expect([...columns].map((day) => day.querySelectorAll('path, rect:not(.chart-hit)').length)).toEqual([1, 0, 2]);
    expect([...chart.querySelectorAll('text[text-anchor="end"]')].map((tick) => tick.textContent)).toEqual(['0', '1', '2']);
  });

  it('uses day-aware merge durations in the tile, trend axis, tooltip and table', async () => {
    const sample = { count: 1, medianMs: 10 * DAY, p90Ms: 10 * DAY };
    const ui = renderPullRequestReport({ timeToMerge: { overall: sample, days: [{ date: dateOf(0), ...sample }] } });
    expect(await ui.findByText('10d 0h', { selector: '.kpi-value' })).toBeTruthy();
    const chart = ui.getByRole('img', { name: 'Time to merge per day' });
    // A ten-day sample fits beneath four three-day intervals.
    expect([...chart.querySelectorAll('text[text-anchor="end"]')].map((tick) => tick.textContent)).toEqual(['0s', '3d', '6d', '9d', '12d']);
    fireEvent.keyDown(chart, { key: 'Home' });
    expect(ui.getAllByText('10d 0h', { selector: '.chart-tip-value' })).toHaveLength(2);
    const card = chart.closest('section')!;
    fireEvent.click(within(card).getByTitle('Show as table'));
    expect(within(card).getAllByRole('cell').slice(1).map((cell) => cell.textContent)).toEqual(['10d 0h', '10d 0h']);
  });

  it('uses whole-hour trend ticks for a merge just under four hours', async () => {
    const sample = { count: 1, medianMs: 13_200_000, p90Ms: 13_200_000 };
    const ui = renderPullRequestReport({ timeToMerge: { overall: sample, days: [{ date: dateOf(0), ...sample }] } });
    const chart = await ui.findByRole('img', { name: 'Time to merge per day' });
    expect([...chart.querySelectorAll('text[text-anchor="end"]')].map((tick) => tick.textContent)).toEqual(['0s', '1h', '2h', '3h', '4h']);
  });

  it('lists the longest merges first and expands the capped size table', async () => {
    const ui = renderPullRequestReport({ sizeVsTimeToMerge: Array.from({ length: 10 }, (_, i) => ({
      url: `https://github.com/sample/widget/pull/${i + 1}`, durationMs: (i + 1) * DAY, lines: 250
    })) });
    const table = await ui.findByRole('table', { name: 'Size vs time to merge' });
    const rows = () => within(table).getAllByRole('row').slice(1);
    expect(within(rows()[0]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['sample/widget/pull/10', '250', '10d 0h']);
    expect(rows()).toHaveLength(8);
    fireEvent.click(ui.getByRole('button', { name: 'Show all 10' }));
    expect(rows()).toHaveLength(10);
    expect(rows()[9].textContent).toContain('sample/widget/pull/1');
    fireEvent.click(ui.getByRole('button', { name: 'Show fewer' }));
    expect(rows()).toHaveLength(8);
  });

  it.each([
    ['gh-missing', /Install the GitHub CLI.*gh auth login/],
    ['signed-out', /Sign in.*gh auth login/],
    ['ok', /No pull requests to show/],
    ['error', /Couldn't refresh GitHub pull requests/]
  ] as const)('shows the Pull requests %s state', async (state, message) => {
    reset();
    summary.pullRequests.status.state = state;
    const { container } = render(<AnalyticsDashboard />);
    const ui = within(container);
    fireEvent.click(ui.getByRole('tab', { name: 'Pull requests' }));
    const panel = ui.getByRole('tabpanel');
    await waitFor(() => expect(panel.textContent).toMatch(message));
    fireEvent.click(ui.getByRole('tab', { name: 'Overview' }));
    expect(panel.textContent).not.toMatch(message);
  });

  it('refreshes Pull requests on tab entry only when the transport allows it', async () => {
    reset();
    const channel = 'analytics:refreshPullRequests';
    canMock.mockReturnValue(false);
    const { container } = render(<AnalyticsDashboard />);
    const ui = within(container);
    expect(await ui.findByText('$6.50')).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalledWith(channel, undefined);
    const pullRequests = ui.getByRole('tab', { name: 'Pull requests' });
    const overview = ui.getByRole('tab', { name: 'Overview' });
    fireEvent.click(pullRequests);
    expect(canMock).toHaveBeenCalledWith(channel);
    expect(invokeMock).not.toHaveBeenCalledWith(channel, undefined);
    fireEvent.click(overview);
    canMock.mockReturnValue(true);
    fireEvent.click(pullRequests);
    expect(invokeMock.mock.calls.filter(([name]) => name === channel)).toEqual([[channel, undefined]]);
    fireEvent.click(ui.getByRole('radio', { name: '7 days' }));
    expect(await ui.findByText('No pull requests to show.')).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 7 });
    expect(invokeMock.mock.calls.filter(([name]) => name === channel)).toHaveLength(1);
  });

  it('shows a rejected Pull requests refresh without hiding the cached report', async () => {
    reset();
    const ui = within(render(<AnalyticsDashboard />).container);
    expect(await ui.findByText('$6.50')).toBeTruthy();
    const reason = 'PR analytics refresh requires the local desktop owner.';
    invokeMock.mockRejectedValueOnce(new Error(reason));
    fireEvent.click(ui.getByRole('tab', { name: 'Pull requests' }));
    expect(await ui.findByRole('alert')).toHaveProperty('textContent', `Couldn't refresh pull requests: ${reason}`);
    expect(ui.getByText('No pull requests to show.')).toBeTruthy();
    fireEvent.click(ui.getByRole('tab', { name: 'Overview' }));
    expect(ui.queryByRole('alert')).toBeNull();
  });

  it('loads the selected range, shows its totals and re-requests when the range changes', async () => {
    reset();
    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 30 });
    // Spend over the three days in range, including the legacy day: 2 + 1 + 0.5 + 3.
    expect(container.querySelector('.kpi-value')?.textContent).toBe('$6.50');
    // Period-over-period change against the previous window (3.25 -> 6.5).
    expect(container.querySelector('.kpi-delta')?.textContent).toContain('+100%');
    // Usage from before per-model tracking is called out instead of silently missing from the breakdowns.
    expect(container.textContent).toContain('recorded before per-model tracking');

    fireEvent.click(container.querySelector('.analytics-top .segment:first-child') as HTMLButtonElement);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 7 }));
    expect(useStore.getState().analyticsRange).toBe(7);
    fireEvent.click(container.querySelector('.analytics-top .segment:last-child') as HTMLButtonElement);
    // All time is an explicit 0, never an absent request (which the main process reads as 30 days).
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 0 }));
    // All time is built from the session records, so the legacy note no longer applies.
    await waitFor(() => expect(container.textContent).not.toContain('recorded before per-model tracking'));
  });

  it('switches tabs, remembers the tab in the store and opens a live session from the table', async () => {
    reset();
    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    fireEvent.click(container.querySelector("[data-tab='sessions']") as HTMLButtonElement);
    expect(useStore.getState().analyticsTab).toBe('sessions');
    const rows = container.querySelectorAll('.slist-row:not(.slist-head)');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('.slist-title')?.textContent).toBe('Claude a | Session s1');
    // s3 was deleted: it stays in the history, marked, and cannot be opened.
    expect(container.querySelectorAll('.slist-row.gone')).toHaveLength(1);
    expect(rows[2].querySelector('.slist-title')?.textContent).toBe('Pi a | Session s3');
    fireEvent.click(rows[0]);
    await waitFor(() => expect(useStore.getState().activeId).toBe('s1'));
  });

  it('shows each session context window percentage in the sessions table, preferring live session usage and clamping at 100%', async () => {
    reset();
    const withCtx: AnalyticsSummary = {
      ...summary,
      sessions: [
        { ...rec('s1', 'claude', 'opus', 5, 6), usage: { ...rec('s1', 'claude', 'opus', 5, 6).usage, contextTokens: 100_000, contextWindow: 1_000_000 } },
        { ...rec('s2', 'pi', 'glm', 1, 2), usage: { ...rec('s2', 'pi', 'glm', 1, 2).usage, contextTokens: 250_000, contextWindow: 200_000 } },
        rec('s3', 'pi', 'glm', 0.5, 1)
      ]
    };
    useStore.setState({
      sessions: [
        { ...liveSession('s1'), usage: { ...liveSession('s1').usage, contextTokens: 320_000, contextWindow: 1_000_000 } },
        { ...liveSession('s2'), usage: { ...liveSession('s2').usage, contextTokens: 250_000, contextWindow: 200_000 } }
      ]
    });
    invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? withCtx : []));
    const view = render(<AnalyticsDashboard />);
    try {
      await waitFor(() => expect(view.container.querySelector('.kpi-value')).toBeTruthy());
      fireEvent.click(view.container.querySelector("[data-tab='sessions']") as HTMLButtonElement);
      const headers = Array.from(view.container.querySelectorAll('.slist-head > span')).map((s) => s.textContent);
      expect(headers).toContain('Context');
      const rows = Array.from(view.container.querySelectorAll('.slist-row:not(.slist-head)'));
      const contextCells = rows.map((row) => {
        const cell = row.querySelectorAll(':scope > span')[7];
        return { text: cell?.textContent, title: cell?.getAttribute('title') };
      });
      expect(contextCells).toEqual([
        { text: '32%', title: '320k of 1.00M context window' },
        { text: '100%', title: '250k of 200k context window' },
        { text: '—', title: 'Context window not reported for this session' }
      ]);
    } finally {
      view.unmount();
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it("shows each model's per-tool error rates on the tools tab", async () => {
    reset();
    summary.modelTools = [
      { key: 'p/sol', label: 'p/sol', name: 'bash', calls: 10, errors: 2, declined: 0, durationMs: 0 },
      { key: 'p/glm', label: 'p/glm', name: 'bash', calls: 9, errors: 1, declined: 0, durationMs: 0 },
      { key: 'p/luna', label: 'p/luna', name: 'bash', calls: 8, errors: 0, declined: 0, durationMs: 0 },
      { key: 'p/deepseek', label: 'p/deepseek', name: 'bash', calls: 7, errors: 0, declined: 0, durationMs: 0 },
      { key: 'p/fable', label: 'p/fable', name: 'Bash', calls: 6, errors: 1, declined: 0, durationMs: 0 },
      { key: 'p/astra', label: 'p/astra', name: 'bash', calls: 5, errors: 0, declined: 0, durationMs: 0 },
      { key: 'p/terra', label: 'p/terra', name: 'bash', calls: 2, errors: 0, declined: 0, durationMs: 0 },
      { key: 'anthropic/opus', label: 'anthropic/opus', name: 'Bash', calls: 1, errors: 0, declined: 0, durationMs: 0 },
      { key: 'p/fable', label: 'p/fable', name: 'Read', calls: 3, errors: 0, declined: 0, durationMs: 0 }
    ];
    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    fireEvent.click(container.querySelector("[data-tab='tools']") as HTMLButtonElement);
    // The bounded range rolls its per-model tool slices up from the day buckets, so the card is empty
    // until the stub days carry them; all time reads the summary directly.
    fireEvent.click(Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'All time') as HTMLButtonElement);
    await waitFor(() => expect(container.textContent).toContain('Raw error rate by model'));
    const table = Array.from(container.querySelectorAll('.atable')).find((t) => t.querySelector('th')?.textContent === 'Model') as HTMLTableElement;
    expect(table).toBeTruthy();
    // Models are the rows in alphabetical order and Total leads the tool columns.
    expect(Array.from(table.querySelectorAll('th')).map((th) => th.textContent)).toEqual(['Model', 'Total', 'bash', 'Read']);
    expect(table.querySelectorAll('tbody tr')).toHaveLength(8);
    // Rows are named by the qualified key each model was filed under, so they sort provider first.
    expect(Array.from(table.querySelectorAll('tbody tr')).map((tr) => tr.querySelector('td')?.textContent)).toEqual(['anthropic/opus', 'p/astra', 'p/deepseek', 'p/fable', 'p/glm', 'p/luna', 'p/sol', 'p/terra']);
    // Built-in names from Claude use title case, while Pi/native use lower case. They share columns.
    const solRow = Array.from(table.querySelectorAll('tr')).find((tr) => tr.textContent?.startsWith('p/sol')) as HTMLTableRowElement;
    expect(Array.from(solRow.querySelectorAll('td')).map((cell) => cell.textContent)).toEqual(['p/sol', '(2/10) 20%', '(2/10) 20%', '—']);
    const fableRow = Array.from(table.querySelectorAll('tr')).find((tr) => tr.textContent?.startsWith('p/fable')) as HTMLTableRowElement;
    expect(Array.from(fableRow.querySelectorAll('td')).map((cell) => cell.textContent)).toEqual(['p/fable', '(1/9) 11%', '(1/6) 17%', '(0/3) 0%']);
    expect(Array.from(table.querySelectorAll('tr')).filter((tr) => tr.textContent?.toLowerCase().startsWith('bash'))).toHaveLength(0);
    // No harness+model data in this stub: the sibling card says so instead of rendering an empty table.
    expect(container.textContent).toContain('No per-harness tool calls recorded yet');
  });

  it('shows the error rate by harness and model in the same matrix as the model table', async () => {
    reset();
    summary.harnessModelTools = [
      { harness: 'claude', key: 'anthropic/opus', label: 'anthropic/opus', name: 'Bash', calls: 8, errors: 2, declined: 0, durationMs: 0 },
      { harness: 'claude', key: 'anthropic/opus', label: 'anthropic/opus', name: 'Read', calls: 4, errors: 0, declined: 0, durationMs: 0 },
      { harness: 'pi', key: 'openrouter/glm', label: 'openrouter/glm', name: 'bash', calls: 5, errors: 2, declined: 0, durationMs: 0 },
      { harness: 'codex', key: 'openai/gpt', label: 'openai/gpt', name: 'Read', calls: 3, errors: 0, declined: 0, durationMs: 0 },
      // The same model in another harness is its own row, not merged into the first.
      { harness: 'pi', key: 'anthropic/opus', label: 'anthropic/opus', name: 'Bash', calls: 2, errors: 0, declined: 0, durationMs: 0 }
    ];
    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    fireEvent.click(container.querySelector("[data-tab='tools']") as HTMLButtonElement);
    fireEvent.click(Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'All time') as HTMLButtonElement);
    await waitFor(() => expect(container.textContent).toContain('Raw error rate by harness + model'));
    const table = Array.from(container.querySelectorAll('.atable')).find((t) => t.querySelector('th')?.textContent === 'Harness · model') as HTMLTableElement;
    expect(table).toBeTruthy();
    // Same shape as the model table: harness+model rows alphabetical, tool columns, Total first.
    expect(Array.from(table.querySelectorAll('th')).map((th) => th.textContent)).toEqual(['Harness · model', 'Total', 'bash', 'Read']);
    const rows = Array.from(table.querySelectorAll('tbody tr')).map((tr) => Array.from(tr.querySelectorAll('td')).map((cell) => cell.textContent));
    expect(rows).toEqual([
      ['Claude · anthropic/opus', '(2/12) 17%', '(2/8) 25%', '(0/4) 0%'],
      ['Codex · openai/gpt', '(0/3) 0%', '—', '(0/3) 0%'],
      ['Pi · anthropic/opus', '(0/2) 0%', '(0/2) 0%', '—'],
      ['Pi · openrouter/glm', '(2/5) 40%', '(2/5) 40%', '—']
    ]);
  });

  it('shows per-harness error rates by tool, counting only executed calls, for the selected dates and all time', async () => {
    reset();
    const old = sliced(10, [{ id: 's1', harness: 'claude', model: 'same', project: '/p', costUsd: 0, turns: 0 }]);
    const recent = sliced(1, [
      { id: 's1', harness: 'claude', model: 'same', project: '/p', costUsd: 0, turns: 0 },
      { id: 's2', harness: 'pi', model: 'same', project: '/p', costUsd: 0, turns: 0 }
    ]);
    old.usage.by!.harnessTool = { claude: { Read: { calls: 3, errors: 1, declined: 1, durationMs: 0 } } };
    recent.usage.by!.harnessTool = {
      claude: { read: { calls: 3, errors: 1, declined: 1, durationMs: 0 } },
      pi: { Read: { calls: 2, errors: 0, declined: 1, durationMs: 0 }, bash: { calls: 1, errors: 0, declined: 1, durationMs: 0 } }
    };
    const response: AnalyticsSummary = {
      ...summary,
      days: [old, recent],
      modelTools: [{ key: 'p/same', label: 'p/same', name: 'read', calls: 10, errors: 3, declined: 4, durationMs: 0 }],
      harnessModelTools: [{ harness: 'claude', key: 'p/same', label: 'p/same', name: 'read', calls: 10, errors: 3, declined: 4, durationMs: 0 }],
      harnessTools: [
        { key: 'claude', label: 'claude', name: 'read', calls: 10, errors: 3, declined: 4, durationMs: 0 },
        { key: 'pi', label: 'pi', name: 'read', calls: 2, errors: 0, declined: 1, durationMs: 0 },
        { key: 'pi', label: 'pi', name: 'bash', calls: 1, errors: 0, declined: 1, durationMs: 0 }
      ]
    };
    invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? response : []));
    const view = render(<AnalyticsDashboard />);
    const ui = within(view.container);
    const table = () => ui.getByRole('table', { name: 'Raw error rate by harness' });
    const cells = () => within(table()).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent));
    try {
      fireEvent.click(ui.getByRole('tab', { name: 'Tools & files' }));
      // One row per harness, one column per tool, Total first; the denominator is executed calls, so
      // Pi's all-declined bash column reads — rather than a 0% that would imply it ran clean.
      await waitFor(() => expect(cells()).toEqual([
        ['Claude', '(2/4) 50%', '(2/4) 50%', '—'],
        ['Pi', '(0/1) 0%', '(0/1) 0%', '—']
      ]));
      expect(within(table()).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Harness', 'Total', 'read', 'bash']);
      expect(ui.getByText(/Recorded since update/).textContent).toContain('same model and workload');
      expect(ui.getByText(/Raw error rate = harness-flagged errors/).textContent).toContain('executed calls (calls − declined)');
      fireEvent.click(ui.getByRole('radio', { name: '7 days' }));
      await waitFor(() => expect(cells()[0]).toEqual(['Claude', '(1/2) 50%', '(1/2) 50%', '—']));
      expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 7 });
      expect(ui.getByText(`last 7 days · ${dateOf(6)} – ${dateOf(0)}`)).toBeTruthy();
      fireEvent.click(ui.getByRole('radio', { name: 'All time' }));
      await waitFor(() => expect(cells()[0]).toEqual(['Claude', '(3/6) 50%', '(3/6) 50%', '—']));
      expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 0 });
      // The sibling matrices keep upstream's errors/calls math, unlike this executed-call one.
      // Each sibling row shows the rate twice: once in Total and once in its only tool column.
      expect(ui.getAllByText('(3/10) 30%')).toHaveLength(4);
      const modelTable = ui.getByRole('columnheader', { name: 'Harness · model' }).closest('table')!;
      expect(within(modelTable).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent))).toEqual([
        ['Claude · p/same', '(3/10) 30%', '(3/10) 30%']
      ]);
      fireEvent.click(ui.getByRole('radio', { name: '30 days' }));
      await waitFor(() => expect(cells()[0]).toEqual(['Claude', '(2/4) 50%', '(2/4) 50%', '—']));
    } finally {
      view.unmount();
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it('lets the legend hide a series and every chart card swap to its table', async () => {
    reset();
    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    fireEvent.click(container.querySelector("[data-tab='tokens']") as HTMLButtonElement);
    const cacheRead = Array.from(container.querySelectorAll('button.legend-item')).find((b) => b.textContent?.includes('Cache read')) as HTMLButtonElement;
    expect(cacheRead).toBeTruthy();
    fireEvent.click(cacheRead);
    expect(cacheRead.className).toContain('off');
    expect(container.querySelector('.atable')).toBeNull();
    fireEvent.click(container.querySelector("button[title='Show as table']") as HTMLButtonElement);
    const table = container.querySelector('.atable');
    expect(table).toBeTruthy();
    expect(table?.querySelector('th')?.textContent).toBe('Day');
  });

  it('shows estimated user input separately from provider tokens across 7-day, 30-day and all-time ranges', async () => {
    reset();
    const inputDays = [[40, 500], [10, 275], [1, 125]].map(([daysAgo, userInputTokens]) => {
      const day = sliced(daysAgo, [{ id: 's1', harness: 'claude', model: 'opus', project: '/p', costUsd: 1, turns: 1 }]);
      return { ...day, usage: { ...day.usage, userInputTokens } };
    });
    const response: AnalyticsSummary = { ...summary, days: inputDays, firstDay: inputDays[0].date };
    invokeMock.mockImplementation((channel: string, args?: { days: number }) => Promise.resolve(channel === 'analytics:summary'
      ? { ...response, previous: { ...emptyCounters(), userInputTokens: args?.days === 7 ? 100 : 200 } }
      : []));
    useStore.setState({ analyticsTab: 'tokens' });
    const view = render(<AnalyticsDashboard />);
    const ui = within(view.container);
    const tile = (label: string) => Array.from(view.container.querySelectorAll('.kpi')).find((k) => k.querySelector('.kpi-label')?.textContent === label);
    const value = (label: string) => tile(label)?.querySelector('.kpi-value')?.textContent;
    const card = (title: string) => ui.getByRole('heading', { name: title }).closest('section')!;
    const userTableValues = () => within(card('User input per day (est.)')).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[1].textContent);
    try {
      await waitFor(() => expect(value('Total tokens')).toBe('3.2k'));
      expect(value('User input (est.)')).toBe('400');
      expect(tile('User input (est.)')?.querySelector('.kpi-delta')?.textContent).toBe('▲ +100%');
      expect(tile('User input (est.)')?.querySelector('.spark')).toBeTruthy();
      expect(tile('User input (est.)')?.querySelector('.kpi-sub')?.textContent).not.toContain('%');
      expect(value('Input')).toBe('2.0k');
      expect(tile('Input')?.textContent).toContain('provider-reported uncached context');
      expect(view.container.textContent).toContain('not just typed text');
      for (const text of ['ordinary-session message text', 'original submitted text', 'counted once', 'including pasted text', 'attachments', 'system/context', 'tool output', 'automated prompts', 'automatic goal prompts', 'Goal configuration', 'subagent-panel steering', 'one token per four Unicode characters', 'not model-specific billing', 'tracking starts with this update', 'legacy unmarked messages are not reconstructed']) {
        expect(view.container.textContent).toContain(text);
      }
      expect(ui.getByRole('img', { name: 'User input per day (est.)' })).toBeTruthy();
      // This is an independent count, never a fifth provider kind or part of its stacked mix.
      expect(TOKEN_KINDS.map((kind) => kind.key)).toEqual(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']);
      const mix = card('Token mix by model');
      expect(within(mix).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Input', 'Output', 'Cache read', 'Cache write']);
      expect(mix.querySelector('.mixrow-value')?.textContent).toBe('3.2k');
      expect(Array.from(mix.querySelectorAll('.stackbar span')).map((segment) => segment.getAttribute('title'))).toEqual(['Input · 2.0k · 63%', 'Output · 200 · 6.3%', 'Cache read · 1.0k · 31%']);
      fireEvent.click(within(card('Tokens per day by kind')).getByTitle('Show as table'));
      expect(within(card('Tokens per day by kind')).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Day', 'Input', 'Output', 'Cache read', 'Cache write']);
      fireEvent.click(within(card('User input per day (est.)')).getByTitle('Show as table'));
      expect(within(card('User input per day (est.)')).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Day', 'User input (est.)']);
      expect(userTableValues()).toHaveLength(30);
      expect(userTableValues().filter((value) => value !== '0')).toEqual(['125', '275']);

      fireEvent.click(ui.getByRole('radio', { name: '7 days' }));
      await waitFor(() => expect(value('User input (est.)')).toBe('125'));
      await waitFor(() => expect(tile('User input (est.)')?.querySelector('.kpi-delta')?.textContent).toBe('▲ +25%'));
      expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 7 });
      expect(value('Total tokens')).toBe('1.6k');
      expect(userTableValues()).toHaveLength(7);
      expect(userTableValues().filter((value) => value !== '0')).toEqual(['125']);

      fireEvent.click(ui.getByRole('radio', { name: 'All time' }));
      await waitFor(() => expect(value('User input (est.)')).toBe('900'));
      expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 0 });
      expect(value('Total tokens')).toBe('4.8k');
      expect(tile('User input (est.)')?.querySelector('.kpi-delta')).toBeNull();
      expect(userTableValues()).toHaveLength(41);
      expect(userTableValues().filter((value) => value !== '0')).toEqual(['125', '275', '500']);

      fireEvent.click(ui.getByRole('radio', { name: '30 days' }));
      await waitFor(() => expect(value('User input (est.)')).toBe('400'));
      await waitFor(() => expect(tile('User input (est.)')?.querySelector('.kpi-delta')?.textContent).toBe('▲ +100%'));
      expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: 30 });
      expect(value('Total tokens')).toBe('3.2k');
    } finally {
      view.unmount();
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it.each([[7, '125'], [30, '400'], [0, '900']] as const)('counts user input receipts beyond the 731-day chart cap in the %s-day range', async (range, expected) => {
    reset();
    const legacyDay = sliced(900, [{ id: 's1', harness: 'claude', model: 'opus', project: '/p', costUsd: 1, turns: 1 }]);
    Reflect.deleteProperty(legacyDay.usage, 'userInputTokens');
    // Old provider history starts the capped chart before both old and recent user receipts.
    const inputDays = [[800, 500], [10, 275], [1, 125]].map(([daysAgo, userInputTokens]) => ({
      date: dateOf(daysAgo),
      usage: { ...emptyCounters(), userInputTokens }
    }));
    const response: AnalyticsSummary = { ...summary, days: [legacyDay, ...inputDays], firstDay: legacyDay.date };
    invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? response : []));
    useStore.setState({ analyticsTab: 'tokens', analyticsRange: range });
    const view = render(<AnalyticsDashboard />);
    const tile = () => Array.from(view.container.querySelectorAll('.kpi')).find((k) => k.querySelector('.kpi-label')?.textContent === 'User input (est.)');
    try {
      await waitFor(() => expect(tile()?.querySelector('.kpi-value')?.textContent).toBe(expected));
      expect(invokeMock).toHaveBeenCalledWith('analytics:summary', { days: range });
    } finally {
      view.unmount();
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it.each([7, 30, 0] as const)('shows zero estimated user input for legacy usage in the %s-day range without reconstructing it from provider tokens', async (range) => {
    reset();
    const legacyDay = sliced(1, [{ id: 's1', harness: 'claude', model: 'opus', project: '/p', costUsd: 1, turns: 1 }]);
    Reflect.deleteProperty(legacyDay.usage, 'userInputTokens');
    const response: AnalyticsSummary = { ...summary, days: [legacyDay], totals: { ...summary.totals, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 500 }, previous: emptyCounters() };
    invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? response : []));
    useStore.setState({ analyticsTab: 'tokens', analyticsRange: range });
    const view = render(<AnalyticsDashboard />);
    const ui = within(view.container);
    const tile = (label: string) => Array.from(view.container.querySelectorAll('.kpi')).find((k) => k.querySelector('.kpi-label')?.textContent === label);
    try {
      await waitFor(() => expect(tile('Total tokens')?.querySelector('.kpi-value')?.textContent).toBe('1.6k'));
      expect(tile('User input (est.)')?.querySelector('.kpi-value')?.textContent).toBe('0');
      expect(tile('User input (est.)')?.querySelector('.kpi-delta')).toBeNull();
      expect(tile('User input (est.)')?.querySelector('.spark')).toBeNull();
      const chart = ui.getByRole('heading', { name: 'User input per day (est.)' }).closest('section')!;
      expect(chart.textContent).toContain('No ordinary-session message text tracked in this range yet.');
      fireEvent.click(within(chart).getByTitle('Show as table'));
      const values = within(chart).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[1].textContent);
      expect(values).toEqual(Array(range || 2).fill('0'));
      expect(view.container.textContent).not.toMatch(/NaN|Infinity/);
    } finally {
      view.unmount();
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it('shows the cache hit rate of each model on the tokens tab', async () => {
    reset();
    const days: AnalyticsDayPoint[] = [
      sliced(1, [
        { id: 's1', harness: 'claude', model: 'warm', project: '/p', costUsd: 2, turns: 1, inputTokens: 1000, cacheReadTokens: 3000 },
        { id: 's2', harness: 'pi', model: 'cold', project: '/p', costUsd: 1, turns: 1, inputTokens: 800, cacheReadTokens: 0 },
        // No prompt tokens counted: no rate to show, and it does not take a slot either.
        { id: 's3', harness: 'pi', model: 'dry', project: '/p', costUsd: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0 }
      ])
    ];
    const response: AnalyticsSummary = { ...summary, days };
    invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? response : []));
    try {
      const { container } = render(<AnalyticsDashboard />);
      await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
      fireEvent.click(container.querySelector("[data-tab='tokens']") as HTMLButtonElement);
      const card = Array.from(container.querySelectorAll('.acard')).find((c) => c.querySelector('.acard-title')?.textContent === 'Cache hit rate by model') as HTMLElement;
      expect(card).toBeTruthy();
      const meters = Array.from(card.querySelectorAll('.meter'));
      expect(meters).toHaveLength(2);
      expect(meters.map((m) => m.querySelector('.meter-head span')?.textContent)).toEqual(['p/warm', 'p/cold']);
      expect(meters.map((m) => m.querySelector('.meter-value')?.textContent)).toEqual(['75%', '0%']);
      expect(meters.map((m) => m.querySelector('.meter-sub')?.textContent)).toEqual(['3.0k of 4.0k prompt tokens', '0 of 800 prompt tokens']);
    } finally {
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it('shows the cache hit rate per harness and per harness × model on the tokens tab', async () => {
    reset();
    // One model under two harnesses: only the pair separates the two caching behaviours, which is
    // what the model-only card has to merge into a single row.
    const days: AnalyticsDayPoint[] = [
      sliced(1, [
        { id: 's1', harness: 'claude', model: 'opus', project: '/p', costUsd: 2, turns: 1, inputTokens: 1000, cacheReadTokens: 3000 },
        { id: 's2', harness: 'pi', model: 'opus', project: '/p', costUsd: 1, turns: 1, inputTokens: 800, cacheReadTokens: 0 }
      ])
    ];
    const response: AnalyticsSummary = { ...summary, days };
    invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? response : []));
    try {
      const { container } = render(<AnalyticsDashboard />);
      await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
      fireEvent.click(container.querySelector("[data-tab='tokens']") as HTMLButtonElement);
      const meters = (title: string) => {
        const card = Array.from(container.querySelectorAll('.acard')).find((c) => c.querySelector('.acard-title')?.textContent === title) as HTMLElement;
        expect(card).toBeTruthy();
        return Array.from(card.querySelectorAll('.meter')).map((m) => [m.querySelector('.meter-head span')?.textContent, m.querySelector('.meter-value')?.textContent, m.querySelector('.meter-sub')?.textContent]);
      };

      expect(meters('Cache hit rate by harness')).toEqual([
        ['Claude', '75%', '3.0k of 4.0k prompt tokens'],
        ['Pi', '0%', '0 of 800 prompt tokens']
      ]);
      // The merged model row sits between the two, so the pair card is what explains the difference.
      expect(meters('Cache hit rate by model')).toEqual([['p/opus', '63%', '3.0k of 4.8k prompt tokens']]);
      expect(meters('Cache hit rate by harness × model')).toEqual([
        ['Claude · p/opus', '75%', '3.0k of 4.0k prompt tokens'],
        ['Pi · p/opus', '0%', '0 of 800 prompt tokens']
      ]);
    } finally {
      invokeMock.mockImplementation((channel: string) => Promise.resolve(channel === 'analytics:summary' ? summary : []));
    }
  });

  it('names models by the key they were filed under, not the bare label recorded with them', async () => {
    reset();
    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    // The stub days store the bare model id as the slice label, the way analytics.json did before
    // the provider became part of the name; every surface names them from the key instead.
    const legend = () => Array.from(container.querySelectorAll('.legend-item')).map((b) => b.textContent);
    await waitFor(() => expect(legend()).toEqual(['p/opus', 'p/glm', 'Unattributed']));
    fireEvent.click(container.querySelector("[data-tab='spend']") as HTMLButtonElement);
    const byModel = Array.from(container.querySelectorAll('.acard')).find((c) => c.querySelector('.acard-title')?.textContent === 'By model') as HTMLElement;
    expect(Array.from(byModel.querySelectorAll('.hbar-name')).map((n) => n.textContent)).toEqual(['p/opus', 'p/glm']);
    // The rates table names the same model the same way.
    expect(container.querySelector('.atable .mono')?.textContent).toBe('p/opus');
  });

  it('rates the code output the summary carries and lists the turns it had to leave out', async () => {
    reset();
    const claude = codeTurn('s1', 'claude', 'anthropic/opus', [100, 50], { inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 800_000 }, 2);
    const pi = codeTurn('s2', 'pi', 'p/glm', [50], { inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 300_000 }, 0.25);
    summary.codeOutput = codeOutputReport([...claude.records, ...pi.records], [...claude.turns, ...pi.turns, noCodeTurn('s1')], { now, rangeDays: 30, retention: { maxRecords: 50_000, maxDays: 90 } });

    const { container } = render(<AnalyticsDashboard />);
    await waitFor(() => expect(container.querySelector('.kpi-value')).toBeTruthy());
    fireEvent.click(container.querySelector("[data-tab='code']") as HTMLButtonElement);
    expect(useStore.getState().analyticsTab).toBe('code');

    // 200 lines over the 1.5M tokens the two counted turns spent; the 1M of the no-code turn is out.
    expect(container.querySelector('.hero-label')?.textContent).toBe('Code written per token spent');
    expect(container.querySelector('.hero-value')?.textContent).toBe('133 lines / M tokens');
    const tile = (label: string) => Array.from(container.querySelectorAll('.kpi')).find((k) => k.querySelector('.kpi-label')?.textContent === label) as HTMLElement;
    expect(tile('Cost per 1k lines').querySelector('.kpi-value')?.textContent).toBe('$11.25 / 1k lines');
    expect(tile('Written by subagents').querySelector('.kpi-value')?.textContent).toBe('25%');
    expect(tile('Turns excluded').querySelector('.kpi-value')?.textContent).toBe('1');

    const table = (header: string) => Array.from(container.querySelectorAll('.atable')).find((t) => t.querySelector('th')?.textContent === header) as HTMLTableElement;
    const rowsOf = (t: HTMLTableElement) => Array.from(t.querySelectorAll('tbody tr')).map((tr) => Array.from(tr.querySelectorAll('td')).map((cell) => cell.textContent));
    // Each harness carries its own rate and its own cost per 1000 lines, with the sample badge.
    expect(rowsOf(table('Harness'))).toEqual([
      ['Claude', '1', '150', '1.00M', '150', '$13.33 / 1k lines', '33%', 'n<3'],
      ['Pi', '1', '50', '500k', '100', '$5.00 / 1k lines', '0%', 'n<3']
    ]);
    expect(rowsOf(table('Harness · model'))[0][0]).toBe('Claude · anthropic/opus');
    // Every turn in range is accounted for, and only the counted one says it is in the rate.
    expect(rowsOf(table('Bucket')).slice(0, 2)).toEqual([
      ['Wrote code and reported tokens', '2', '200', '1.50M', 'yes'],
      ['Wrote no code (question, read, answer)', '1', '0', '1.00M', 'no']
    ]);
    expect(container.textContent).toContain('their 1.00M tokens are left out of every rate');
  });

  it('filters and searches switched sessions by both their earlier and current harnesses and models', async () => {
    reset();
    const switched = {
      ...summary.sessions[0],
      id: 's_switched',
      title: 'Switched session',
      harness: 'antigravity' as const,
      provider: 'antigravity',
      model: 'gemini-3-pro',
      byHarness: {
        claude: { usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 2, turns: 1 }, toolCalls: 1, durationMs: 1_000, speed: { tokens: 200, ms: 1_000 } },
        antigravity: { usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.5, turns: 1 }, toolCalls: 1, durationMs: 1_000, speed: { tokens: 100, ms: 1_000 } }
      },
      byModel: {
        'anthropic/claude-sonnet-4-5': { usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 2, turns: 1 }, toolCalls: 1, durationMs: 1_000, speed: { tokens: 200, ms: 1_000 } },
        'antigravity/gemini-3-pro': { usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.5, turns: 1 }, toolCalls: 1, durationMs: 1_000, speed: { tokens: 100, ms: 1_000 } }
      }
    };
    summary.sessions = [switched];
    const { container } = render(<AnalyticsDashboard />);
    const ui = within(container);
    expect(await ui.findByText('$6.50')).toBeTruthy();
    fireEvent.click(ui.getByRole('radio', { name: 'All time' }));
    fireEvent.click(ui.getByRole('tab', { name: 'Sessions' }));
    const group = ui.getByRole('group', { name: 'Filter by harness' });
    fireEvent.click(within(group).getByRole('button', { name: 'Claude' }));
    expect(container.textContent).toContain('Switched session');
    fireEvent.click(within(group).getByRole('button', { name: 'All harnesses' }));
    fireEvent.change(ui.getByRole('searchbox', { name: 'Search sessions' }), { target: { value: 'claude-sonnet-4-5' } });
    expect(container.textContent).toContain('Switched session');
  });

  it('shows the lifetime spend in Analytics after switching to Cursor', async () => {
    reset();
    const prior = rec('s_cursor_switch', 'claude', 'opus', 2, 1);
    summary.sessions = [{
      ...prior, harness: 'cursor', provider: 'cursor', model: 'auto',
      byHarness: { claude: { usage: prior.usage, toolCalls: prior.toolCalls, durationMs: 0, speed: { tokens: 0, ms: 0 } } }
    }];
    const { container } = render(<AnalyticsDashboard />);
    const ui = within(container);
    expect(await ui.findByText('$6.50')).toBeTruthy();
    fireEvent.click(ui.getByRole('radio', { name: 'All time' }));
    fireEvent.click(ui.getByRole('tab', { name: 'Sessions' }));
    const row = ui.getByRole('row', { name: /Session s_cursor_switch/ });
    expect(within(row).getByText('$2.00 recorded', { exact: true })).toBeTruthy();
  });
});
