import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { FsEntry, SessionMeta } from '@shared/types';
import { nativeGoalCommands } from '@shared/goal-driver';
import { runningSubagentCount } from '@shared/ongoing';
import { HARNESS_BY_ID } from '@shared/harness-meta';
import { invoke, invokeErrorMessage } from '../api';
import { useGitDiff, useGitSummary } from '../gitReads';
import { GitPanelCache } from '../git-panel-cache';
import { workspaceRelativePath } from '../file-refs';
import { clamp, relTime } from '../format';
import { DEFAULT_PANEL_TAB, useStore, type FileReveal, type PanelBottomTab, type PanelTab } from '../store';
import { useBots } from '../store/bots';
import { useRoutines } from '../store/routines';
import { useMinimalUi } from '../ui-mode';
import { useWholeTranscript } from '../whole-transcript';
import { BranchesTab } from './BranchesTab';
import { DiffView } from './DiffView';
import { GitSetup } from './GitSetup';
import { OwnReviews } from './OwnReviews';
import { Resizer, SplitResizer } from './Resizer';
import { Badge, Button, Field, Icon, Spinner, Toggle } from './ui';

// Every tab except Changes and Git is reached by a click; the Git tab stays inline because it is the
// panel's main content, not an occasional visit.
const BotJobsTab = lazy(() => import('./bots/BotPanel').then(({ BotJobsTab }) => ({ default: BotJobsTab })));
const BotMemoryTab = lazy(() => import('./bots/BotPanel').then(({ BotMemoryTab }) => ({ default: BotMemoryTab })));
const KnowledgeTab = lazy(() => import('./KnowledgeTab').then(({ KnowledgeTab }) => ({ default: KnowledgeTab })));
const SessionUsage = lazy(() => import('./SessionUsage').then(({ SessionUsage }) => ({ default: SessionUsage })));
const TerminalPanel = lazy(() => import('./TerminalPanel').then(({ TerminalPanel }) => ({ default: TerminalPanel })));
const DesktopTab = lazy(() => import('./DesktopTab').then(({ DesktopTab }) => ({ default: DesktopTab })));
const McpTab = lazy(() => import('./McpTab').then(({ McpTab }) => ({ default: McpTab })));
const ProcessesTab = lazy(() => import('./ProcessesTab').then(({ ProcessesTab }) => ({ default: ProcessesTab })));
const RoutinesTab = lazy(() => import('./RoutinesTab').then(({ RoutinesTab }) => ({ default: RoutinesTab })));
const SubagentsTab = lazy(() => import('./SubagentsTab').then(({ SubagentsTab }) => ({ default: SubagentsTab })));

const TABS: { id: PanelTab; label: string; icon: string }[] = [
  { id: 'changes', label: 'Changes', icon: 'diff' },
  { id: 'files', label: 'Files', icon: 'folder' },
  { id: 'branches', label: 'Git', icon: 'branch' },
  { id: 'goal', label: 'Goal', icon: 'target' },
  { id: 'routines', label: 'Routines', icon: 'clock' },
  { id: 'usage', label: 'Usage', icon: 'chart' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' }
];

/** A bot's conversation has no checkout; its panel is about the bot. */
const BOT_TABS: { id: PanelTab; label: string; icon: string }[] = [
  { id: 'bot-jobs', label: 'Jobs', icon: 'layers' },
  { id: 'bot-memory', label: 'Memory', icon: 'brain' },
  { id: 'routines', label: 'Routines', icon: 'clock' },
  { id: 'usage', label: 'Usage', icon: 'chart' }
];

/** The lower half holds live session services, which is why it gets its own strip. */
const BOTTOM_TABS: { id: PanelBottomTab; label: string; icon: string }[] = [
  { id: 'mcp', label: 'MCP', icon: 'plug' },
  { id: 'desktop', label: 'Desktop', icon: 'monitor' },
  { id: 'subagents', label: 'Subagents', icon: 'robot' },
  { id: 'knowledge', label: 'Knowledge', icon: 'bookOpen' },
  { id: 'processes', label: 'Processes', icon: 'listTree' }
];

export function RightPanel({ session, gitPanelCache }: { session: SessionMeta; gitPanelCache?: GitPanelCache }) {
  const cache = useMemo(() => gitPanelCache ?? new GitPanelCache(), [gitPanelCache]);
  const preview = useStore((s) => s.layout.filePreview);
  const selectedTab = useStore((s) => s.panelTab);
  const routines = useRoutines((s) => s.bySession.get(session.id));
  const routinesBridge = routines?.length ? window.routines : undefined;
  const bot = useBots((s) => session.bot?.role === 'chat' ? s.bots.find((entry) => entry.id === session.bot?.botId) : undefined);
  const tabs = (session.bot?.role === 'chat' ? BOT_TABS : TABS).filter((t) => t.id !== 'routines' || routinesBridge);
  const bottomTabs = session.bot?.role === 'chat' ? [] : BOTTOM_TABS;
  // One selection for every session: a tab this one doesn't have falls back to its first.
  const tab = tabs.some((t) => t.id === selectedTab) ? selectedTab : tabs[0]?.id ?? DEFAULT_PANEL_TAB;
  const setTab = useStore((s) => s.setPanelTab);
  const bottomTab = useStore((s) => s.panelBottomTab);
  const openBottom = useStore((s) => s.setPanelBottomTab);
  const togglePanel = useStore((s) => s.togglePanel);
  // The lower half loads a tab the first time it is opened: MCP probes servers, and the Subagents tab
  // lists run files, neither of which should happen for a half the user may never look at. The set of
  // already-opened tabs lives in the store so leaving the chat view (which unmounts this panel) and
  // coming back does not blank the half's still-selected tab.
  const opened = useStore((s) => s.panelBottomOpened);
  // Left-behind processes are flagged on the tab itself: the point is that they cannot go unnoticed.
  const orphanedProcesses = useStore((s) => s.processSummary?.orphaned ?? 0);
  const sessionProcesses = useStore((s) => s.processSummary?.bySession?.[session.id]?.length ?? 0);
  const runningSubagents = runningSubagentCount(session);
  // Until one of its tabs is opened the lower half is only its tab strip, so the workspace view
  // above gets the whole height instead of sitting over an empty pane.
  const bottomIdle = opened.length === 0 || !bottomTabs.length;
  // Zen draws the tabs as icons alone; the name moves to a tooltip.
  const minimal = useMinimalUi();
  // Zen: one rail of icons on the window's right edge and a drawer that shows one view at a time —
  // the half asked for last. The drawer slides out on hover or focus, on a peek (something asked for
  // the panel), or stays out while pinned.
  const focus = useStore((s) => (bottomTabs.length && s.panelFocus === 'bottom' && s.panelBottomOpened.includes(s.panelBottomTab) ? 'bottom' : 'top'));
  const peek = useStore((s) => s.panelPeek);
  const panelOpen = useStore((s) => s.panelOpen);
  const previewOpen = !!preview;
  const pinned = useStore((s) => s.pins.right);
  // The Zen rail keeps Usage mounted even when the drawer is folded. A hover or a file
  // preview alone shouldn't start a provider check; opening Usage or pinning it can.
  const readLimitsOnOpen = panelOpen && (!minimal || (focus === 'top' && (peek || pinned)));
  const togglePin = useStore((s) => s.togglePin);
  const changesVersion = useStore((s) => s.changesVersion);
  const { data: summary } = useGitSummary(session.id, changesVersion);
  const changed = summary?.isRepo ? (summary.files ?? []).length : 0;
  const ref = useRef<HTMLElement>(null);
  // A peek ends when a press lands outside the panel (or the pointer leaves it, below) — except on a
  // control that opens and closes the panel itself (`data-panel-trigger`), which decides on its click.
  useEffect(() => {
    if (!peek) return;
    const end = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('[data-panel-trigger]') || (target && ref.current?.contains(target))) return;
      useStore.getState().endPanelPeek();
    };
    document.addEventListener('pointerdown', end, true);
    return () => document.removeEventListener('pointerdown', end, true);
  }, [peek]);
  const processCount = orphanedProcesses > 0 ? (
    <span className="panel-tab-count warn" data-testid="processes-orphaned-count" title={`${orphanedProcesses} process${orphanedProcesses === 1 ? '' : 'es'} running on ${orphanedProcesses === 1 ? 'its' : 'their'} own: nothing in Vocs Code will stop ${orphanedProcesses === 1 ? 'it' : 'them'}`}>
      {orphanedProcesses}
    </span>
  ) : sessionProcesses > 0 ? (
    <span className="panel-tab-count" data-testid="processes-session-count" title={`${sessionProcesses} background process${sessionProcesses === 1 ? '' : 'es'} running in this session`}>
      {sessionProcesses}
    </span>
  ) : null;
  const subagentCount = runningSubagents > 0 ? (
    <span className="panel-tab-count live" data-testid="subagents-running-count" title={`${runningSubagents} subagent${runningSubagents === 1 ? '' : 's'} running in this session`}>
      {runningSubagents}
    </span>
  ) : null;
  const currentTop = tabs.find((t) => t.id === tab);
  const currentLabel = focus === 'bottom' ? bottomTabs.find((t) => t.id === bottomTab)?.label : currentTop?.label;
  return (
    <aside
      ref={ref}
      className={`panel ${bottomIdle ? 'panel-bottom-idle' : ''}`}
      data-focus={minimal ? focus : undefined}
      data-peek={minimal && peek ? '' : undefined}
      data-pinned={minimal && pinned ? '' : undefined}
      data-file-preview={previewOpen ? '' : undefined}
      onPointerLeave={peek ? () => useStore.getState().endPanelPeek() : undefined}
    >
      {minimal && (
        <nav className="panel-rail" aria-label="Side panel">
          {tabs.map((t) => {
            const label = t.label;
            const active = focus === 'top' && tab === t.id;
            return (
              <button key={t.id} type="button" className={`panel-tab ${active ? 'active' : ''}`} title={t.id === 'changes' && changed > 0 ? `${label} · ${changed} changed file${changed === 1 ? '' : 's'}` : label} aria-label={label} aria-current={active ? 'true' : undefined} data-testid={`panel-top-${t.id}`} onClick={() => setTab(t.id)}>
                <Icon name={t.icon} size={13} />
                {t.id === 'goal' && session.goal?.status === 'active' && <span className="dot-live" />}
                {t.id === 'changes' && changed > 0 && <span className="panel-rail-dot" data-testid="panel-changes-dot" />}
              </button>
            );
          })}
          {bottomTabs.length > 0 && <span className="panel-rail-rule" aria-hidden />}
          {bottomTabs.map((t) => {
            const active = focus === 'bottom' && bottomTab === t.id;
            return (
              <button key={t.id} type="button" className={`panel-tab ${active ? 'active' : ''}`} title={t.label} aria-label={t.label} aria-current={active ? 'true' : undefined} data-testid={`panel-bottom-${t.id}`} onClick={() => openBottom(t.id)}>
                <Icon name={t.icon} size={13} />
                {t.id === 'subagents' && subagentCount}
                {t.id === 'processes' && processCount}
              </button>
            );
          })}
        </nav>
      )}
      {minimal && (
        <div className="panel-head">
          <span className="panel-head-title">{currentLabel}</span>
          <Button variant={pinned ? 'subtle' : 'ghost'} size="sm" icon={pinned ? 'pinOff' : 'pin'} onClick={() => togglePin('right')} title={pinned ? 'Unpin: fold back to the rail' : 'Pin open'} aria-label={pinned ? 'Unpin side panel' : 'Pin side panel'} aria-pressed={pinned} />
        </div>
      )}
      <div className="panel-section panel-top">
        {!minimal && (
          <div className="panel-tabs">
            {tabs.map((t) => (
              <button key={t.id} type="button" className={`panel-tab ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
                <Icon name={t.icon} size={13} /> {t.label}
                {t.id === 'goal' && session.goal?.status === 'active' && <span className="dot-live" />}
              </button>
            ))}
            <span className="spacer" />
            <Button variant="ghost" size="sm" icon="x" onClick={() => togglePanel(false)} aria-label="Close panel" />
          </div>
        )}
        <div className="panel-body">
          {bot && tab === 'bot-jobs' && <Suspense fallback={<Spinner />}><BotJobsTab bot={bot} /></Suspense>}
          {bot && tab === 'bot-memory' && <Suspense fallback={<Spinner />}><BotMemoryTab bot={bot} /></Suspense>}
          {tab === 'changes' && <ChangesTab session={session} />}
          {tab === 'files' && <FilesTab key={`${session.id}:${session.cwd}`} session={session} />}
          {tab === 'branches' && <BranchesTab session={session} cache={cache} />}
          {tab === 'goal' && <GoalTab session={session} />}
          {tab === 'routines' && routinesBridge && routines && <Suspense fallback={<Spinner />}><RoutinesTab routines={routines} bridge={routinesBridge} /></Suspense>}
          {tab === 'usage' && <Suspense fallback={<Spinner />}><UsageTabPanel session={session} readLimitsOnOpen={readLimitsOnOpen} /></Suspense>}
          {tab === 'terminal' && <Suspense fallback={<Spinner />}><TerminalPanel session={session} /></Suspense>}
        </div>
      </div>
      {!bottomIdle && <SplitResizer />}
      {bottomTabs.length > 0 && <div className="panel-section panel-bottom">
        {!minimal && (
          <div className="panel-tabs">
            {bottomTabs.map((t) => (
              <button key={t.id} type="button" className={`panel-tab ${!bottomIdle && bottomTab === t.id ? 'active' : ''}`} onClick={() => openBottom(t.id)} data-testid={`panel-bottom-${t.id}`}>
                <Icon name={t.icon} size={13} /> {t.label}
                {t.id === 'subagents' && subagentCount}
                {t.id === 'processes' && processCount}
              </button>
            ))}
            <span className="spacer" />
          </div>
        )}
        <div className="panel-body">
          {bottomTab === 'mcp' && opened.includes('mcp') && <Suspense fallback={<Spinner />}><McpTab session={session} /></Suspense>}
          {bottomTab === 'desktop' && opened.includes('desktop') && <Suspense fallback={<Spinner />}><DesktopTab session={session} /></Suspense>}
          {bottomTab === 'subagents' && opened.includes('subagents') && <Suspense fallback={<Spinner />}><SubagentsTab session={session} /></Suspense>}
          {bottomTab === 'knowledge' && opened.includes('knowledge') && <Suspense fallback={<Spinner />}><KnowledgeTab session={session} /></Suspense>}
          {bottomTab === 'processes' && opened.includes('processes') && <Suspense fallback={<Spinner />}><ProcessesTab session={session} /></Suspense>}
        </div>
      </div>}
      <Resizer target="panel" />
    </aside>
  );
}

function ChangesTab({ session }: { session: SessionMeta }) {
  const version = useStore((s) => s.changesVersion);
  const toast = useStore((s) => s.toast);
  const [selection, setSelection] = useState<{ sessionId: string; path: string | null }>({ sessionId: session.id, path: null });
  const selected = selection.sessionId === session.id ? selection.path : null;
  const setSelected = (path: string | null) => setSelection({ sessionId: session.id, path });
  const summaryRead = useGitSummary(session.id, version);
  const diffRead = useGitDiff(session.id, version, selected);
  const summary = summaryRead.data;
  const diff = diffRead.data?.diff ?? '';
  const diffError = diffRead.data?.error;
  const loading = summaryRead.loading || diffRead.loading;
  const [commitMsg, setCommitMsg] = useState('');
  const visit = useRef(0);

  const refresh = (path?: string | null) => {
    summaryRead.refresh();
    diffRead.refresh(path);
  };
  useEffect(() => {
    setSelected(null);
    setCommitMsg('');
    return () => { visit.current++; };
  }, [session.id]);
  useEffect(() => {
    if (summaryRead.error) toast(summaryRead.error.message, 'error');
  }, [summaryRead.error, toast]);
  useEffect(() => {
    if (diffRead.error) toast(diffRead.error.message, 'error');
  }, [diffRead.error, toast]);

  if (summary && !summary.isRepo) return <><OwnReviews session={session} /><GitSetup variant="page" session={session} onChanged={() => refresh()} /></>;
  const files = summary?.files ?? [];
  return (
    <div className="changes">
      <div className="changes-head">
        <span className="muted small">
          {files.length} changed file{files.length === 1 ? '' : 's'}
          {summary?.branch ? ` on ${summary.branch}` : ''}
          {summary?.ahead ? ` · ↑${summary.ahead}` : ''}
          {summary?.behind ? ` ↓${summary.behind}` : ''}
        </span>
        <span className="spacer" />
        <Button variant="ghost" size="sm" icon="refresh" onClick={() => refresh()} title="Refresh" />
        <Button variant="ghost" size="sm" icon="external" onClick={() => void invoke('app:openInEditor', { path: session.cwd, sessionId: session.id })} title="Open in editor" />
      </div>
      {summary && <OwnReviews session={session} />}
      {summary?.error && (
        <div className="callout warn" role="status">
          {summary.error}
        </div>
      )}
      {diffError && diffError !== summary?.error && (
        <div className="callout warn" role="status">
          {diffError}
        </div>
      )}
      {files.length > 0 && (
        <div className="file-list">
          <button type="button" className={`file-row ${selected === null ? 'active' : ''}`} onClick={() => setSelected(null)}>
            <span className="file-status all">Σ</span> <span>All changes</span>
          </button>
          {files.map((f) => (
            <button key={f.path} type="button" className={`file-row ${selected === f.path ? 'active' : ''}`} onClick={() => setSelected(f.path)} title={f.path}>
              <span className={`file-status st-${f.status}`}>{f.status}</span>
              <span className="file-path mono">{f.path}</span>
              <span className="diff-stat small">
                {f.additions !== undefined && <span className="add">+{f.additions}</span>} {f.deletions !== undefined && <span className="del">−{f.deletions}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="changes-diff">
        {loading && !diffRead.data && <Spinner />}
        {!loading && summary && !summary.error && !summaryRead.error && files.length === 0 && <div className="muted pad">Working tree clean.</div>}
        {files.length > 0 && diffRead.data && (
          <DiffView
            diff={diff}
            onRevert={async (p) => {
              const started = visit.current;
              const r = await invoke('git:revert', { sessionId: session.id, path: p });
              if (visit.current !== started) return;
              if (!r.ok) toast(r.error ?? 'Revert failed', 'error');
              else {
                toast(`Reverted ${p}`, 'success');
                setSelected(null);
                refresh(null);
              }
            }}
          />
        )}
      </div>
      {files.length > 0 && (
        <div className="commit-box">
          <input placeholder="Commit message" value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && commitMsg.trim() && void doCommit()} />
          <Button size="sm" variant="primary" disabled={!commitMsg.trim()} onClick={() => void doCommit()}>
            Commit all
          </Button>
        </div>
      )}
    </div>
  );

  async function doCommit() {
    const started = visit.current;
    try {
      const r = await invoke('git:commit', { sessionId: session.id, message: commitMsg.trim() });
      if (visit.current !== started) return;
      toast(r.ok ? 'Committed' : r.output, r.ok ? 'success' : 'error');
      if (r.ok) {
        setCommitMsg('');
        refresh();
      }
    } catch (e) {
      // Keep the typed message so the user can retry after the IPC failure.
      if (visit.current === started) toast(e instanceof Error ? e.message : String(e), 'error');
    }
  }
}

/**
 * The session folder as a browsable list. Files open in the drawer to the left; a transcript
 * folder link opens the list on that folder.
 */
function FilesTab({ session }: { session: SessionMeta }) {
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const toast = useStore((s) => s.toast);
  const reveal = useStore((s) => s.fileReveal);
  const previewing = useStore((s) => {
    const file = s.layout.filePreview;
    return file?.sessionId === session.id ? file.path : undefined;
  });
  /** Keyed by session and folder; discard pending work after leaving this Files tab. */
  const mounted = useRef(true);
  /** StrictMode runs mount effects twice; the same reveal must not be consumed twice. */
  const consumedReveal = useRef<FileReveal | null>(null);

  const navigate = (dir: string) => setPath(dir);
  const openFile = (rel: string) => useStore.getState().revealFile(session.id, rel.replace(/\\/g, '/'), undefined, { exact: true });

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // A transcript folder link asks for one folder; list it, then clear the request so remounting the
  // tab does not jump back to a folder the user has since navigated away from.
  useEffect(() => {
    if (!reveal || reveal.sessionId !== session.id || consumedReveal.current === reveal) return;
    consumedReveal.current = reveal;
    useStore.getState().consumeFileReveal();
    const rel = workspaceRelativePath(session.cwd, reveal.path);
    if (rel !== null) navigate(rel.replace(/\/+$/, ''));
  }, [reveal, session.id]);
  useEffect(() => {
    const sid = session.id;
    let stale = false;
    invoke('fs:list', { sessionId: sid, relPath: path || undefined })
      .then((list) => {
        if (!stale && mounted.current) setEntries(list);
      })
      .catch((e) => {
        if (!stale && mounted.current) toast(invokeErrorMessage(e), 'error');
      });
    return () => {
      stale = true;
    };
  }, [session.id, path]);
  const crumbs = path.split(/[\\/]/).filter(Boolean);
  return (
    <div className="files">
      <div className="crumbs">
        <button type="button" onClick={() => navigate('')}>{session.cwd.split(/[\\/]/).pop()}</button>
        {crumbs.map((c, i) => {
          const to = crumbs.slice(0, i + 1).join('/');
          return (
            <React.Fragment key={to}>
              <span className="muted">/</span>
              <button type="button" onClick={() => navigate(to)}>{c}</button>
            </React.Fragment>
          );
        })}
      </div>
      <div className="file-list">
        {entries.map((e) => {
          const rel = e.path.replace(/\\/g, '/');
          return (
            <button
              key={e.path}
              type="button"
              className={`file-row ${!e.isDir && previewing === rel ? 'active' : ''}`}
              title={e.isDir ? undefined : `Open ${rel} in the file preview`}
              onClick={() => {
                if (e.isDir) navigate(rel);
                else openFile(rel);
              }}
            >
              <Icon name={e.isDir ? 'folder' : 'file'} size={13} />
              <span className="file-path">{e.name}</span>
              {!e.isDir && e.size !== undefined && <span className="muted small">{e.size > 1024 ? `${(e.size / 1024).toFixed(1)} KB` : `${e.size} B`}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function GoalTab({ session }: { session: SessionMeta }) {
  const g = session.goal;
  const [objective, setObjective] = useState(g?.objective ?? '');
  const [maxIter, setMaxIter] = useState(String(g?.maxIterations ?? 25));
  useEffect(() => {
    setObjective(g?.objective ?? '');
    setMaxIter(String(g?.maxIterations ?? 25));
  }, [g?.objective, g?.maxIterations]);
  const act = (action: 'set' | 'pause' | 'resume' | 'clear' | 'complete' | 'update', extra: { objective?: string; autoContinue?: boolean; maxIterations?: number } = {}) => void invoke('sessions:goal', { id: session.id, action, ...extra });
  // The harness owns `/goal` in this session, so there is no app-side goal to drive: show who has it
  // instead of controls that would start a second, competing goal.
  if (session.nativeGoal) return <NativeGoalTab session={session} />;
  return (
    <div className="goal pad">
      <p className="muted small">A goal keeps the session working until the agent proves completion (it must end a reply with <code>GOAL_COMPLETE</code>) or the iteration guard stops it. Modeled on Codex's <code>/goal</code>, available for every harness.</p>
      <Field label="Objective">
        <textarea rows={4} value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="Describe the outcome, not the steps" />
      </Field>
      <div className="row gap12">
        <Field label="Iteration guard">
          <input type="number" min={1} max={500} value={maxIter} onChange={(e) => setMaxIter(e.target.value)} />
        </Field>
        {g && (
          <Field label="Status">
            <div className="row gap6">
              <Badge tone={g.status === 'active' ? 'green' : g.status === 'complete' ? 'blue' : 'amber'}>{g.status}</Badge>
              <span className="muted small">{g.iterations}/{g.maxIterations} continuations</span>
            </div>
          </Field>
        )}
      </div>
      {g && <Toggle checked={g.autoContinue} onChange={(v) => act('update', { autoContinue: v })} label="Auto-continue after each turn" />}
      <div className="row gap8 wrap">
        <Button variant="primary" icon="target" disabled={!objective.trim()} onClick={() => act('set', { objective, maxIterations: Number(maxIter) || 25 })}>
          {g ? 'Restart goal' : 'Set goal'}
        </Button>
        {g?.status === 'active' && <Button icon="pause" onClick={() => act('pause')}>Pause</Button>}
        {g?.status === 'paused' && <Button icon="play" onClick={() => act('resume')}>Resume</Button>}
        {g && g.status !== 'complete' && <Button icon="check" onClick={() => act('complete')}>Mark complete</Button>}
        {g && <Button variant="ghost" icon="trash" onClick={() => act('clear')}>Clear</Button>}
      </div>
    </div>
  );
}

/**
 * The Goal panel for a session whose harness answers `/goal` itself. The harness keeps its goal state
 * to itself, so the panel shows what the app does own: the goal commands this session sent, read back
 * out of the transcript (the creation kickoff and every composer send both land there as a user item),
 * and the harness's own answer to the latest one. No controls — the app runs no goal here.
 */
function NativeGoalTab({ session }: { session: SessionMeta }) {
  const command = session.nativeGoal as string;
  const { items, complete: loaded, error } = useWholeTranscript(session.id);
  // The transcript arrives on an async load, so on first paint it is empty for a session that does
  // have goal commands. Claiming "none sent yet" then would state something the panel cannot know.
  const sent = useMemo(() => nativeGoalCommands(items, command), [items, command]);
  const latest = sent[sent.length - 1];
  const at = useMemo(() => (latest ? items.findIndex((i) => i.id === latest.id) : -1), [items, latest]);
  // Everything the agent has said since the command, as the goal loop works through it.
  const replies = useMemo(() => (at < 0 ? 0 : items.slice(at + 1).filter((i) => i.kind === 'assistant').length), [items, at]);
  // The harness states its goal — status, budget, what it will do next — in the conversation, so its
  // answer to the command is the one place that state reaches the app. Quote the run of messages
  // before the user speaks again; never parse another tool's prose for a status of our own.
  const reply = useMemo(() => {
    if (at < 0) return null;
    for (let i = at + 1; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'user') break;
      if (item.kind === 'assistant' && item.text.trim()) return item.text.trim();
    }
    return null;
  }, [items, at]);
  const busy = session.status === 'running' || session.status === 'awaiting' || session.status === 'starting';
  const line = (c: { command: string; argument: string }) => `${c.command}${c.argument ? ` ${c.argument}` : ''}`;
  return (
    <div className="goal pad">
      <p className="muted small">
        <code>/{command}</code> belongs to {HARNESS_BY_ID[session.config.harness].name} in this session. Typing it in the composer sends the command straight to the harness, which keeps its own goal state — the app's goal engine stays out of the way.
      </p>
      {error && <p className="muted small" role="alert">Earlier messages could not be read, so an older command may be missing here.</p>}
      {!loaded ? (
        <Spinner />
      ) : !latest ? (
        <p className="muted small">
          No <code>/{command}</code> command sent in this session yet.
        </p>
      ) : (
        <>
          <Field label="Current goal">
            <div className="mono">{line(latest)}</div>
          </Field>
          <p className="muted small">
            Sent {relTime(latest.ts)} · {replies} agent {replies === 1 ? 'reply' : 'replies'} since{busy ? ' · working on it now' : ''}
          </p>
          {reply && (
            <div className="callout" title={reply}>
              {clamp(reply, 400)}
            </div>
          )}
          {sent.length > 1 && (
            <>
              <div className="muted small">Earlier</div>
              {sent
                .slice(0, -1)
                .reverse()
                .map((c) => (
                  <div key={c.id} className="row gap8">
                    <span className="file-path mono" title={line(c)}>
                      {line(c)}
                    </span>
                    <span className="muted small">{relTime(c.ts)}</span>
                  </div>
                ))}
            </>
          )}
        </>
      )}
      <p className="muted small">Turn off <strong>Prefer a harness's own /goal</strong> under Settings → Goal defaults to give the command back to the app.</p>
    </div>
  );
}

/** Subscribes the Usage dashboard to the live transcript; the dashboard itself stays a pure view. */
function UsageTabPanel({ session, readLimitsOnOpen }: { session: SessionMeta; readLimitsOnOpen: boolean }) {
  const { items, complete, error } = useWholeTranscript(session.id);
  return (
    <>
      {!complete && <p className="muted small pad" role="status"><Spinner size={12} /> Counting the whole conversation…</p>}
      {error && <p className="muted small pad" role="alert">Earlier messages could not be read, so turns, tools and errors only cover the newest part.</p>}
      <SessionUsage session={session} items={items} readLimitsOnOpen={readLimitsOnOpen} />
    </>
  );
}
