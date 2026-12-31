import { OWN_REVIEWS } from '../../../../shared/own-review';
import { useState } from 'react';
import type { AnalyticsSummary } from '../../../../shared/types';
import { fmtCost, harnessShort } from '../../format';
import { useBots } from '../../store/bots';
import { Button } from '../ui';
import { ChartCard, DataTable } from './charts';
import { KpiGrid, StatTile } from './tiles';
import './bot-usage.css';

type Rows = NonNullable<AnalyticsSummary['botUsage']>;
const all = { botId: '', role: '', harness: '', model: '' };
const roleLabel = (role: string) => role === 'chat' ? 'Chat' : role === 'review' ? 'Reviews' : 'Jobs';
const tokens = (n: number | null) => n === null ? 'Unavailable' : n.toLocaleString();
const cost = (n: number | null) => n === null ? 'Unavailable' : fmtCost(n);

function reported(rows: Rows, key: 'tokens' | 'costUsd') {
  let total: number | null = null;
  for (const row of rows) {
    const value = row[key];
    if (value !== null) total = (total ?? 0) + value;
  }
  return total;
}

/** Local names are display-only. A deleted bot keeps its own filter and history. */
export function BotUsage({ rows, onBack }: { rows: Rows; onBack: () => void }) {
  const bots = useBots((s) => s.bots);
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const name = (id: string) => names.get(id) ?? (id === OWN_REVIEWS ? 'Your own reviews' : `Bot ${id.slice(-8)}`);
  const [filters, setFilters] = useState(all);
  const keys = Object.keys(all) as (keyof typeof all)[];
  const filtered = rows.filter((row) => keys.every((key) => !filters[key] || filters[key] === row[key]));
  const partial = filtered.some((row) => row.partial || row.tokens === null || row.costUsd === null);
  const hasOutcomes = (row: Rows[number]) => row.completed + row.failed + row.interrupted > 0;
  const count = (key: 'turns' | 'completed' | 'failed' | 'interrupted') => {
    if (key !== 'turns' && !filtered.some(hasOutcomes)) return 'Unavailable';
    return filtered.reduce((sum, row) => sum + row[key], 0).toLocaleString();
  };

  function filter(key: keyof typeof all, label: string, placeholder: string, display = (s: string) => s) {
    // Keep the selected value visible even when a narrower date range has no matching rows.
    const values = key === 'role' ? ['chat', 'job', ...(filters.role === 'review' || rows.some((r) => r.role === 'review') ? ['review'] : [])] : [...new Set([...rows.map((r) => r[key]), filters[key]])].filter(Boolean).sort((a, b) => display(a).localeCompare(display(b)));
    return (
      <label className="muted small">{label}
        <select aria-label={label} value={filters[key]} onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}>
          <option value="">{placeholder}</option>
          {values.map((v) => <option key={v} value={v}>{display(v)}</option>)}
        </select>
      </label>
    );
  }

  return (
    <section className="bot-usage" aria-label="Bot usage">
      <div className="row gap8">
        <strong>Bot usage</strong>
        <span className="muted small">Bot activity on this computer. Turns include failed and interrupted attempts.</span>
        <span className="spacer" />
        <Button size="sm" onClick={onBack}>All analytics</Button>
      </div>
      <div className="bot-usage-filters">
        {filter('botId', 'Bot', 'All bots', name)}
        {filter('role', 'Role', 'All roles', roleLabel)}
        {filter('harness', 'Harness', 'All harnesses', harnessShort)}
        {filter('model', 'Model', 'All models')}
        <Button size="sm" variant="ghost" disabled={!keys.some((key) => filters[key])} onClick={() => setFilters(all)}>Clear filters</Button>
      </div>
      {filtered.length === 0 ? (
        <div className="chart-empty" role="status">{rows.length ? 'No bot usage matches these filters.' : 'No bot usage recorded in this date range.'}</div>
      ) : (
        <>
          <KpiGrid>
            <StatTile label="Turns" value={count('turns')} />
            <StatTile label="Tokens" value={tokens(reported(filtered, 'tokens'))} />
            <StatTile label="Cost" value={cost(reported(filtered, 'costUsd'))} />
            <StatTile label="Completed" value={count('completed')} />
            <StatTile label="Failed" value={count('failed')} />
            <StatTile label="Interrupted" value={count('interrupted')} />
          </KpiGrid>
          {partial && <div className="callout warn">Partial usage: totals include only reported figures. Unavailable values are not zero.</div>}
          <ChartCard title="Bot usage breakdown" subtitle="Outcomes count turns, not jobs. Only reported outcomes are shown.">
            <DataTable ariaLabel="Bot usage breakdown" limit={100} table={{
              columns: [
                ...['Day (UTC)', 'Bot', 'Role', 'Harness', 'Model'].map((label) => ({ label })),
                ...['Turns', 'Tokens', 'Cost', 'Completed', 'Failed', 'Interrupted'].map((label) => ({ label, numeric: true }))
              ],
              rows: filtered.map((row) => [
                row.day || 'Unknown', name(row.botId), roleLabel(row.role), harnessShort(row.harness), row.model,
                row.turns, tokens(row.tokens), cost(row.costUsd),
                ...(hasOutcomes(row) ? [row.completed, row.failed, row.interrupted] : ['—', '—', '—'])
              ])
            }} />
          </ChartCard>
        </>
      )}
      <span className="muted small">Older activity without a saved bot ID can’t be attributed. Undated usage appears only in All time. A dash means no outcome was reported.</span>
    </section>
  );
}
