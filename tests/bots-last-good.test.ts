/** Bots loaded from the last good copy, in the real service: they are all there, and nothing goes on by itself. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotState } from '../src/main/bots/store';
import type { BotJob } from '../src/shared/bots';
import { jobStatus } from '../src/shared/bots';
import { closeWorlds, eventually, git, makeWorld, there, withJob, type World } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(closeWorlds);

const DAY = 24 * 60 * 60_000;
/** Longer than every wait of a world, so whatever would go on by itself has. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 600));

/** Closes the app, lets the test say what the copy holds, damages bots.json and starts again. */
async function damage(world: World, change: (state: BotState) => void = () => undefined): Promise<World> {
  await world.close();
  // Once more, for what was saved while its sessions stopped: the copy is only written here.
  await world.service.close();
  const file = path.join(world.dir, 'data', 'bots.json');
  const copy = `${file}.last-good.tmp`;
  const state = JSON.parse(await fs.readFile(copy, 'utf8')) as BotState;
  change(state);
  await fs.writeFile(copy, JSON.stringify(state));
  await fs.writeFile(file, '{"version":2,"bo');
  // Not `restart`, which would close the first one again and save over this.
  return makeWorld({ dir: world.dir, files: world.prs, clock: world.clock });
}
const queued = (botId: string, projectRoot: string, id: string, extra: Partial<BotJob> = {}): BotJob => ({
  id, botId, title: id, brief: `Brief for ${id}`, projectRoot, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}, ...extra
});

describe('bots loaded from the last good copy', () => {
  it('keeps bots and jobs, and starts, sends and merges nothing by itself', async () => {
    const before = await makeWorld();
    const { botId, chat, job } = await withJob(before, 'Fix the flicker', { merge: 'auto' });
    await before.service.setMemory(botId, 'Be brief.');
    await before.commit(job.worktree!.path, 'a.txt', 'work\n');
    const pr = before.openPr(job);
    const world = await damage(before, (state) => {
      Object.assign(state.jobs[0]!, { outbox: [{ text: 'Rename it as well.' }], mayMerge: true, mergeRequest: { head: pr.head, base: 'main', summary: 'Ready.', at: 1 }, pr: { url: pr.url, number: 1, state: 'open', head: pr.head, base: 'main', checks: 'passed', merge: 'ready', openedAt: 1, headAt: 1 } });
      state.jobs.push(queued(botId, before.repo, 'job_queued'));
      state.unread = [{ botId, item: 'i_lost', text: 'Merge it.' }];
      state.events.push({ id: 'ev_old', botId, key: 'routine:r', title: 'Routine', text: 'Start the release.', owed: true, at: 1 });
    });
    await eventually(() => { expect(world.jobOf('Fix the flicker').pr?.state).toBe('open'); });
    await quiet();

    const { bots, jobs, problem } = world.service.snapshot();
    expect(problem).toBeUndefined();
    expect(bots).toMatchObject([{ id: botId, merge: 'ask', memory: [{ text: 'Be brief.' }] }]);
    expect(jobs.map((entry) => jobStatus(entry, entry.sessionIds.map((id) => world.manager.get(id)!)))).toEqual(['needs-you', 'needs-you']);
    expect(world.jobTurns, 'no job heard anything').toEqual([]);
    expect(world.chatTurns, 'and no bot was woken').toEqual([]);
    expect(world.jobOf('job_queued').sessionIds).toEqual([]);
    expect(world.github.merge).not.toHaveBeenCalled();

    // Writing to the bot is what carries on, and it hears what is uncertain with that.
    await world.manager.send(chat, { text: 'Hello again' });
    await eventually(() => { expect(world.chatTurns).toHaveLength(1); });
    const [turn] = world.chatTurns;
    for (const words of ['Loaded from an older copy', 'Rename it as well.', 'may have been sent since', 'Merge it.', 'Start the release.', 'repeat nothing']) expect(turn).toContain(words);
    // Only from then on could anything go by itself again.
    await eventually(() => { expect(world.state().bots[0]!.restored).toBeUndefined(); });
    await quiet();
    expect(world.jobTurns).toEqual([]);
    expect(world.jobOf('job_queued').sessionIds).toEqual([]);
    expect(world.github.merge).not.toHaveBeenCalled();

    // The user says that it starts, and it does.
    await world.service.jobAction('job_queued', 'start');
    await eventually(() => { expect(world.jobTurns.join()).toContain('Brief for job_queued'); });
  });

  it('does not go on with a clean-up, or let go of a restore point that may have been extended', async () => {
    const before = await makeWorld();
    const { botId, job } = await withJob(before);
    await fs.writeFile(path.join(job.worktree!.path, 'draft.txt'), 'mine\n');
    git(before.repo, 'update-ref', 'refs/vocs-code/restore/old', 'HEAD');
    const world = await damage(before, (state) => {
      Object.assign(state.jobs[0]!, { ended: { outcome: 'dropped', summary: 'Dropped.', at: 1 }, cleanup: { state: 'pending', at: 1 }, discard: true, agreed: [] });
      state.restore.push({ id: 'rp_old', root: before.repo, ref: 'refs/vocs-code/restore/old', sha: git(before.repo, 'rev-parse', 'HEAD'), branch: 'old', uncommitted: false, label: 'Old', at: 1, expiresAt: 2 });
      state.jobs.push(queued(botId, before.repo, 'job_limited', { paused: { at: 1, sessions: [] } }));
    });
    await quiet();
    expect(await there(path.join(job.worktree!.path, 'draft.txt'))).toBe(true);
    expect(world.jobOf(job.title)).toMatchObject({ cleanup: { state: 'blocked', why: 'files' } });
    expect(world.jobOf(job.title).discard).toBeUndefined();
    expect(git(before.repo, 'rev-parse', '--verify', 'refs/vocs-code/restore/old')).toBeTruthy();
    expect(world.state().restore[0]!.expiresAt).toBeGreaterThan(world.clock.now + 20 * DAY);
    expect(world.jobTurns).toEqual([]);
    await world.service.jobAction(job.id, 'remove');
    expect(world.jobOf(job.title).cleanup).toMatchObject({ state: 'done' });
  });

  it('tells the user once, also across a restart', async () => {
    const before = await makeWorld();
    await before.service.create(before.profile());
    const world = await damage(before);
    expect(world.service.openingSnapshot().notice).toContain('last good copy');
    await eventually(() => { expect(world.state().notice).toBeUndefined(); });
    expect(world.service.openingSnapshot().notice).toBeUndefined();
    const next = await world.restart();
    expect(next.service.openingSnapshot()).not.toHaveProperty('notice');
    expect(next.service.snapshot().bots).toHaveLength(1);
  });
});
