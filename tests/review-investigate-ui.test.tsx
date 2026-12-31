/** A disputed finding on the job's card: both sides, what decided it, what a fresh session made of it, and what looking into it costs. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Bot, BotJob } from '../src/shared/bots';
import { TEST_PASSED, type JobReview } from '../src/shared/review';

const { invoke, answers } = vi.hoisted(() => {
  const answers = new Map<string, unknown>();
  const invoke = vi.fn(async (channel: string) => answers.get(channel) ?? { message: 'ok' });
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { invoke, answers };
});

import { JobCard } from '../src/renderer/src/components/bots/BotCards';
import { ConfirmHost } from '../src/renderer/src/components/ui';
import { useStore } from '../src/renderer/src/store';
import { useBots } from '../src/renderer/src/store/bots';

const bot = { id: 'dev', name: 'Desktop Dev', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'suggest', hours: { from: 8, to: 20 }, createdAt: 1, updatedAt: 1, chatSessionId: null, memory: [] } as Bot;
const job = { id: 'job_aaaaaa', botId: 'dev', title: 'Stop the flicker', brief: 'x', projectRoot: 'C:/work/app', createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} } as BotJob;
const finding = { id: 'find_1', ref: 'F1', classification: 'defect', impact: 'Wrong sums.', location: 'add.js:1', expected: '3', observed: '-1', path: [], actionable: true, answer: { said: 'disputed', reason: 'it subtracts on purpose.' } };
const asked = { id: 'rev_2', findingId: 'find_1', kind: 'disputed', question: 'Is F1 real?', by: 'app', status: 'answered', independence: 'unknown', diagnosis: { result: 'reproduced', because: 'It subtracts.', basis: 'code', path: ['Call add'], evidence: [{ place: 'add.js:1', shows: 'a - b' }], notChecked: ['Who uses it'] } };
const reviewed = (over: object = {}, of: object = {}) => ({
  jobId: job.id, repair: false, used: 2, most: 9, axes: [{ axis: 'standards', id: 'rev_1' }],
  rounds: [{ id: 'rev_1', axis: 'standards', round: 1, why: 'first', status: 'changes', head: 'a'.repeat(40), target: { name: 'main', sha: 'b' }, findings: [{ ...finding, ...of }] }], ...over
} as unknown as JobReview);
const show = (review: JobReview) => useBots.setState({ bots: [bot], jobs: [job], reviews: [review], problem: undefined, loaded: true } as never);
const quote = { jobId: job.id, finding: 'find_1', ref: 'F1', question: 'Is F1 real?', harness: 'claude', sendsTo: 'Anthropic', agreement: 'b'.repeat(64), used: 2, sessions: { planned: 3, most: 7 } };
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const has = (name: string) => screen.queryByRole('button', { name }) !== null;

beforeEach(() => {
  invoke.mockClear(); answers.clear();
  useStore.setState({ sessions: [], toasts: [], settings: { folders: [], providers: [], defaultModelByHarness: {} } } as never);
});
afterEach(cleanup);

it('shows both sides, the diagnosis with its evidence and gaps, and that nothing was run', () => {
  show(reviewed({ investigations: [asked], questions: [{ findingId: 'find_1', kind: 'disputed', again: true }] }));
  render(<JobCard job={job} />);
  const panel = screen.getByTestId('review-panel').textContent;
  for (const part of ['Wrong sums.', 'it subtracts on purpose.', 'The described test, the project’s rules or you decide', 'Investigation: Reproduced', 'It subtracts.', 'add.js:1', 'Who uses it', 'Nothing was run for this', 'settles nothing']) expect(panel).toContain(part);
  expect(has('Look into it again')).toBe(true);
});

it('says what the described test decided, and offers no session then', () => {
  show(reviewed({}, { proof: { state: 'not-failing', detail: TEST_PASSED } }));
  const { rerender } = render(<JobCard job={job} />);
  expect(screen.getByTestId('review-dispute').textContent).toContain('it passed, so this isn’t confirmed');
  act(() => show(reviewed({}, { proof: { state: 'confirmed', detail: 'It failed as described.' } })));
  rerender(<JobCard job={job} />);
  expect(screen.getByTestId('review-dispute').textContent).toContain('so this is real');
  expect(has('Look into it')).toBe(false);
});

it('starts one only after its cost was shown, and names the limit it goes past', async () => {
  show(reviewed({ questions: [{ findingId: 'find_1', kind: 'disputed' }] }));
  render(<><JobCard job={job} /><ConfirmHost /></>);
  const starts = () => invoke.mock.calls.filter(([channel]) => channel === 'bots:review');
  answers.set('bots:investigateQuote', quote);
  await click('Look into it');
  const dialog = screen.getByTestId('investigate-costs').textContent;
  for (const part of ['1 extra session', '2 used so far', 'runs nothing', 'Anthropic', 'only reads', 'opinion']) expect(dialog).toContain(part);
  expect(starts()).toEqual([]);
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Look into it' }).at(-1)!); });
  expect(starts()).toEqual([['bots:review', { id: job.id, action: 'investigate', finding: 'find_1', agreement: quote.agreement }]]);
  invoke.mockClear();
  answers.set('bots:investigateQuote', { ...quote, sessions: { planned: 0, most: 0 } });
  await click('Look into it');
  expect(screen.getByTestId('investigate-over').textContent).toContain('goes past the limit');
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Look into it' }).at(-1)!); });
  expect(starts()).toEqual([['bots:review', expect.objectContaining({ more: true })]]);
});

it('shows one at work as part of the review, which can be paused and stopped', () => {
  show(reviewed({ investigations: [{ ...asked, status: 'running', diagnosis: undefined }] }));
  render(<JobCard job={job} />);
  expect(screen.getByTestId('review-panel').textContent).toContain('A finding is being looked into');
  expect([has('Pause review'), has('Stop review'), has('Look into it again')]).toEqual([true, true, false]);
});
