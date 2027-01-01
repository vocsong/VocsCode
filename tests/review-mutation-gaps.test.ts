/** Decisions no test noticed the loss of, found by breaking them on purpose (`scripts/mutation/`, slice S18). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { seenRepair } from '../src/main/review/repair';
import type { TranscriptItem } from '../src/shared/types';
import { closeWorlds, eventually, git, makeWorld } from './support/bots';
import { aWhile, built, CHANGES, holdSave, quiet, repairs, reviewOf, says, script, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

it('asks before a merge that rests on a review whose report is gone', async () => {
  const world = await makeWorld();
  const { job } = await built(world);
  script(world, {});
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  await quiet(world);
  const pr = { url: 'https://github.com/o/r/pull/1', head: git(world.repo, 'rev-parse', job.worktree!.branch), base: 'main' };
  const ask = () => world.service['reviews'].beforeMerge(job.id, pr, () => true);
  world.github.tested.mockResolvedValue([]);
  expect(await ask()).toEqual({});
  await fs.rm(path.join(world.dir, 'data', 'review-artifacts'), { recursive: true });
  expect(await ask()).toEqual({ ask: expect.stringContaining('is gone or was changed') as string });
});

it('a pause at the last moment keeps the findings from going, until the user goes on', async () => {
  const world = await makeWorld();
  const { job } = await built(world);
  const seen = script(world, { reviews: [says(CHANGES)], repair: repairs(world) });
  const save = holdSave(world, (state) => state.includes('"send-repair"'));
  await start(world, true);
  await save.reached;
  const paused = world.service.reviewAction(job.id, { action: 'pause' });
  await aWhile(50);
  save.release();
  await paused;
  await aWhile();
  expect(seen.packets).toEqual([]);
  expect(reviewOf(world)).toMatchObject({ paused: true, repairing: { state: 'waiting' } });
  await world.service.reviewAction(world.jobOf(TITLE).id, { action: 'resume' });
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed']));
  expect(seen.packets).toHaveLength(1);
});

it('a run that could not load the test confirms no defect, though it names the test and says what was described', () => {
  const cwd = path.resolve('repo');
  const test = { file: 'tests/a.test.ts', name: 'runs once', body: "it('runs once', () => {\n  expect(run()).toBe(1);\n});", failsWith: 'expected 2 to be 1' };
  const tool = (id: string, name: string, input: object, status: 'done' | 'error', output = ''): TranscriptItem => ({ id, kind: 'tool', ts: 0, name, title: name, input, status, output });
  const proof = (error: string) => seenRepair([
    tool('t1', 'Write', { file_path: path.join(cwd, test.file), content: test.body }, 'done'),
    tool('t2', 'Bash', { command: 'npx vitest run tests/a.test.ts' }, 'error', `Exit code 1\n FAIL tests/a.test.ts > runs once\n${error}expected 2 to be 1`)
  ], [{ ref: 'F1', test }], cwd, 'claude').proofs.get('F1');
  expect(proof('AssertionError: ')).toMatchObject({ state: 'confirmed' });
  expect(proof('Error: Cannot find module "../src/a"\n')).toMatchObject({ state: 'not-failing', detail: 'The test could not be run, which confirms nothing.' });
});
