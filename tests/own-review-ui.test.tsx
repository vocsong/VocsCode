/** "Review this change" in a session against a scripted bridge: nothing starts or is passed on without the user's click for it. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OwnQuote, OwnReview } from '../src/shared/own-review';
import type { AppSettings, SessionMeta } from '../src/shared/types';

const { answers, invoke } = vi.hoisted(() => {
  const answers: Record<string, (request: any) => unknown> = {};
  const invoke = vi.fn(async (channel: string, request?: unknown) => answers[channel]?.(request));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { answers, invoke };
});

import { OwnReviewCard, OwnReviews } from '../src/renderer/src/components/OwnReviews';
import { useStore } from '../src/renderer/src/store';
import { useBots } from '../src/renderer/src/store/bots';

const session: SessionMeta = {
  id: 's_mine', title: 'Mine', createdAt: 1, updatedAt: 1, cwd: 'C:/work/app', status: 'idle', harnessRef: {}, config: { harness: 'claude', projectRoot: 'C:/work/app', permissionMode: 'ask' },
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
};
const finding = { id: 'find_1', ref: 'F1', classification: 'defect' as const, impact: 'Wrong sums.', location: 'add.js:1', expected: '3', observed: '-1', path: [], actionable: true };
const review = (over: Partial<OwnReview> = {}): OwnReview => ({
  id: 'scope_1', sessionId: 's_mine', kind: 'change', plain: false, title: 'Everything since main', leftOut: [], runs: 'this session’s settings', createdAt: 1, axes: [{ axis: 'standards', id: 'rev_1' }, { axis: 'spec', why: 'No criteria were given to check it against.' }],
  rounds: [{ id: 'rev_1', axis: 'standards', round: 1, why: 'first', status: 'changes', head: 'a'.repeat(40), target: { name: 'main', sha: 'b'.repeat(40) }, findings: [finding] }], ...over
});
const AGREED = 'c'.repeat(64);
const quote = (request: { what?: OwnQuote['what']; on?: object }, over: Partial<OwnQuote> = {}): OwnQuote => ({
  plain: false, root: 'C:/work/app', change: { target: 'main', commits: 2 }, commits: [{ sha: 'd'.repeat(40), title: 'One', at: 1 }], files: [], leftOut: [], runners: [{ runner: { kind: 'session' }, name: 'This session · Claude' }, { runner: { kind: 'bot', botId: 'dev' }, name: 'Desktop Dev · Claude' }],
  ...(request.what ? { what: request.what } : {}), ...(request.on ? { harness: 'claude', model: { provider: 'anthropic', model: 'claude-opus-5-6' }, effort: 'high', sendsTo: 'Gateway (gateway.example.invalid)' } : {}),
  ...(request.what && request.on ? { agreement: AGREED } : { held: 'Choose what it runs on first. Nothing is sent anywhere before that.' }), ...over
});
const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(([, request]) => request);
const startButton = () => screen.getByRole('button', { name: 'Start review' }) as HTMLButtonElement;

beforeEach(() => {
  invoke.mockClear();
  for (const key of Object.keys(answers)) delete answers[key];
  answers['bots:ownReviewQuote'] = (request) => quote(request);
  answers['bots:ownReview'] = () => ({ message: 'Review started' });
  useStore.setState({ sessions: [session], settings: { folders: [], providers: [] } as unknown as AppSettings, toasts: [], activeId: 's_mine' } as never);
  useBots.setState({ bots: [], jobs: [], ownReviews: undefined, loaded: true });
});
afterEach(async () => { await act(async () => { cleanup(); }); });

it('shows model, address and number of sessions before the click, and starts exactly that', async () => {
  render(<OwnReviews session={session} />);
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Review this change…' }));
  await waitFor(() => expect(startButton().disabled).toBe(false));
  const costs = screen.getByTestId('own-review-costs');
  expect(costs.textContent).toMatch(/1 extra session: Standards[\s\S]*Claude Agent SDK[\s\S]*high effort[\s\S]*Goes to Gateway \(gateway\.example\.invalid\)[\s\S]*C:\/work\/app/);
  fireEvent.change(screen.getByLabelText(/Your criteria/), { target: { value: 'It adds' } });
  expect(costs.textContent).toMatch(/2 extra sessions/);
  expect(calls('bots:ownReview')).toEqual([]);
  fireEvent.click(startButton());
  await waitFor(() => expect(calls('bots:ownReview')).toEqual([{ sessionId: 's_mine', what: { kind: 'change' }, on: { kind: 'session' }, agreement: AGREED, task: '', criteria: ['It adds'] }]));
});

it('for files of a plain folder nothing is chosen beforehand, and there is no start without a choice', async () => {
  answers['bots:ownReviewQuote'] = (request) => { const { change: _change, ...rest } = quote(request, { plain: true, commits: [], files: ['a.js', 'b.js'], leftOut: [{ path: '.env', why: 'may hold a password or key' }] }); return rest; };
  render(<OwnReviews session={session} />);
  fireEvent.click(screen.getByRole('button', { name: 'Review this change…' }));
  await screen.findByText('Files of this folder, as they are now');
  await waitFor(() => expect(calls('bots:ownReviewQuote').at(-1)).toEqual({ sessionId: 's_mine', what: { kind: 'files', files: [] } }));
  expect(startButton().disabled).toBe(true);
  expect(screen.queryByTestId('own-review-costs')).toBeNull();
  expect(screen.getByTestId('own-review-held').textContent).toContain('Choose what it runs on first');
  expect(screen.getByTestId('own-review-left-out').textContent).toContain('.env');
  fireEvent.click(screen.getByLabelText('a.js'));
  fireEvent.change(screen.getByLabelText('Run it on'), { target: { value: 'dev' } });
  await waitFor(() => expect(calls('bots:ownReviewQuote').at(-1)).toEqual({ sessionId: 's_mine', what: { kind: 'files', files: ['a.js'] }, on: { kind: 'bot', botId: 'dev' } }));
  await waitFor(() => expect(startButton().disabled).toBe(false));
});

it('shows the findings in the session, and passes them on only when asked', async () => {
  useBots.setState({ ownReviews: [review()] });
  render(<OwnReviewCard session={session} />);
  const card = screen.getByTestId('own-review');
  expect(card.textContent).toContain('Wrong sums.');
  expect(calls('sessions:send')).toEqual([]);
  fireEvent.click(within(card).getByRole('button', { name: 'Send findings to the session' }));
  await waitFor(() => expect(calls('sessions:send')).toMatchObject([{ id: 's_mine', input: { text: expect.stringContaining('Wrong sums.') } }]));
  await within(card).findByRole('button', { name: 'Sent to the session' });
});

it('stops a running one, and a report on files shows digests and no commit', async () => {
  const [round] = review().rounds;
  useBots.setState({ ownReviews: [review({ plain: true, kind: 'files', title: 'a.js', files: [{ path: 'a.js', sha256: 'e'.repeat(64) }], rounds: [{ ...round!, status: 'running', findings: [] }] })] });
  render(<><OwnReviews session={session} /><OwnReviewCard session={session} /></>);
  const shown = await screen.findByTestId('own-review');
  expect(shown.textContent).toContain('sha256 eeeeeeeeeeee');
  expect(shown.textContent).not.toMatch(/commit|merge/i);
  fireEvent.click(within(shown).getByRole('button', { name: 'Stop review' }));
  await waitFor(() => expect(calls('bots:ownReviewAction')).toContainEqual({ id: 'scope_1', action: 'stop' }));
});

it('is not there for a bot’s own sessions', () => {
  const { container } = render(<OwnReviews session={{ ...session, bot: { botId: 'dev', role: 'chat' } }} />);
  expect(container.childElementCount).toBe(0);
});
