/** The switches for fewer repeated checks and for holding work back: off at first, kept, and what the limits do to waiting reviews. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Machine } from '../src/main/verification/schedule';
import { closeWorlds, eventually, makeWorld, type World } from './support/bots';
import { aWhile, built, companion, never, reviewOf, says, report, script, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings'));
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
});
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

const FREE: Machine = { processors: 8, busy: 0, memory: 2 ** 40, disk: 2 ** 40 };
/** Stands in for what the computer has left, and counts how often it is asked. */
function computer(world: World, machine: Machine) {
  const now = { machine, asked: 0 };
  (world.service['ctx'].deps as { machine?: () => Promise<Machine> }).machine = async () => { now.asked++; return now.machine; };
  return now;
}
/** Turns the user's own review into one that the app started, which waits in the same way. */
const asApps = (world: World) => world.service['reviews'].store.update((draft) => { for (const candidate of draft.candidates) candidate.by = 'app'; });

it('has both switches off, keeps each on its own over a restart, and takes what it can’t read for off', async () => {
  let world = await makeWorld();
  expect(world.service.snapshot()).not.toHaveProperty('tuning');
  await expect(fs.stat(companion(world))).rejects.toThrow();
  await world.service.setTuning({ reuse: true });
  await world.service.setTuning({ limits: true });
  await world.service.setTuning({ reuse: false });
  world = await world.restart();
  expect(world.service.snapshot().tuning).toEqual({ reuse: false, limits: true });
  await world.close();
  const saved = JSON.parse(await fs.readFile(companion(world), 'utf8')) as Record<string, unknown>;
  const later = { v: 2, limits: 'much' };
  await fs.writeFile(companion(world), JSON.stringify({ ...saved, tuning: later }));
  world = await world.restart();
  expect(world.service.snapshot()).not.toHaveProperty('tuning');
});

it('asks nothing about the computer while the limits are off', async () => {
  const world = await makeWorld();
  const now = computer(world, { ...FREE, memory: 0 });
  await built(world);
  const seen = script(world, {});
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  expect(seen.reviews).toHaveLength(1);
  expect(now.asked).toBe(0);
});

it('starts what the user asked for on a busy computer', async () => {
  const world = await makeWorld();
  computer(world, { ...FREE, memory: 0 });
  await built(world);
  script(world, {});
  await world.service.setTuning({ limits: true });
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
});

it('holds back what starts by itself, says why, and starts it once there is room', async () => {
  const world = await makeWorld();
  const now = computer(world, { ...FREE, memory: 0 });
  await built(world);
  const seen = script(world, {});
  await world.service.setTuning({ limits: true });
  // Held until it is the app's own.
  const look = world.service['reviews']['elsewhere'];
  world.service['reviews']['elsewhere'] = () => true;
  await start(world);
  await asApps(world);
  world.service['reviews']['elsewhere'] = look;
  await eventually(() => expect(reviewOf(world)?.waits).toBe('There is little memory left.'));
  await aWhile();
  expect(seen.reviews).toHaveLength(0);
  expect(statuses(world)).toEqual(['queued']);
  now.machine = FREE;
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  expect(reviewOf(world)).not.toHaveProperty('waits');
});

it('does not start one that was stopped while it looked at the computer', async () => {
  const world = await makeWorld();
  await built(world);
  const seen = script(world, { reviews: [never] });
  let go = () => undefined as void;
  const reached = new Promise<void>((resolve) => {
    (world.service['ctx'].deps as { machine?: () => Promise<Machine> }).machine = () => { resolve(); return new Promise((done) => { go = () => done(FREE); }); };
  });
  await world.service.setTuning({ limits: true });
  const look = world.service['reviews']['elsewhere'];
  world.service['reviews']['elsewhere'] = () => true;
  await start(world);
  await asApps(world);
  world.service['reviews']['elsewhere'] = look;
  await reached;
  await world.service.reviewAction(world.jobOf(TITLE).id, { action: 'stop' } as never);
  go();
  await aWhile();
  expect(seen.reviews).toHaveLength(0);
  expect(statuses(world)).not.toContain('running');
});

it('shows the cost only of a project of the user, and counts its reviews', async () => {
  const world = await makeWorld();
  await built(world);
  script(world, { reviews: [says(report())] });
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  expect(await world.service.projectCosts(world.repo)).toMatchObject({ reviews: { sessions: 1, total: { sample: 1, p95: null } }, checks: { reports: 0 } });
  await expect(world.service.projectCosts(world.dir)).rejects.toThrow('not one of your projects');
});
