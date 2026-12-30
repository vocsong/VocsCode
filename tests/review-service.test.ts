/** A review of a bot's job from the click to the result: the real services, Git and files, with the model scripted. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, makeWorld, there } from './support/bots';
import { aWhile, built, CHANGES, companion, file, never, OPUS, quiet, report, reviewOf, says, script, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

describe('round one', () => {
  it('R02: reviews the commit in a fresh session with the job’s own settings, inside a copy', async () => {
    const world = await makeWorld();
    const { job, head, chat } = await built(world, TITLE, { model: { provider: 'anthropic', model: OPUS }, effort: 'high' });
    let copied: string[] = [];
    let servers: unknown;
    const seen = script(world, { reviews: [async (turn) => { copied = await fs.readdir(path.join(turn.meta.cwd, 'source')); servers = await turn.ctx.mcpServers(); turn.say(report(), OPUS); }] });
    expect(await quiet(world)).toMatchObject({ head, target: 'main', harness: 'claude', model: { model: OPUS }, effort: 'high', round: 1, used: 0, sessions: { planned: 2, most: 4 } });
    expect(world.manager.list().some((meta) => meta.bot?.role === 'review')).toBe(false);
    expect(await there(companion(world))).toBe(false);
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    const [turn] = seen.reviews;
    expect(seen.reviews).toHaveLength(1);
    expect(turn!.meta.config).toMatchObject({ harness: 'claude', model: { provider: 'anthropic', model: OPUS }, effort: 'high', permissionMode: 'plan' });
    expect(turn!.meta.cwd).toContain('review-copies');
    expect(copied).toEqual(expect.arrayContaining(['add.js', 'app.txt']));
    expect(turn!.ctx.review?.gate.tools).toEqual(['Read', 'Glob', 'Grep']);
    expect(servers).toEqual([]);
    expect(turn!.text).toBe('Review the commit in this folder. Start with input/brief.md and input/diff.patch.');
    expect(reviewOf(world)).toMatchObject({ used: 1, most: 4, repair: false, rounds: [{ round: 1, why: 'first', head, independence: 'same', settings: { reported: { model: OPUS }, source: { model: 'bot', effort: 'bot' } } }] });
    // Nothing of it stays behind, and the job is as it was.
    await eventually(() => expect(world.manager.get(turn!.meta.id)?.archived).toBe(true));
    await vi.waitFor(async () => { expect(await there(turn!.meta.cwd)).toBe(false); }, { timeout: 5000 });
    expect(world.jobOf(TITLE)).toMatchObject({ sessionIds: job.sessionIds, builderSessionId: job.builderSessionId, autoTurns: 0 });
    expect(await quiet(world)).toMatchObject({ held: 'This commit has been reviewed already.' });
    await world.manager.send(chat, { text: 'How is it going?' });
    await eventually(() => expect(world.chatTurns.at(-1)).toContain('Result: Nothing found'));
  });

  it('E17: leaves no trace while nobody asks for one', async () => {
    let world = await makeWorld();
    await built(world);
    await aWhile();
    expect(world.service.snapshot()).not.toHaveProperty('reviews');
    world = await world.restart();
    expect(await there(companion(world))).toBe(false);
    expect(await there(path.join(world.dir, 'data', 'review-copies'))).toBe(false);
  });

  it('R07: sends nothing to the builder and merges nothing without leave to repair', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    await aWhile();
    expect(seen).toMatchObject({ packets: [], reviews: { length: 1 } });
    expect(reviewOf(world)?.rounds[0]?.findings).toMatchObject([{ ref: 'F1', actionable: true }]);
    expect(reviewOf(world)?.repairing).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.jobOf(TITLE)).toMatchObject({ autoTurns: 0 });
    expect(world.jobOf(TITLE).outbox).toBeUndefined();
  });

  it('E01: takes the same click twice as one, and starts nothing again after a restart', async () => {
    let world = await makeWorld();
    const { job, head } = await built(world);
    const seen = script(world, { reviews: [never] });
    await Promise.all([1, 2].map(() => world.service.reviewAction(job.id, { action: 'start', head, repair: true })));
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    const session = seen.reviews[0]!.meta;
    world = await world.restart();
    const again = script(world, {});
    expect(statuses(world)).toEqual(['interrupted']);
    expect(world.manager.get(session.id)?.archived).toBe(true);
    expect(await there(session.cwd)).toBe(false);
    await aWhile();
    expect(again).toEqual({ reviews: [], packets: [] });
    // The user starts it again: the same round, one more of its sessions.
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted', 'passed']));
    expect(reviewOf(world)).toMatchObject({ used: 2, rounds: [{ round: 1 }, { round: 1, why: 'replacement' }] });
  });

  it('E01: a restart between saving and starting starts nothing', async () => {
    let world = await makeWorld();
    const { job } = await built(world);
    script(world, {});
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await world.close();
    const saved = await file(world);
    Object.assign(saved.attempts![0]!, { status: 'queued', sessionId: undefined });
    Object.assign(saved.operations![0]!, { state: 'intent' });
    await fs.writeFile(companion(world), JSON.stringify(saved));
    world = await makeWorld({ dir: world.dir });
    const seen = script(world, {});
    await aWhile();
    expect(seen.reviews).toEqual([]);
    expect(reviewOf(world)).toMatchObject({ jobId: job.id, used: 0, rounds: [{ status: 'interrupted' }] });
  });

  it('E02: holds back while files are uncommitted, and refuses a commit nobody was shown', async () => {
    const world = await makeWorld();
    const { job, head } = await built(world);
    await fs.writeFile(path.join(job.worktree!.path, 'notes.txt'), 'later');
    expect((await quiet(world)).held).toBe('Commit these first, or they would be left out: notes.txt.');
    await fs.rm(path.join(job.worktree!.path, 'notes.txt'));
    await world.commit(job.worktree!.path, 'more.txt', 'more');
    await expect(world.service.reviewAction(job.id, { action: 'start', head, repair: false })).rejects.toThrow('another commit by now');
    expect(world.manager.list().some((meta) => meta.bot?.role === 'review')).toBe(false);
  });

  it('E02: an edit after handover changes nothing of what is reviewed', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    let read = '';
    script(world, { reviews: [async (turn) => {
      await fs.writeFile(path.join(job.worktree!.path, 'add.js'), 'broken');
      read = await fs.readFile(path.join(turn.meta.cwd, 'source/add.js'), 'utf8');
      turn.say(report(), OPUS);
    }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(read).toContain('a - b');
  });

  it('E03: a result for an older commit is history, whatever it says', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [async (turn) => { await world.commit(job.worktree!.path, 'more.txt', 'more'); turn.say(CHANGES, OPUS); await aWhile(); }] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['stale']));
    await aWhile();
    expect(reviewOf(world)).toMatchObject({ outdated: true, rounds: [{ findings: [] }] });
    expect(seen.packets).toEqual([]);
  });

  it('R04: a running reviewer keeps its settings, and a waiting one gets those of the moment it starts', async () => {
    const world = await makeWorld();
    const first = await built(world, TITLE, { effort: 'low' });
    world.chat = async ({ text, call }) => { if (text.endsWith('One more')) await call('start_job', { project: 'repo', title: 'Other', brief: 'Brief for Other' }); };
    const react = world.job;
    world.job = async (turn) => { if (turn.text.includes('Brief for Other')) await world.commit(turn.meta.cwd, 'add.js', 'export const add = 1;\n'); else await react(turn); };
    await world.manager.send(first.chat, { text: 'One more' });
    await eventually(() => expect(world.jobOf('Other').sessionIds).toHaveLength(1));
    let finish = () => undefined as void;
    const seen = script(world, { reviews: [async (turn) => { await new Promise<void>((resolve) => { finish = resolve; }); turn.say(report(), OPUS); }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    expect(await start(world, false, 'Other')).toBe('It starts once the other review is done');
    const { id: _id, createdAt: _created, updatedAt: _updated, chatSessionId: _chat, memory: _memory, ...profile } = world.state().bots[0]!;
    await world.service.update(first.botId, { ...profile, effort: 'high' });
    await aWhile(100);
    expect(seen.reviews).toHaveLength(1);
    expect(world.manager.get(seen.reviews[0]!.meta.id)?.config.effort).toBe('low');
    finish();
    await eventually(() => expect(statuses(world, 'Other')).toEqual(['passed']));
    expect(seen.reviews[1]!.meta.config.effort).toBe('high');
    expect(reviewOf(world)?.rounds[0]?.settings?.asked.effort).toBe('low');
  });

  it.each(['review', 'job', 'session'] as const)('E11: stopping the %s ends it, and nothing follows', async (what) => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [never] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    if (what === 'review') await world.service.reviewAction(job.id, { action: 'stop' });
    else if (what === 'job') await world.service.jobAction(job.id, 'stop');
    else await world.manager.interrupt(seen.reviews[0]!.meta.id);
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    await aWhile();
    expect(seen).toMatchObject({ packets: [], reviews: { length: 1 } });
    await vi.waitFor(async () => { expect(await there(seen.reviews[0]!.meta.cwd)).toBe(false); }, { timeout: 5000 });
  });

  it('N16: holds a review on a harness it can’t bound, and never takes another', async () => {
    const world = await makeWorld();
    const { job, head } = await built(world, TITLE, { jobHarness: 'pi' });
    const quote = await quiet(world);
    expect(quote).toMatchObject({ harness: 'pi' });
    expect(quote.held).toMatch(/^Waiting for a supported review session\..*Not reviewed\.$/);
    await expect(world.service.reviewAction(job.id, { action: 'start', head, repair: false })).rejects.toThrow('Waiting for a supported review session');
    expect(world.manager.list().some((meta) => meta.bot?.role === 'review')).toBe(false);
    // The job itself goes on as ever.
    await world.service.jobAction(job.id, 'drop');
    expect(world.jobOf(TITLE).ended?.outcome).toBe('dropped');
  });

  it('E07: asks once for a report it can read, then calls it inconclusive', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says('Looks good to me!'), says('Really, it is fine.')] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['inconclusive']));
    expect(seen.reviews.map(({ meta }) => meta.id)).toEqual([seen.reviews[0]!.meta.id, seen.reviews[0]!.meta.id]);
    expect(seen.reviews[1]!.text).toContain('could not be read');
    expect(seen.packets).toEqual([]);
    expect(reviewOf(world)?.used).toBe(1);
  });

  it('counts a result for nothing once its copy was changed', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [async (turn) => { const at = path.join(turn.meta.cwd, 'source/add.js'); await fs.chmod(at, 0o666); await fs.writeFile(at, 'x'); turn.say(report(), OPUS); }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
  });

  it('is interrupted by a usage limit and doesn’t start itself again', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [() => { throw new Error('success: You\'ve hit your limit'); }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
    expect(reviewOf(world)?.rounds[0]?.detail).toContain('usage limit');
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
  });

  it('lets nobody write to a reviewer, widen it or open it again', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    const { id } = seen.reviews[0]!.meta;
    await expect(world.manager.send(id, { text: 'Now fix it' })).rejects.toThrow();
    await expect((async () => world.manager.setPermissionMode(id, 'full-auto'))()).rejects.toThrow();
    expect(world.manager.get(id)?.config.permissionMode).toBe('plan');
    await world.service.reviewAction(world.jobOf(TITLE).id, { action: 'stop' });
    await eventually(() => expect(world.manager.get(id)?.archived).toBe(true));
    await expect(world.manager.send(id, { text: 'Go on' })).rejects.toThrow();
    expect(seen.reviews).toHaveLength(1);
  });
});
