/** A project's Verification view against a scripted bridge: what it says, and that it only asks for a read. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotJob } from '../src/shared/bots';
import type { ProjectVerification } from '../src/shared/project-verification';

const { answers, invoke } = vi.hoisted(() => {
  const answers: Record<string, (request: any) => unknown> = {};
  const invoke = vi.fn(async (channel: string, request?: unknown) => answers[channel]?.(request));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { answers, invoke };
});

import { BotDialogs } from '../src/renderer/src/components/bots/BotDialogs';
import { useStore } from '../src/renderer/src/store';
import { showProjectVerification, useBots } from '../src/renderer/src/store/bots';

const root = 'C:/work/shop';
const found = (over: Partial<ProjectVerification> = {}): ProjectVerification => ({
  folder: root, at: Date.now(), parts: [{ folder: '', name: 'shop', language: 'JavaScript or TypeScript', manifest: 'package.json', tool: 'npm' }, { folder: 'worker', language: 'Rust', manifest: 'Cargo.toml', unsupported: true }],
  git: { root, branch: 'main', worktrees: [root], remotes: [{ name: 'origin', url: 'https://example.invalid/shop.git' }], remote: 'origin', branches: ['develop', 'main'], target: { name: 'develop', ref: 'origin/develop', why: 'There is a branch of that name.' }, corrected: {} },
  checks: [
    { id: 'a', kind: 'test', command: 'npm run test', folder: '', source: { file: 'package.json', detail: 'scripts.test: vitest run' }, certainty: 'sure', ci: ['.github/workflows/ci.yml'] },
    { id: 'b', kind: 'types', command: null, folder: '', source: { file: 'tsconfig.json', detail: 'TypeScript is set up, but no script starts it.' }, certainty: 'guess', ci: [] }
  ],
  documents: [], policy: { state: 'none', file: '.vstack/policy.json' }, starter: ['a'], notes: [], ...over
});
const job = (over: Partial<BotJob>): BotJob => ({ id: 'job_1', botId: 'dev', title: 'Stop the flicker', brief: 'x', projectRoot: root, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}, ...over });
const open = async () => { render(<BotDialogs />); await act(async () => { showProjectVerification(root); }); return screen.findByRole('dialog', { name: 'Verification · shop' }); };

beforeEach(() => {
  invoke.mockClear();
  for (const key of Object.keys(answers)) delete answers[key];
  useStore.setState({ sessions: [] } as never);
  useBots.setState({ bots: [], jobs: [], reviews: undefined, decisions: undefined, autoReviews: undefined, project: null, loaded: true });
  answers['bots:project'] = () => found();
});
afterEach(async () => { await act(async () => { cleanup(); }); });

it('is advisory, calls what it found possible and its plan a suggestion, and asks for nothing but one read', async () => {
  const dialog = await open();
  await within(dialog).findByTestId('project-checks');
  expect(within(dialog).getByTestId('project-mode').textContent).toMatch(/^Advisory/);
  expect(within(dialog).getAllByTestId('project-check').map((row) => [row.dataset.kind, row.dataset.certainty, row.querySelector('.mono')?.textContent])).toEqual([['test', 'sure', 'npm run test'], ['types', 'guess', 'No script starts it']]);
  expect(dialog.textContent).toContain('2, none run');
  expect(dialog.textContent).toContain('scripts.test: vitest run');
  expect(dialog.textContent).toContain('can’t read the checks of this language yet');
  expect(within(dialog).getByTestId('project-starter').textContent).toContain('without authority');
  expect(within(dialog).queryByRole('button', { name: /run|install/i }), 'nothing here starts a check').toBeNull();
  expect(invoke.mock.calls).toEqual([['bots:project', { root }]]);
});

it('offers no suggestion where a policy counts or is broken', async () => {
  answers['bots:project'] = () => found({ policy: { state: 'broken', file: '.vstack/policy.json' }, starter: null });
  const dialog = await open();
  expect((await within(dialog).findByTestId('project-policy')).textContent).toContain('no easier one is used instead');
  expect(within(dialog).queryByTestId('project-starter')).toBeNull();
});

it('sends a correction and takes it back, and keeps what it knew when a read fails', async () => {
  answers['bots:projectCorrect'] = ({ target }) => found({ git: { ...found().git!, target: { name: target ?? 'develop', ref: 'x', why: 'You chose it.' }, corrected: target ? { target } : {} } });
  const dialog = await open();
  await act(async () => { fireEvent.change(await within(dialog).findByLabelText('Likely target'), { target: { value: 'main' } }); });
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Use what was found' })); });
  expect(invoke.mock.calls.slice(1)).toEqual([['bots:projectCorrect', { root, target: 'main' }], ['bots:projectCorrect', { root, target: null }]]);
  answers['bots:project'] = () => { throw new Error('No access'); };
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Read again' })); });
  expect(within(dialog).getByRole('alert').textContent).toContain('from before. No access');
  expect(within(dialog).getByTestId('project-checks')).toBeTruthy();
});

it('shows this project’s jobs with their review, its time, use and queue, and the mode the user agreed to', async () => {
  useBots.setState({
    jobs: [job({}), job({ id: 'job_2', title: 'Elsewhere', projectRoot: 'C:/work/site' }), job({ id: 'job_3', title: 'New one' })],
    reviews: [{ jobId: 'job_1', repair: false, used: 2, most: 9, axes: [{ axis: 'standards', id: 'r1' }], rounds: [{ id: 'r1', axis: 'standards', round: 1, why: 'first', status: 'queued', head: 'a'.repeat(40), target: { name: 'develop', sha: 'b'.repeat(40) }, findings: [], startedAt: Date.now() - 120_000 }] }] as never,
    decisions: [{ id: 'd', botId: 'dev', jobId: 'job_1', state: 'open' }] as never,
    autoReviews: { projects: [{ root, mode: 'review', sendsTo: [] }], bots: [], jobs: [{ jobId: 'job_3', mode: 'review', from: 'project', waiting: true }] }
  });
  const dialog = await open();
  await within(dialog).findByTestId('project-checks');
  expect(within(dialog).getByTestId('project-mode').textContent).toMatch(/^Managed/);
  const rows = within(dialog).getAllByTestId('project-job').map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatch(/Stop the flicker.*Waiting to start.*2m.*2 of 9 review sessions used.*1 review in the queue.*1 decision waiting for you/);
  expect(rows[1]).toMatch(/New one.*Not reviewed.*Waits for its review/);
  expect(invoke.mock.calls, 'a pull request is only read when its part is opened').toEqual([['bots:project', { root }]]);
});
