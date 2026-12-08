/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RightPanel } from '../src/renderer/src/components/RightPanel';
import { ConfirmHost } from '../src/renderer/src/components/ui';
import { Sidebar } from '../src/renderer/src/components/Sidebar';
import { useStore } from '../src/renderer/src/store';
import { connectRoutines, useRoutines } from '../src/renderer/src/store/routines';
import type { RoutinesBridge, RoutineSummary } from '../src/shared/routines';
import type { SessionMeta } from '../src/shared/types';

const session: SessionMeta = {
  id: 's1', title: 'Notes', createdAt: 1, updatedAt: 2,
  config: { harness: 'native', projectRoot: '/project', permissionMode: 'ask' },
  cwd: '/project', status: 'idle', harnessRef: {},
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
};

afterEach(() => {
  cleanup();
  disconnect?.();
  useRoutines.setState({ bySession: new Map(), status: 'loading' });
  useStore.setState(useStore.getInitialState());
  vi.unstubAllGlobals();
});

let disconnect: (() => void) | undefined;
const routine: RoutineSummary = {
  id: 'r1', sessionId: session.id, name: 'Review notes', kind: 'every', spec: '15m',
  createdAt: 0, nextRunAt: 900_000, paused: false, pending: false, runs: 2,
  lastOutcome: { at: 1, result: 'skipped-blocked', detail: 'Awaiting approval' }
};

function fixture(initial: RoutineSummary[]) {
  let push: (routines: RoutineSummary[]) => void = () => { throw new Error('No routines listener'); };
  const bridge = {
    listAll: vi.fn().mockResolvedValue(initial), list: vi.fn(),
    onChanged: vi.fn((listener: typeof push) => { push = listener; return vi.fn(); }),
    pause: vi.fn().mockResolvedValue({ ...routine, paused: true }),
    resume: vi.fn().mockResolvedValue(routine), remove: vi.fn().mockResolvedValue(undefined)
  } satisfies RoutinesBridge;
  vi.stubGlobal('routines', bridge);
  return { bridge, publish: (snapshot: RoutineSummary[]) => push(snapshot) };
}

it('shows the Routines tab only when this session has at least one Routine, even if paused', async () => {
  const { bridge, publish } = fixture([{ ...routine, sessionId: 'other' }]);
  disconnect = connectRoutines(bridge);
  useStore.setState({ activeId: session.id, panelTab: 'goal' });
  render(<RightPanel session={session} />);
  await act(async () => {});
  expect(screen.queryByRole('button', { name: 'Routines' })).toBeNull();
  act(() => publish([{ ...routine, paused: true }]));
  fireEvent.click(screen.getByRole('button', { name: 'Routines' }));
  // The tab body is its own chunk, so it arrives after the click.
  expect(await screen.findByRole('button', { name: 'Resume' })).toBeTruthy();
});

it('lists only this session’s Routines and dispatches controls by id', async () => {
  const daily = { ...routine, id: 'r2', name: 'Daily check', kind: 'at', spec: '09:00', paused: true, lastOutcome: undefined } as const;
  const once = { ...routine, id: 'r3', name: 'One-time reminder', kind: 'in', spec: '45m', nextRunAt: 2_700_000, runs: 0, lastOutcome: undefined } as const;
  const other = { ...routine, id: 'r4', sessionId: 'other', name: 'Other session' };
  const { bridge } = fixture([routine, daily, once, other]);
  disconnect = connectRoutines(bridge);
  useStore.setState({ activeId: session.id });
  render(<><RightPanel session={session} /><ConfirmHost /></>);
  fireEvent.click(await screen.findByRole('button', { name: 'Routines' }));
  const list = within(await screen.findByRole('list', { name: 'Session Routines' }));
  expect(list.getAllByRole('listitem')).toHaveLength(3);
  expect(list.getByText('every 15m · Runs: 2')).toBeTruthy();
  expect(list.getByText(/daily 09:00/)).toBeTruthy();
  const oneShot = within(list.getByText('One-time reminder').closest('li') as HTMLElement);
  expect(oneShot.getByText('Once · Runs: 0')).toBeTruthy();
  expect(oneShot.getByText(/Next fire:/).querySelector('time')?.dateTime).toBe('1970-01-01T00:45:00.000Z');
  expect(list.getByText(/Last outcome: Skipped.*Awaiting approval/)).toBeTruthy();
  expect(list.queryByText('Other session')).toBeNull();
  const recurring = within(list.getByText('Review notes').closest('li') as HTMLElement);
  const paused = within(list.getByText('Daily check').closest('li') as HTMLElement);
  expect(recurring.getByText(/Next fire:/).querySelector('time')?.dateTime).toBe('1970-01-01T00:15:00.000Z');
  await act(async () => fireEvent.click(recurring.getByRole('button', { name: 'Pause' })));
  await act(async () => fireEvent.click(paused.getByRole('button', { name: 'Resume' })));
  expect(bridge.pause).toHaveBeenCalledExactlyOnceWith('s1', 'r1');
  expect(bridge.resume).toHaveBeenCalledExactlyOnceWith('s1', 'r2');
  fireEvent.click(recurring.getByRole('button', { name: 'Remove' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Remove Routine?' }));
  expect(bridge.remove).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'Cancel' })));
  expect(bridge.remove).not.toHaveBeenCalled();
  fireEvent.click(recurring.getByRole('button', { name: 'Remove' }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove Routine' })));
  expect(bridge.remove).toHaveBeenCalledExactlyOnceWith('s1', 'r1');
  expect(bridge.listAll).toHaveBeenCalledTimes(1);
});

it('falls back to Changes when the last Routine is removed, even with the panel closed', async () => {
  const { bridge, publish } = fixture([routine]);
  disconnect = connectRoutines(bridge);
  useStore.setState({ activeId: session.id });
  const view = render(<RightPanel session={session} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Routines' }));
  expect(await screen.findByRole('list', { name: 'Session Routines' })).toBeTruthy();
  view.unmount();
  useStore.getState().togglePanel(false);
  act(() => publish([]));
  expect(useStore.getState().panelTab).toBe('changes');
  expect(useStore.getState().panelOpen).toBe(false);
  useStore.getState().setPanelTab('routines');
  expect(useStore.getState().panelTab).toBe('changes');
});

it('falls back to Changes when switching to a session without Routines', async () => {
  const other = { ...session, id: 'other' };
  const { bridge } = fixture([routine]);
  disconnect = connectRoutines(bridge);
  useStore.setState({ activeId: session.id });
  const view = render(<RightPanel session={session} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Routines' }));
  act(() => useStore.setState({ activeId: other.id }));
  view.rerender(<RightPanel session={other} />);
  expect(useStore.getState().panelTab).toBe('changes');
  expect(screen.queryByRole('list', { name: 'Session Routines' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Changes' }).classList.contains('active')).toBe(true);
});

it('opens the session’s Routines tab from the clock alongside the activity badge', async () => {
  const { bridge, publish } = fixture([routine]);
  disconnect = connectRoutines(bridge);
  useStore.setState({ panelOpen: false, loaded: { [session.id]: true }, sessions: [{ ...session, ongoing: [{ id: 'task', kind: 'task', label: 'Review', startedAt: 1 }] }] });
  const view = render(<Sidebar />);
  const row = within(await view.findByTestId('session-row'));
  fireEvent.click(await row.findByRole('button', { name: 'Open routines' }));
  expect(useStore.getState()).toMatchObject({ activeId: session.id, panelOpen: true, panelTab: 'routines', panelFocus: 'top' });
  expect(row.getByTestId('session-ongoing-status').textContent).toBe('1 task');
  act(() => publish([{ ...routine, paused: true }, { ...routine, id: 'r2', sessionId: 'other' }]));
  expect(row.queryByRole('button', { name: 'Open routines' })).toBeNull();
  act(() => publish([routine]));
  expect(row.getByRole('button', { name: 'Open routines' })).toBeTruthy();
  act(() => publish([]));
  expect(row.queryByRole('button', { name: 'Open routines' })).toBeNull();
  expect(row.getByTestId('session-ongoing-status')).toBeTruthy();
});
