/** The switches of automatic reviews in the window: what is shown before a yes, and that a no needs no dialog. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Bot, BotJob } from '../src/shared/bots';
import type { AutoQuote, AutoView } from '../src/shared/review-auto';

const { answers, invoke } = vi.hoisted(() => {
  const answers: Record<string, (request: any) => unknown> = {};
  const invoke = vi.fn(async (channel: string, request?: unknown) => answers[channel]?.(request));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { answers, invoke };
});

import { AutoReviews } from '../src/renderer/src/components/bots/AutoReview';
import { JobCard } from '../src/renderer/src/components/bots/BotCards';
import { ConfirmHost } from '../src/renderer/src/components/ui';
import { useStore } from '../src/renderer/src/store';
import { useBots } from '../src/renderer/src/store/bots';

const ROOT = 'C:/work/app';
const bot = { id: 'dev', name: 'Desktop Dev', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'suggest', hours: { from: 8, to: 20 }, createdAt: 1, updatedAt: 1, chatSessionId: null, memory: [] } as Bot;
const job = { id: 'job_aaaaaa', botId: 'dev', title: 'Stop the flicker', brief: 'x', projectRoot: ROOT, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} } as BotJob;
const quote: AutoQuote = { scope: 'project', key: ROOT, agreement: 'b'.repeat(64), runs: [
  { bots: ['Desktop Dev', 'Site Keeper'], harness: 'claude', model: { provider: 'anthropic', model: 'claude-opus-5-6' }, effort: 'high', sendsTo: 'Anthropic through the proxy proxy.example:8080' },
  { bots: ['Helper'], harness: 'antigravity', sendsTo: '', held: 'Waiting for a supported review session. Not reviewed.' }
] };
const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(([, request]) => request);
const show = (autoReviews?: AutoView) => useBots.setState({ bots: [bot], jobs: [job], reviews: undefined, autoReviews, reviewProblem: undefined, loaded: true } as never);
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

beforeEach(() => {
  invoke.mockClear();
  answers['bots:auto'] = () => ({ message: 'ok' });
  answers['bots:autoQuote'] = () => quote;
  useStore.setState({ sessions: [], toasts: [], settings: { folders: [ROOT], providers: [], defaultModelByHarness: {} } } as never);
  show();
});
afterEach(async () => { await act(async () => { cleanup(); }); });

it('shows everything the user agrees to before a project is switched on, and switches repair on only when ticked', async () => {
  render(<><AutoReviews roots={[ROOT]} bot={bot} /><ConfirmHost /></>);
  const pick = (value: string) => act(async () => { fireEvent.change(screen.getByLabelText('Automatic reviews in app'), { target: { value } }); });
  await pick('review');
  const text = screen.getByTestId('auto-terms').textContent!;
  for (const part of ['Up to 5 extra sessions per job, 9 at most', 'Desktop Dev, Site Keeper: Claude Agent SDK', 'claude-opus-5-6', 'high effort', 'Code and task go to Anthropic through the proxy proxy.example:8080', 'Helper: not reviewed. Waiting for a supported', 'How much isn’t known beforehand', 'wait until you agree again', 'no permission to merge', 'you are asked before a merge', 'independent verification stay open', 'criteria you confirmed']) expect(text).toContain(part);
  // The rest is one click away, and none of what matters most is in there.
  const more = screen.getByText('More details').closest('details')!;
  expect(more.open).toBe(false);
  for (const part of ['extra sessions', 'proxy.example', 'claude-opus', 'API bill', 'never merges']) expect(more.textContent).not.toContain(part);
  expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
  await click('Cancel');
  expect(calls('bots:auto')).toEqual([]);
  await pick('review');
  await click('Switch on');
  expect(calls('bots:auto')).toEqual([{ scope: 'project', key: ROOT, mode: 'review', agreement: quote.agreement, investigates: true }]);
  await pick('repair');
  expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true);
  await click('Switch on');
  expect(calls('bots:auto').at(-1)).toMatchObject({ mode: 'repair' });
});

it('takes away at once, without a dialog, and lets a bot only do less', async () => {
  show({ projects: [{ root: ROOT, mode: 'repair', sendsTo: ['Anthropic'] }], bots: [], jobs: [] });
  render(<AutoReviews roots={[ROOT]} bot={bot} />);
  expect(screen.getByTestId('auto-reviews').textContent).toContain('Code goes to Anthropic.');
  for (const value of ['review', 'off']) await act(async () => { fireEvent.change(screen.getByLabelText('Automatic reviews in app'), { target: { value } }); });
  const own = screen.getByLabelText<HTMLSelectElement>('Automatic reviews for Desktop Dev');
  expect([own.value, ...[...own.options].map(({ text }) => text)]).toEqual(['repair', 'As the project says', 'Never repair by itself', 'Never review by itself']);
  await act(async () => { fireEvent.change(own, { target: { value: 'off' } }); });
  expect(calls('bots:autoQuote')).toEqual([]);
  expect(calls('bots:auto')).toEqual([{ scope: 'project', key: ROOT, mode: 'review' }, { scope: 'project', key: ROOT, mode: 'off' }, { scope: 'bot', key: 'dev', mode: 'off' }]);
});

it('confirms a job’s criteria with its yes, and says on the card what holds, who decided it and what came of the last commit', async () => {
  answers['bots:autoQuote'] = () => ({ ...quote, scope: 'job', key: job.id, used: 1, criteria: ['It adds'], suggested: true });
  const { rerender } = render(<><JobCard job={job} /><ConfirmHost /></>);
  expect(screen.queryByTestId('auto-review')).toBeNull();
  await click('Review automatically');
  expect(screen.getByTestId('auto-terms').textContent).toMatch(/1 used so far.*Only taken from the job’s task/);
  fireEvent.change(screen.getByLabelText(/Your criteria/), { target: { value: '- It adds\n- It is fast' } });
  await click('Switch on');
  expect(calls('bots:auto')).toEqual([{ scope: 'job', key: job.id, mode: 'review', agreement: quote.agreement, investigates: true, criteria: ['It adds', 'It is fast'] }]);

  const state = async (over: object) => { await act(async () => { show({ projects: [], bots: [], jobs: [{ jobId: job.id, mode: 'off', from: 'project', ...over }] }); }); rerender(<><JobCard job={job} /><ConfirmHost /></>); return screen.getByTestId('auto-review').textContent; };
  expect(await state({ mode: 'repair', waiting: true })).toContain('on, with one repairIts commit is handed over');
  expect(await state({ mode: 'review', note: 'All 9 review sessions of this job are used.' })).toContain('All 9 review sessions');
  await click('Stop automatic reviews');
  expect(calls('bots:auto').at(-1)).toEqual({ scope: 'job', key: job.id, mode: 'off' });
  expect(await state({ from: 'bot', why: 'You switched them off for Desktop Dev.' })).toContain('Automatic reviews offYou switched them off for Desktop Dev.');
});
