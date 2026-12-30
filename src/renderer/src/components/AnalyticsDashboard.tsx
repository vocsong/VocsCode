/**
 * Analytics dashboard: spend, tokens, activity, tools and sessions across every session, in tabs
 * that all read the same date range. Data comes from the main-process analytics store and refreshes
 * live while the view is open.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AnalyticsSummary } from '../../../shared/types';
import { canInvoke, invoke, on } from '../api';
import { relTime } from '../format';
import { useStore } from '../store';
import { AnalyticsTabBody, AnalyticsTabs } from './analytics/AnalyticsView';
import { canUseBots } from '../store/bots';
import { BotUsage } from './analytics/BotUsage';
import { Segmented } from './analytics/charts';
import { buildScope, RANGES } from './analytics/model';
import { Button, Icon, Spinner } from './ui';

export function AnalyticsDashboard() {
  const setView = useStore((s) => s.setView);
  const tab = useStore((s) => s.analyticsTab);
  const range = useStore((s) => s.analyticsRange);
  const setAnalyticsView = useStore((s) => s.setAnalyticsView);
  const [showBots, setShowBots] = useState(false);
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pullRequestRefreshError, setPullRequestRefreshError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const s = await invoke('analytics:summary', { days: range });
      setSummary(s);
      setUpdatedAt(Date.now());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live update: usage arrives as sessionsChanged pushes; refresh at most every 2 s while open.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = on('push:sessionsChanged', () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 2000);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  useEffect(() => {
    setPullRequestRefreshError(null);
    if (tab !== 'pullRequests' || !canInvoke('analytics:refreshPullRequests')) return;
    let active = true;
    // Refresh publishes status and data changes through sessionsChanged. Keep the same throttle.
    void invoke('analytics:refreshPullRequests', undefined).catch((e: unknown) => {
      if (active) setPullRequestRefreshError(e instanceof Error ? e.message : String(e));
    });
    return () => { active = false; };
  }, [tab]);

  const scope = useMemo(() => (summary ? buildScope(summary, range) : null), [summary, range]);

  return (
    <div className="analytics">
      <div className="analytics-top">
        <div className="analytics-title">
          <Button variant="ghost" size="sm" icon="chevronRight" className="rot180" onClick={() => setView('chat')} title="Back" />
          <Icon name="chart" size={16} /> Analytics
          {canUseBots() && (
            <Button size="sm" variant={showBots ? 'primary' : 'default'} aria-pressed={showBots} onClick={() => setShowBots(!showBots)}>
              Bots
            </Button>
          )}
        </div>
        <div className="row gap8">
          {updatedAt && (
            <span className="muted small analytics-updated" title="Refreshes automatically while sessions report usage">
              {loading ? 'Refreshing…' : `Updated ${relTime(updatedAt)}`}
            </span>
          )}
          <Segmented value={range} options={RANGES} onChange={(r) => setAnalyticsView({ range: r })} ariaLabel="Date range" />
          <Button size="sm" icon="refresh" onClick={() => void load()} title="Refresh now">
            Refresh
          </Button>
        </div>
      </div>
      {!showBots && <AnalyticsTabs tab={tab} onTab={(next) => setAnalyticsView({ tab: next })} />}
      <div className={`analytics-body ${loading && summary ? 'refetching' : ''}`} role={showBots ? undefined : 'tabpanel'}>
        {error && <div className="callout warn">{error}</div>}
        {!showBots && tab === 'pullRequests' && pullRequestRefreshError !== null && (
          <div className="callout warn" role="alert">Couldn't refresh pull requests: {pullRequestRefreshError}</div>
        )}
        {!summary && !error && (
          <div className="boot">
            <Spinner size={20} /> Loading usage data…
          </div>
        )}
        {summary && scope && (showBots
          ? <BotUsage rows={summary.botUsage ?? []} onBack={() => setShowBots(false)} />
          : <AnalyticsTabBody tab={tab} scope={scope} summary={summary} />)}
      </div>
    </div>
  );
}
