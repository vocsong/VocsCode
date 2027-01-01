/** Fewer repeated checks and their cost, as the window shows them. All numbers are made up. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectCosts as Costs, Spread } from '../src/shared/check-costs';

const { invoke } = vi.hoisted(() => {
  const invoke = vi.fn(async (_channel: string, _request?: unknown): Promise<unknown> => ({ message: 'ok' }));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { invoke };
});

import { ProjectCosts } from '../src/renderer/src/components/bots/ProjectCosts';
import { CheckUses, TuningGroup } from '../src/renderer/src/components/bots/Tuning';
import { useBots } from '../src/renderer/src/store/bots';

beforeEach(() => { invoke.mockClear(); useBots.setState({ tuning: undefined, loaded: true }); });
afterEach(cleanup);

it('has both switches off, switches each on its own, and says that neither settles a merge', async () => {
  render(<TuningGroup />);
  const [reuse, limits] = screen.getAllByRole<HTMLInputElement>('checkbox');
  expect([reuse!.checked, limits!.checked]).toEqual([false, false]);
  expect(screen.getByText(/A merge still needs a run of its own commit\./)).toBeDefined();
  await act(async () => { fireEvent.click(reuse!); });
  expect(invoke).toHaveBeenLastCalledWith('bots:tuning', { reuse: true });
  act(() => useBots.setState({ tuning: { reuse: true, limits: true } }));
  expect([reuse!.checked, limits!.checked]).toEqual([true, true]);
  await act(async () => { fireEvent.click(limits!); });
  expect(invoke).toHaveBeenLastCalledWith('bots:tuning', { limits: false });
});

it('says for each check what became of it, and for a reused one from which commit and when', () => {
  render(<CheckUses uses={[
    { check: 'static.lint', use: 'reused', why: 'The same.', from: { head: 'abcdef1234567890', at: Date.now() - 2 * 60 * 60_000 } }, { check: 'offline.unit', use: 'again', why: 'Files of the project have changed since.' },
    { check: 'static.types', use: 'ran', why: 'It ran for this commit.' }, { check: 'offline.rust', use: 'left-out', why: 'No rule asks for it for these files.' }
  ]} />);
  expect(screen.getByTestId('check-uses').querySelector('summary')!.textContent).toBe('Which checks have to run: 1 to run, 1 reused, 1 ran, 1 left out');
  const items = screen.getAllByRole('listitem', { hidden: true }).map(({ textContent }) => textContent);
  expect(items[0]).toBe('offline.unitHas to runFiles of the project have changed since.');
  expect(items[1]).toMatch(/^static\.lintReused from commit abcdef12, run 2h ago/);
  expect(screen.getByText(/A reused result doesn’t count for the merge/)).toBeDefined();
});

const times = (over: Partial<Spread> = {}): Spread => ({ median: 60_000, p95: 120_000, total: 600_000, sample: 20, unknown: 0, ...over });
const none: Spread = { median: null, p95: null, total: 0, sample: 0, unknown: 0 };
const costs = (): Costs => ({
  at: 1, reviews: { sessions: 3, waiting: times({ p95: null, sample: 3 }), running: times({ p95: null, sample: 2, unknown: 1 }), total: times({ p95: null, sample: 3 }), tokens: { total: 12_000, sample: 2, unknown: 1 }, usd: { total: 0, sample: 0, unknown: 3 } },
  checks: { reports: 20, since: 1, runs: times(), checks: [{ check: 'offline.unit', running: times() }], repeated: { runs: 2, ms: 120_000 }, unreadable: 1, older: 0 }
});

const unfold = async () => {
  render(<ProjectCosts root="C:/made-up" />);
  const part = screen.getByTestId<HTMLDetailsElement>('project-costs');
  await act(async () => { part.open = true; fireEvent(part, new Event('toggle')); });
};

it('reads nothing until it is unfolded', async () => {
  render(<ProjectCosts root="C:/made-up" />);
  await act(async () => undefined);
  expect(invoke).not.toHaveBeenCalled();
});

it('shows what was recorded, and calls the rest unknown or too few', async () => {
  invoke.mockResolvedValueOnce(costs());
  await unfold();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('bots:projectCosts', { root: 'C:/made-up' });
  const reviews = screen.getByRole('region', { name: 'Reviews' });
  expect(reviews.textContent).toContain('Tokens12k, and 1 session unknown');
  expect(reviews.textContent).toContain('Model costUnknown');
  expect(within(reviews).getByRole('row', { name: /^Working/ }).textContent).toBe('Working1m 0sToo few10m 0s2, 1 unknown');
  const checks = screen.getByRole('region', { name: 'Checks' });
  expect(within(checks).getByRole('row', { name: /^offline\.unit/ }).textContent).toBe('offline.unit1m 0s2m 0s10m 0s20');
  expect(checks.textContent).toContain('Ran again on the same2 runs, 2m 0s');
  expect(checks.textContent).toContain('1 report could not be read and is not counted.');
  expect(screen.getByText(/Not known here: how long checks waited, and minutes on GitHub’s runners/)).toBeDefined();
});

it('says that there is nothing yet, and that it could not be read, without a zero', async () => {
  const empty = costs();
  invoke.mockResolvedValueOnce({ ...empty, reviews: { ...empty.reviews, sessions: 0 }, checks: { ...empty.checks, reports: 0, since: null, runs: none, checks: [], unreadable: 0 } });
  await unfold();
  expect(screen.getByText('No review of this project is over yet.')).toBeDefined();
  expect(screen.getByText('No check report of this project is on file.')).toBeDefined();
  expect(screen.queryByRole('table')).toBeNull();
  cleanup();
  invoke.mockRejectedValueOnce(new Error('Disk gone'));
  await unfold();
  expect(screen.getByRole('alert').textContent).toMatch(/^Unknown: it could not be read\. .*Disk gone/);
});
