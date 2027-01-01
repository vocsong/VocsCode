/** Merges in order, as the window shows them. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { BotJob } from '../src/shared/bots';

const { invoke } = vi.hoisted(() => {
  const invoke = vi.fn(async () => ({ message: 'ok' }));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { invoke };
});

import { MergeQueueGroup, MergeTurn } from '../src/renderer/src/components/bots/MergeQueue';
import { useBots } from '../src/renderer/src/store/bots';

const job = { id: 'job_aaaaaa', title: 'Stop the flicker' } as BotJob;
const show = (mergeQueue: object | undefined) => useBots.setState({ mergeQueue, loaded: true } as never);
afterEach(cleanup);

it('is off until the user switches it on, and says that it approves nothing', async () => {
  show(undefined);
  render(<MergeQueueGroup />);
  const box = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Merge bot jobs into the same branch in the order they asked' });
  expect(box().checked).toBe(false);
  expect(screen.getByText(/only sets the order\. Who has to say yes stays as it is/)).toBeDefined();
  await act(async () => { fireEvent.click(box()); });
  expect(invoke).toHaveBeenLastCalledWith('bots:mergeQueue', { on: true });
  act(() => show({ on: true, problem: 'It can’t be read.', waiting: [] }));
  expect(box().checked).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe('It can’t be read.');
  await act(async () => { fireEvent.click(box()); });
  expect(invoke).toHaveBeenLastCalledWith('bots:mergeQueue', { on: false });
});

it('says on a job’s card whose turn it is, and why it waits', () => {
  show({ on: true, waiting: [{ jobId: job.id, target: 'develop', place: 2, why: 'Its checks are still running.' }] });
  render(<MergeTurn job={job} />);
  expect(screen.getByTestId('merge-turn').textContent).toBe('2nd in line to merge into develop · Its checks are still running.');
  act(() => show({ on: true, waiting: [{ jobId: job.id, target: 'develop', why: 'This bot is set to always ask.' }] }));
  expect(screen.getByTestId('merge-turn').textContent).toBe('Lets others merge first · This bot is set to always ask.');
  act(() => show({ on: true, waiting: [] }));
  expect(screen.queryByTestId('merge-turn')).toBeNull();
});
