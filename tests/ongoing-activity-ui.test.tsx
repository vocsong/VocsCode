/** @vitest-environment jsdom */
/** UI tests for ongoing background activity across Transcript, Composer, Header, Sidebar, RightPanel, and Web shell. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn().mockResolvedValue({ ok: true, ended: 1, failed: [] });
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32',
  invoke: invokeMock,
  on: vi.fn().mockReturnValue(() => undefined)
};

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { OngoingActivityStrip } from '../src/renderer/src/components/OngoingActivityStrip';
import { Composer } from '../src/renderer/src/components/Composer';
import { Header } from '../src/renderer/src/components/Header';
import { RightPanel } from '../src/renderer/src/components/RightPanel';
import { Sidebar } from '../src/renderer/src/components/Sidebar';
import { useStore } from '../src/renderer/src/store';
import type { SessionMeta } from '../src/shared/types';

const NOW = 1_700_000_000_000;

function makeSession(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    title: 'PR 636',
    createdAt: NOW - 60_000,
    updatedAt: NOW,
    config: { harness: 'pi', projectRoot: 'G:/proj', permissionMode: 'auto' },
    cwd: 'G:/proj',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
    ...patch
  };
}

beforeEach(() => {
  invokeMock.mockClear();
  invokeMock.mockResolvedValue({ ok: true, ended: 1, failed: [] });
  useStore.setState({
    sessions: [makeSession()],
    activeId: 's1',
    settings: { folders: ['G:/proj'], sidebarWidth: 280, panelWidth: 420, providers: [] } as never,
    processSummary: null,
    panelBottomOpened: [],
    panelBottomTab: 'mcp',
    subagentReveal: null,
    toasts: []
  });
});

afterEach(cleanup);

describe('OngoingActivityStrip', () => {
  it('renders a single background subagent when parent turn is idle, with Inspect and Stop actions', async () => {
    const session = makeSession({
      status: 'idle',
      ongoing: [{ id: 'subagent:r1', kind: 'subagent', agent: 'Explore', runId: 'r1', label: 'Wait on CI baseline', startedAt: Date.now() - 12_000, toolUses: 5, turns: 2, canStop: true }]
    });
    render(<OngoingActivityStrip session={session} />);
    const strip = screen.getByTestId('ongoing-autonomous');
    expect(strip.textContent).toContain('Background Explore running');
    expect(strip.textContent).toContain('Wait on CI baseline');
    expect(strip.textContent).toContain('Will report back');

    fireEvent.click(screen.getByTestId('ongoing-inspect'));
    expect(useStore.getState().subagentReveal).toEqual({ sessionId: 's1', runId: 'r1' });

    await act(async () => {
      fireEvent.click(screen.getByTestId('ongoing-stop'));
    });
    expect(invokeMock).toHaveBeenCalledWith('subagents:stop', { id: 's1', runId: 'r1' });
  });

  it('shows the live Pi builder watch when there is no OS process summary', () => {
    const session = makeSession({
      ongoing: [{ id: 'vocs-builder-watch:1', kind: 'task', label: 'Watching builder run baseline', startedAt: NOW }]
    });
    const { rerender } = render(<OngoingActivityStrip session={session} />);
    expect(screen.getByTestId('ongoing-autonomous').textContent).toContain('Watching builder run baseline');
    expect(screen.queryByTestId('ongoing-processes')).toBeNull();
    expect(screen.queryByTestId('ongoing-stop')).toBeNull();
    rerender(<OngoingActivityStrip session={makeSession()} />);
    expect(screen.queryByTestId('ongoing-autonomous')).toBeNull();
  });

  it('renders multiple ongoing items in a collapsible list (subagent + hook + command)', () => {
    const session = makeSession({
      status: 'idle',
      ongoing: [
        { id: 'subagent:r1', kind: 'subagent', agent: 'Explore', runId: 'r1', label: 'Check tests', startedAt: Date.now() - 5_000 },
        { id: 'hook:h1', kind: 'hook', label: 'verify-lint', detail: 'Stop', startedAt: Date.now() - 2_000 }
      ]
    });
    render(<OngoingActivityStrip session={session} />);
    expect(screen.getByTestId('ongoing-toggle').textContent).toContain('1 subagent, 1 hook running in background');
    expect(screen.getAllByTestId('ongoing-item')).toHaveLength(2);
    fireEvent.click(screen.getByTestId('ongoing-toggle'));
    expect(screen.queryAllByTestId('ongoing-item')).toHaveLength(0);
  });

  it('counts the seconds of each row without drawing the strip again', () => {
    vi.useFakeTimers({ now: NOW });
    try {
      useStore.setState({ processSummary: { count: 1, orphaned: 0, bySession: { s1: [{ pid: 1, startedAt: NOW - 9_000, name: 'node.exe', label: 'vite' }] } } });
      const labels = vi.fn(() => 'Check tests');
      const first = { id: 'a', kind: 'subagent' as const, get label() { return labels(); }, turns: 2, startedAt: NOW - 500 };
      const view = render(<OngoingActivityStrip session={makeSession({ ongoing: [first] })} />);
      const metas = () => [...view.container.querySelectorAll('.ongoing-meta')].map((el) => el.textContent);
      expect(metas()).toEqual(['2 turns', '9.0s']);
      labels.mockClear();
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(metas()).toEqual(['2 turns · 10.5s', '19.0s']);
      expect(labels).not.toHaveBeenCalled();
      // Several rows: the head counts from the oldest, and unknown starts say nothing.
      view.rerender(<OngoingActivityStrip session={makeSession({ ongoing: [{ ...first, label: 'x' }, { id: 'b', kind: 'hook', label: 'lint', startedAt: 0 }] })} />);
      expect(metas()).toEqual(['10.5s', '2 turns · 10.5s', '19.0s']);
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('shows inline PID, hides foreground harness children while running, surfaces detached/terminal processes immediately, and supports Processes/End actions', async () => {
    useStore.setState({
      processSummary: {
        count: 3,
        orphaned: 1,
        bySession: {
          s1: [
            { pid: 4100, startedAt: NOW - 15_000, name: 'vitest.exe', label: 'vitest run' },
            { pid: 4242, startedAt: NOW - 30_000, name: 'node.exe', label: 'npm run dev', detached: true }
          ]
        }
      }
    });
    const runningSession = makeSession({ status: 'running' });
    const { rerender } = render(<OngoingActivityStrip session={runningSession} />);
    // While parent turn is running: detached process still shows (with PID), non-detached child stays hidden.
    const runningProcStrip = screen.getByTestId('ongoing-processes');
    expect(runningProcStrip.textContent).toContain('npm run dev');
    expect(runningProcStrip.textContent).toContain('PID 4242');
    expect(runningProcStrip.textContent).toContain('detached');
    expect(runningProcStrip.textContent).not.toContain('vitest run');

    // Once parent turn is idle: both processes surface with inline PIDs on expansion.
    rerender(<OngoingActivityStrip session={makeSession({ status: 'idle' })} />);
    expect(screen.getByTestId('ongoing-processes').textContent).toContain('2 background processes running');
    fireEvent.click(screen.getByTestId('ongoing-processes-toggle'));
    const rows = screen.getAllByTestId('ongoing-process-item');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('PID 4100');
    expect(rows[1]!.textContent).toContain('PID 4242');

    fireEvent.click(screen.getByTestId('ongoing-open-processes'));
    expect(useStore.getState().panelBottomTab).toBe('processes');

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('ongoing-end-process')[1]!);
    });
    expect(invokeMock).toHaveBeenCalledWith('processes:end', { targets: [{ pid: 4242, startedAt: NOW - 30_000 }] });
  });
});

describe('Sidebar, Header, Composer, RightPanel, and Web shell ongoing indicators', () => {
  it('surfaces ongoing subagent in Sidebar row, top running badge, Header status dot, Composer placeholder, and Subagents tab badge', () => {
    const session = makeSession({
      status: 'idle',
      ongoing: [{ id: 'subagent:r1', kind: 'subagent', agent: 'Explore', runId: 'r1', label: 'Check CI', startedAt: NOW - 5_000 }]
    });
    useStore.setState({
      sessions: [session],
      processSummary: {
        count: 2,
        orphaned: 0,
        bySession: { s1: [{ pid: 777, startedAt: NOW - 10_000, name: 'node.exe', label: 'vite' }] }
      }
    });

    const { container } = render(
      <>
        <Sidebar />
        <Header session={session} />
        <Composer session={session} />
        <RightPanel session={session} />
      </>
    );

    // Sidebar top activity badge counts idle-with-ongoing as running, row carries data-ongoing="true" and pill.
    expect(container.querySelector('.sidebar-status')?.textContent).toContain('1 running');
    const row = screen.getByTestId('session-row');
    expect(row.getAttribute('data-ongoing')).toBe('true');
    expect(within(row).getByTestId('session-ongoing-status').textContent).toBe('1 subagent');

    // Header keeps only the ongoing status dot: the strip above the composer already lists the
    // background tasks and processes, so the header does not repeat them as pills.
    expect(container.querySelector('header.header .status-dot')?.className).toContain('ongoing');
    expect(screen.queryByTestId('header-ongoing')).toBeNull();
    expect(screen.queryByTestId('header-processes')).toBeNull();

    // Composer keeps Send enabled with a background-work placeholder hint.
    const textarea = container.querySelector('.composer textarea') as HTMLTextAreaElement;
    expect(textarea.placeholder).toContain('Background work running');

    // RightPanel badges both Subagents (live running count) and Processes (active session process count).
    expect(screen.getByTestId('subagents-running-count').textContent).toBe('1');
    expect(screen.getByTestId('processes-session-count').textContent).toBe('1');
  });

  it('shows attributed Builder activity on a merged row without a process summary', () => {
    const session = makeSession({ status: 'merged', ongoing: [
      { id: 'builder:run/b1', kind: 'builder', label: 'S3 · builder/activity', detail: 'stalled', startedAt: NOW - 1000 }
    ] });
    useStore.setState({ sessions: [session] });
    render(<><Sidebar /><OngoingActivityStrip session={session} /></>);
    expect(within(screen.getByTestId('session-row')).getByTestId('session-ongoing-status').textContent).toBe('1 builder');
    expect(screen.getByText('Builder stalled')).toBeTruthy();
    expect(screen.getByText('S3 · builder/activity')).toBeTruthy();
    expect(screen.getByText(/stalled · /)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Inspect|Stop/ })).toBeNull();
  });

  it('shows a Builder only once when its supervisor is also attributed on Windows', () => {
    const session = makeSession({ status: 'merged', ongoing: [
      { id: 'builder:run/b1', kind: 'builder', label: 'S3 · builder/activity', detail: 'running', startedAt: NOW - 1000 }
    ] });
    useStore.setState({ processSummary: { count: 1, orphaned: 0, bySession: { s1: [
      { pid: 123, startedAt: NOW - 1000, name: 'node.exe', label: 'builders.mjs _supervise', command: 'node /x/vcore/scripts/builders.mjs _supervise', detached: true }
    ] } } });
    render(<OngoingActivityStrip session={session} />);
    expect(screen.getByText('S3 · builder/activity')).toBeTruthy();
    expect(screen.queryByTestId('ongoing-processes')).toBeNull();
  });

  it('lets live background work replace a parked git label in the Sidebar row', () => {
    // A lead whose earlier PR merged goes on to watch a builder: the row must not read MERGED.
    useStore.setState({
      sessions: [makeSession({
        status: 'merged',
        ongoing: [{ id: 'task:t1', kind: 'task', label: 'Watch the builder until it changes state', detail: 'local_bash', startedAt: NOW - 5_000 }]
      })]
    });
    const { unmount } = render(<Sidebar />);
    const pill = within(screen.getByTestId('session-row')).getByTestId('session-ongoing-status');
    expect(pill.textContent).toBe('1 task');
    expect(pill.title).toContain('Watch the builder until it changes state');
    unmount();
  });

  it('names a detached builder supervisor even when the watcher task is gone', () => {
    for (const status of ['merged', 'pr', 'stopped', 'idle'] as const) {
      useStore.setState({
        sessions: [makeSession({ status })],
        processSummary: {
          count: 1,
          orphaned: 0,
          bySession: { s1: [{ pid: 98464, startedAt: NOW - 60_000, name: 'node.exe', label: 'builders.mjs _supervise', command: 'node "C:\\skills\\vcore\\scripts\\builders.mjs" _supervise --status x.json', detached: true }] }
        }
      });
      const { container, unmount } = render(<Sidebar />);
      const row = screen.getByTestId('session-row');
      expect(within(row).getByTestId('session-ongoing-status').textContent, status).toBe('1 builder');
      expect(row.getAttribute('data-ongoing'), status).toBe('true');
      // The header counter agrees with the row.
      expect(container.querySelector('.sidebar-status')?.textContent, status).toContain('1 running');
      unmount();
    }
  });

  it('marks the Header dot and Composer hint live for a builder-only merged session', () => {
    // A Pi lead watches through its builder_watch tool, so the builder process is the only signal.
    const session = makeSession({ status: 'merged' });
    useStore.setState({
      sessions: [session],
      processSummary: { count: 1, orphaned: 0, bySession: { s1: [{ pid: 98464, startedAt: NOW - 60_000, name: 'node.exe', label: 'builders.mjs _supervise', command: 'node /home/me/.pi/skills/vcore/scripts/builders.mjs _supervise --status b1.json', detached: true }] } }
    });
    const { container } = render(<><Header session={session} /><Composer session={session} /></>);
    expect(container.querySelector('header.header .status-dot')?.className).toContain('ongoing');
    expect((container.querySelector('.composer textarea') as HTMLTextAreaElement).placeholder).toContain('Background work running');
  });

  it('keeps the Header error dot even while a builder or harness task runs', () => {
    const session = makeSession({ status: 'error', ongoing: [{ id: 'task:t', kind: 'task', label: 'Watch', detail: 'local_bash', startedAt: NOW - 1_000 }] });
    useStore.setState({
      sessions: [session],
      processSummary: { count: 1, orphaned: 0, bySession: { s1: [{ pid: 98464, startedAt: NOW - 60_000, name: 'node.exe', label: 'builders.mjs _supervise', command: 'node /x/vcore/scripts/builders.mjs _supervise', detached: true }] } }
    });
    const { container } = render(<Header session={session} />);
    const dot = container.querySelector('header.header .status-dot')!;
    expect(dot.className).toContain('status-error');
    expect(dot.className).not.toContain('ongoing');
  });

  it('leaves a parked label alone beside a plain lingering process', () => {
    // A dev server left running is listed in the strip, not on the row: it isn't agent work.
    const procs = { count: 1, orphaned: 0, bySession: { s1: [{ pid: 777, startedAt: NOW - 10_000, name: 'node.exe', label: 'vite' }] } };
    useStore.setState({ sessions: [makeSession({ status: 'merged' })], processSummary: procs });
    render(<Sidebar />);
    const row = screen.getByTestId('session-row');
    expect(within(row).queryByTestId('session-ongoing-status')).toBeNull();
    expect(row.getAttribute('data-ongoing')).toBeNull();
    expect(row.querySelector('.session-status')?.textContent).toBe('Merged');
  });

  it('never repeats background processes as a Header pill', () => {
    const running = makeSession({ status: 'running' });
    useStore.setState({
      sessions: [running],
      processSummary: {
        count: 1,
        orphaned: 0,
        bySession: { s1: [{ pid: 888, startedAt: NOW - 5_000, name: 'node.exe', label: 'vite', detached: true }] }
      }
    });
    render(<Header session={running} />);
    expect(screen.queryByTestId('header-processes')).toBeNull();
  });
});
