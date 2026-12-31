/**
 * Live ongoing background activity strip anchored at the bottom of the transcript.
 *
 * Keeps background work visually distinct:
 * - Autonomous work (`session.ongoing`: subagents, background commands/tasks, hooks, Builders):
 *   active blue spinner signalling that work in this session is still executing and may report
 *   back on its own.
 * - Background OS processes (`processSummary.bySession[session.id]`, desktop-only): quieter
 *   neutral/amber chip shown when the parent turn is not actively running, surfacing detached
 *   jobs, running terminal commands, or lingering child servers without claiming the agent is
 *   still thinking.
 * - A bot's jobs, in its own chat only: the open ones and what happened since the user last wrote. They run
 *   in their own sessions, so they show whether or not the bot itself is doing anything.
 */
import { useEffect, useState } from 'react';
import type { OngoingItem, SessionMeta } from '../../../shared/types';
import { ongoingStripHeadline } from '../../../shared/ongoing';
import { isBuilderSupervisor, type SessionOngoingProcess } from '../../../shared/processes';
import { canInvoke, invoke } from '../api';
import { fmtDuration } from '../format';
import { useStore } from '../store';
import { useBots, useChatJobs } from '../store/bots';
import { BotJobsStrip } from './bots/BotJobsStrip';
import { BotLimitStrip } from './bots/BotLimit';
import { PullRequestStatus } from './PullRequestStatus';
import { Button, Icon, Spinner } from './ui';

const EMPTY_ONGOING: readonly OngoingItem[] = [];
const EMPTY_PROCS: readonly SessionOngoingProcess[] = [];

function itemIcon(item: OngoingItem): string {
  if (item.kind === 'subagent') return 'fork';
  if (item.kind === 'hook') return 'bolt';
  if (item.kind === 'builder') return 'wrench';
  if (item.detail === 'schedule' || item.detail === 'timer' || item.detail === 'cron') return 'clock';
  if (item.detail === 'local_bash' || item.detail === 'terminal') return 'terminal';
  return 'activity';
}

function itemMeta(item: OngoingItem, now: number): string {
  const parts: string[] = [];
  if (item.kind === 'subagent') {
    if (item.turns) parts.push(`${item.turns} ${item.turns === 1 ? 'turn' : 'turns'}`);
    if (item.toolUses) parts.push(`${item.toolUses} ${item.toolUses === 1 ? 'tool' : 'tools'}`);
  } else if (item.kind === 'builder' && item.detail === 'stalled') {
    parts.push('stalled');
  } else if (item.kind === 'hook' && item.detail) {
    parts.push(item.detail);
  } else if (item.kind === 'task' && item.detail && item.detail !== 'wakeup') {
    parts.push(item.detail.replace(/_/g, ' '));
  }
  const elapsed = item.startedAt > 0 ? Math.max(0, now - item.startedAt) : 0;
  if (elapsed >= 1_000) parts.push(fmtDuration(elapsed));
  return parts.join(' · ');
}

/** `plain` leaves out background work and processes: a bot's chat says so in its own status line. Its jobs stay. */
export function OngoingActivityStrip({ session, pullRequest, plain = false, onJobsHeight }: { session: SessionMeta; pullRequest?: SessionMeta['pullRequest']; plain?: boolean; onJobsHeight?: (height: number) => void }) {
  const autonomous = plain ? EMPTY_ONGOING : session.ongoing ?? EMPTY_ONGOING;
  const sessionProcesses = useStore((s) => (plain ? undefined : s.processSummary?.bySession?.[session.id]) ?? EMPTY_PROCS);
  const parentRunning = session.status === 'running' || session.status === 'starting';
  // During an active parent turn, live tool cards already represent foreground shell commands
  // under the harness root; still surface detached jobs and terminal-tab commands right away,
  // and show all remaining notable OS processes once the parent turn finishes.
  const hasBuilder = autonomous.some((item) => item.kind === 'builder');
  const processes = sessionProcesses.filter((p) =>
    (!hasBuilder || !isBuilderSupervisor(p)) && (!parentRunning || p.detached || !!p.terminalId));
  const hasAutonomous = autonomous.length > 0;
  const hasProcesses = processes.length > 0;
  const jobs = useChatJobs(session);
  // While it is at work it isn't paused, whatever the account is.
  const limited = useBots((s) => session.bot?.role === 'chat' && session.status !== 'running' && session.status !== 'starting' && s.bots.some((bot) => bot.id === session.bot?.botId && !!bot.limit));

  const [expanded, setExpanded] = useState(true);
  const [procsExpanded, setProcsExpanded] = useState(false);
  const [stopping, setStopping] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const toast = useStore((s) => s.toast);

  // Tick elapsed durations once per second while anything is live.
  useEffect(() => {
    if (!hasAutonomous && !hasProcesses) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasAutonomous, hasProcesses]);

  if (!hasAutonomous && !hasProcesses && !jobs.length && !limited && !pullRequest) return null;

  const stopSubagent = async (runId: string) => {
    setStopping((prev) => new Set(prev).add(runId));
    try {
      const res = await invoke('subagents:stop', { id: session.id, runId });
      if (!res.ok && res.error) toast(res.error, 'error');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setStopping((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    }
  };

  const endProcess = async (proc: SessionOngoingProcess) => {
    const key = `proc:${proc.pid}:${proc.startedAt}`;
    setStopping((prev) => new Set(prev).add(key));
    try {
      const res = await invoke('processes:end', { targets: [{ pid: proc.pid, startedAt: proc.startedAt }] });
      if (res.failed.length) toast(res.failed[0]!.error, 'error');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setStopping((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const canInspectSubagent = canInvoke('subagents:list');
  const canStopSubagent = canInvoke('subagents:stop');
  const canManageProcesses = canInvoke('processes:end');

  const earliestAutonomous = hasAutonomous ? Math.min(...autonomous.map((i) => i.startedAt || now)) : 0;
  const autonomousElapsed = earliestAutonomous > 0 && now - earliestAutonomous >= 1_000 ? fmtDuration(now - earliestAutonomous) : '';

  const single = autonomous.length === 1 ? autonomous[0] : undefined;
  const singleRunId = single?.kind === 'subagent' ? single.runId : undefined;
  const willReport = !parentRunning && (single
    ? single.kind !== 'hook' && single.kind !== 'builder' && single.detail !== 'wakeup'
    : autonomous.some((item) => item.kind !== 'builder'));
  return (
    <div className="ongoing-stack" data-testid="ongoing-activity">
      {hasAutonomous && (
        <div className="ongoing-strip ongoing-autonomous" role="status" aria-live="polite" data-testid="ongoing-autonomous">
          {single ? (
            <div className="ongoing-head">
              {single.kind === 'builder' ? <Icon name={itemIcon(single)} size={12} /> : <Spinner size={12} />}
              <span className="ongoing-headline">{ongoingStripHeadline(autonomous)}</span>
              {single.label && single.detail !== 'wakeup' && (
                <span className="ongoing-desc" title={single.label}>{single.label}</span>
              )}
              {itemMeta(single, now) && <span className="ongoing-meta muted small">{itemMeta(single, now)}</span>}
              <span className="spacer" />
              {willReport && (
                <span className="ongoing-hint muted small">Will report back</span>
              )}
              {canInspectSubagent && singleRunId && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => useStore.getState().revealSubagentRun(session.id, singleRunId)}
                  data-testid="ongoing-inspect"
                >
                  Inspect
                </Button>
              )}
              {canStopSubagent && single.canStop && singleRunId && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="stop"
                  disabled={stopping.has(singleRunId)}
                  onClick={() => void stopSubagent(singleRunId)}
                  data-testid="ongoing-stop"
                >
                  Stop
                </Button>
              )}
            </div>
          ) : (
            <>
              <button
                type="button"
                className="ongoing-head ongoing-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                data-testid="ongoing-toggle"
              >
                <Spinner size={12} />
                <span className="ongoing-headline">{ongoingStripHeadline(autonomous)}</span>
                {autonomousElapsed && <span className="ongoing-meta muted small">{autonomousElapsed}</span>}
                <span className="spacer" />
                {willReport && <span className="ongoing-hint muted small">Will report back</span>}
                <Icon name={expanded ? 'chevron' : 'chevronRight'} size={12} />
              </button>
              {expanded && (
                <ul className="ongoing-list">
                  {autonomous.map((item) => (
                    <li key={item.id} className="ongoing-row" data-testid="ongoing-item" data-kind={item.kind}>
                      <Icon name={itemIcon(item)} size={12} />
                      <span className="ongoing-row-name">
                        {item.agent ? <span className="ongoing-agent">{item.agent}</span> : null}
                        <span className="ongoing-desc" title={item.label}>{item.label}</span>
                      </span>
                      {itemMeta(item, now) && <span className="ongoing-meta muted small">{itemMeta(item, now)}</span>}
                      <span className="spacer" />
                      {canInspectSubagent && item.kind === 'subagent' && item.runId && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => useStore.getState().revealSubagentRun(session.id, item.runId!)}
                          data-testid="ongoing-inspect"
                        >
                          Inspect
                        </Button>
                      )}
                      {canStopSubagent && item.kind === 'subagent' && item.canStop && item.runId && (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="stop"
                          disabled={stopping.has(item.runId)}
                          onClick={() => void stopSubagent(item.runId!)}
                          data-testid="ongoing-stop"
                        >
                          Stop
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}

      {hasProcesses && (
        <div className="ongoing-strip ongoing-processes" role="status" data-testid="ongoing-processes">
          {processes.length === 1 ? (
            <div className="ongoing-head" data-pid={processes[0]!.pid}>
              <Icon name={processes[0]!.terminalId ? 'terminal' : 'activity'} size={12} />
              <span className="ongoing-headline">Background process running</span>
              <span className="ongoing-desc mono" title={processes[0]!.command ?? processes[0]!.name}>{processes[0]!.label}</span>
              <span className="ongoing-pid mono muted small" data-testid="ongoing-process-pid">PID {processes[0]!.pid}</span>
              {processes[0]!.detached && <span className="process-flag">detached</span>}
              {processes[0]!.startedAt > 0 && now - processes[0]!.startedAt >= 1_000 && (
                <span className="ongoing-meta muted small">{fmtDuration(now - processes[0]!.startedAt)}</span>
              )}
              <span className="spacer" />
              <Button size="sm" variant="ghost" onClick={() => useStore.getState().setPanelBottomTab('processes')} data-testid="ongoing-open-processes">
                Processes
              </Button>
              {canManageProcesses && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="x"
                  disabled={stopping.has(`proc:${processes[0]!.pid}:${processes[0]!.startedAt}`)}
                  onClick={() => void endProcess(processes[0]!)}
                  aria-label={`End ${processes[0]!.label}`}
                  title="End this process and everything it started"
                  data-testid="ongoing-end-process"
                />
              )}
            </div>
          ) : (
            <>
              <div className="ongoing-head">
                <button
                  type="button"
                  className="ongoing-toggle-inline"
                  aria-expanded={procsExpanded}
                  onClick={() => setProcsExpanded((v) => !v)}
                  data-testid="ongoing-processes-toggle"
                >
                  <Icon name="activity" size={12} />
                  <span className="ongoing-headline">{processes.length} background processes running</span>
                  <Icon name={procsExpanded ? 'chevron' : 'chevronRight'} size={12} />
                </button>
                <span className="spacer" />
                <Button size="sm" variant="ghost" onClick={() => useStore.getState().setPanelBottomTab('processes')} data-testid="ongoing-open-processes">
                  Processes
                </Button>
              </div>
              {procsExpanded && (
                <ul className="ongoing-list">
                  {processes.map((proc) => {
                    const key = `proc:${proc.pid}:${proc.startedAt}`;
                    return (
                      <li key={key} className="ongoing-row" data-testid="ongoing-process-item" data-pid={proc.pid}>
                        <Icon name={proc.terminalId ? 'terminal' : 'activity'} size={12} />
                        <span className="ongoing-desc mono" title={proc.command ?? proc.name}>{proc.label}</span>
                        <span className="ongoing-pid mono muted small" data-testid="ongoing-process-pid">PID {proc.pid}</span>
                        {proc.detached && <span className="process-flag">detached</span>}
                        {proc.startedAt > 0 && now - proc.startedAt >= 1_000 && (
                          <span className="ongoing-meta muted small">{fmtDuration(now - proc.startedAt)}</span>
                        )}
                        <span className="spacer" />
                        {canManageProcesses && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="x"
                            disabled={stopping.has(key)}
                            onClick={() => void endProcess(proc)}
                            aria-label={`End ${proc.label}`}
                            title="End this process and everything it started"
                            data-testid="ongoing-end-process"
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>
      )}
      {limited && <BotLimitStrip session={session} />}
      {jobs.length > 0 && <BotJobsStrip key={session.id} jobs={jobs} onHeight={onJobsHeight} />}
      {pullRequest && <PullRequestStatus pullRequest={pullRequest} />}
    </div>
  );
}
