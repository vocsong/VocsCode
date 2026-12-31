/** Pausing a review and stopping all automation, as the window shows them. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Bot, BotJob } from '../src/shared/bots';
import type { JobReview } from '../src/shared/review';

const { invoke } = vi.hoisted(() => {
  const invoke = vi.fn(async () => ({ message: 'ok' }));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { invoke };
});

import { AutomationGroup } from '../src/renderer/src/components/bots/Automation';
import { BotRows } from '../src/renderer/src/components/bots/BotRows';
import { JobCard } from '../src/renderer/src/components/bots/BotCards';
import { useStore } from '../src/renderer/src/store';
import { useBots } from '../src/renderer/src/store/bots';

const bot = { id: 'dev', name: 'Desktop Dev', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'suggest', hours: { from: 8, to: 20 }, createdAt: 1, updatedAt: 1, chatSessionId: null, memory: [] } as Bot;
const job = { id: 'job_aaaaaa', botId: 'dev', title: 'Stop the flicker', brief: 'x', projectRoot: 'C:/work/app', createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} } as BotJob;
const reviewed = (round: object, over: object = {}) => ({
  jobId: job.id, repair: false, used: 1, most: 9, axes: [{ axis: 'standards', id: 'rev_1' }],
  rounds: [{ id: 'rev_1', axis: 'standards', round: 1, why: 'first', status: 'running', head: 'a'.repeat(40), target: { name: 'main', sha: 'b' }, findings: [], ...round }], ...over
} as JobReview);
const show = (over: object) => useBots.setState({ bots: [bot], jobs: [job], reviews: undefined, automation: undefined, problem: undefined, loaded: true, ...over } as never);
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const has = (name: string) => screen.queryByRole('button', { name }) !== null;

beforeEach(() => {
  invoke.mockClear();
  useStore.setState({ sessions: [], toasts: [], settings: { folders: [], providers: [], defaultModelByHarness: {} } } as never);
});
afterEach(cleanup);

it('pauses a review, says what that means, and lets it go on', async () => {
  show({ reviews: [reviewed({})] });
  render(<JobCard job={job} />);
  expect([has('Pause review'), has('Stop review'), has('Continue review'), has('Continue now')]).toEqual([true, true, false, false]);
  await click('Pause review');
  expect(invoke).toHaveBeenLastCalledWith('bots:review', { id: job.id, action: 'pause' });
  act(() => show({ reviews: [reviewed({}, { paused: true })] }));
  expect(screen.getByTestId('review-panel').textContent).toContain('· Paused');
  expect(screen.getByTestId('review-paused').textContent).toMatch(/reviewer at work finishes.*not merged by itself/);
  expect([has('Pause review'), has('Stop review')]).toEqual([false, true]);
  await click('Continue review');
  expect(invoke).toHaveBeenLastCalledWith('bots:review', { id: job.id, action: 'resume' });
  // Also once nothing of it is left to do.
  act(() => show({ reviews: [reviewed({ status: 'passed' }, { paused: true })] }));
  expect(has('Continue review')).toBe(true);
});

it('says that a review waits for a usage limit, and tries it at once when asked', async () => {
  show({ reviews: [reviewed({ status: 'queued', limit: { needsYou: 'credits' } })] });
  render(<JobCard job={job} />);
  expect(screen.getByTestId('review-limit').textContent).toMatch(/Out of paid usage.*“Continue now”\. It goes on in the same session/);
  await click('Continue now');
  expect(invoke).toHaveBeenLastCalledWith('bots:review', { id: job.id, action: 'resume' });
});

it('stops all automation at one click, says what that does and doesn’t do, and allows it again', async () => {
  show({});
  render(<AutomationGroup />);
  const text = screen.getByTestId('automation').textContent;
  for (const part of ['Reviews, repairs', 'Merges by themselves', 'Routines in all sessions', 'finishes it', 'Nothing that was done is undone', 'What you ask for yourself still happens']) expect(text).toContain(part);
  await click('Stop all automation');
  expect(invoke).toHaveBeenLastCalledWith('bots:automation', { stopped: true });
  act(() => show({ automation: { at: 1, problem: 'The app could not read it.' } }));
  expect(screen.getByRole('status').textContent).toBe('All automation is stopped. The app could not read it.');
  await click('Allow automation again');
  expect(invoke).toHaveBeenLastCalledWith('bots:automation', { stopped: false });
});

it('reminds over the bots for as long as it is stopped', async () => {
  show({ automation: { at: 1 } });
  render(<BotRows sessions={[]} archived={false} />);
  expect(screen.getByTestId('automation-notice').textContent).toContain('You stopped all automation');
  await click('Allow again');
  expect(invoke).toHaveBeenLastCalledWith('bots:automation', { stopped: false });
  act(() => show({}));
  expect(screen.queryByTestId('automation-notice')).toBeNull();
});
