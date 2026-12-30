/** What the bot service hands to the reading module about its own reviews. Reading itself is in `verification-panel.test.tsx`. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reviewAnswers } from '../src/main/verification/job';
import { closeWorlds, eventually, makeWorld } from './support/bots';
import { built, OPUS, report, reviewOf, says, script, spec, start, statuses, TITLE } from './support/review';

const { jobVerification } = vi.hoisted(() => ({ jobVerification: vi.fn(async (_job: unknown, _review: unknown) => ({ held: 'x' })) }));
vi.mock(import('../src/main/verification/job'), async (original) => ({ ...await original(), jobVerification: jobVerification as never }));
vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

it('notices on each read that the report of a review has gone, without a restart', async () => {
  const world = await makeWorld();
  const { job } = await built(world, undefined, { model: { provider: 'anthropic', model: OPUS } });
  await world.service.verification(job.id);
  expect(jobVerification).toHaveBeenLastCalledWith(expect.objectContaining({ id: job.id }), undefined);
  script(world, { reviews: [says(report())] });
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  const round = async () => { await world.service.verification(job.id); return (jobVerification.mock.lastCall![1] as { rounds: object[] }).rounds[0]; };
  expect(await round()).toMatchObject({ status: 'passed' });
  expect(await round()).not.toHaveProperty('unverifiable');
  await fs.rm(path.join(world.dir, 'data', 'review-artifacts'), { recursive: true });
  expect(await round()).toMatchObject({ status: 'passed', unverifiable: true });
  await expect(world.service.verification('job_gone')).rejects.toThrow();
});

it('reads the reviews as the app keeps them: a reviewer left out with its reason, and only the answer under the present criteria', async () => {
  const world = await makeWorld();
  await built(world);
  script(world, { reviews: [says(report()), says(spec(['pass'])), says(spec(['pass', 'fail']))] });
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  const answers = () => { const review = reviewOf(world)!; const { target: { name, sha }, head } = review.rounds[0]!; return reviewAnswers(review, { repository: 'a/b', number: 7, baseBranch: name, base: sha, head }); };
  const said = () => answers().decisions.map(({ who, outcome, ended }) => `${who.name}: ${ended?.why ?? outcome}`);
  expect(said()).toEqual(['The app’s Standards reviewer: given']);
  expect(answers().reviewers).toEqual([{ name: 'The app’s Standards reviewer' }, { name: 'The app’s Spec reviewer', why: 'No criteria were given to check it against.' }]);
  await start(world, false, TITLE, ['It adds two numbers']);
  await eventually(() => expect(statuses(world)).toEqual(['passed', 'passed']));
  // Standards was not asked again for the same commit, so its pass is of this one.
  expect(answers().reviewers.map(({ name, stands }) => [name, stands])).toEqual([['The app’s Standards reviewer', undefined], ['The app’s Spec reviewer', undefined]]);
  expect(said()).toEqual(['The app’s Standards reviewer: given', 'The app’s Spec reviewer: given']);
  await start(world, false, TITLE, ['It adds two numbers', 'It is called sum']);
  await eventually(() => expect(statuses(world)).toEqual(['passed', 'passed', 'changes']));
  expect(said()).toEqual(['The app’s Standards reviewer: given', 'The app’s Spec reviewer: a later review took its place', 'The app’s Spec reviewer: refused']);
});
