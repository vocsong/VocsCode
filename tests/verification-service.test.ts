/** What the bot service hands to the reading module about its own reviews. Reading itself is in `verification-panel.test.tsx`. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, makeWorld } from './support/bots';
import { built, OPUS, report, says, script, start, statuses } from './support/review';

const { jobVerification } = vi.hoisted(() => ({ jobVerification: vi.fn(async (_job: unknown, _review: unknown) => ({ held: 'x' })) }));
vi.mock('../src/main/verification/job', () => ({ jobVerification }));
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
