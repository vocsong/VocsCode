/** What follows a review: the packet to the builder, what the app saw of the repair, and the recheck. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, git, makeWorld, quiet as atRest } from './support/bots';
import { UNKNOWN_BUILDER } from '../src/main/bots/context';
import { changeWithOldApp } from './support/bots-store-4da92f6d';
import { aWhile, built, CHANGES, CHECK, companion, DEFECT, FAILS, holdSave, never, OPUS, quiet, repairs, report, reviewOf, says, script, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

describe('repair and recheck', () => {
  it('N03, R01: a defect goes to the builder once, is seen to fail and pass, and is rechecked', async () => {
    const world = await makeWorld();
    const { job, head } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES), async (turn) => { expect(await fs.readFile(path.join(turn.meta.cwd, 'input/earlier-findings.json'), 'utf8')).toContain('"seenByTheApp"'); turn.say(report(), OPUS); }], repair: repairs(world) });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed']));
    expect(seen.packets).toHaveLength(1);
    expect(seen.packets[0]!.meta.id).toBe(job.builderSessionId);
    expect(seen.packets[0]!.text).toContain(CHECK.trim());
    expect(seen.reviews[1]!.meta.id).not.toBe(seen.reviews[0]!.meta.id);
    const now = git(world.repo, 'rev-parse', job.worktree!.branch);
    expect(reviewOf(world)).toMatchObject({ used: 2, repairing: { state: 'answered', detail: '1 of 1 finding confirmed by a test the app saw fail.' }, rounds: [{ head, findings: [{ proof: { state: 'confirmed', passed: { command: 'npx vitest run tests/add.test.js' } }, answer: { said: 'fixed' } }] }, { head: now, round: 2, why: 'recheck' }] });
    expect(world.jobOf(TITLE)).toMatchObject({ autoTurns: 3, sessionIds: job.sessionIds });
    expect(world.github.merge).not.toHaveBeenCalled();
    await aWhile();
    expect(seen.reviews).toHaveLength(2);
  });

  it('N04: a run nobody saw confirms nothing, and a changed check is shown', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(CHANGES)], repair: async (turn) => {
      const file = path.join(turn.meta.cwd, 'tests/add.test.js');
      const weak = CHECK.replace('toBe(3)', 'toBe(-1)');
      turn.wrote(file, weak);
      turn.ran('npx vitest run tests/add.test.js', `Exit code 1\n FAIL tests/add.test.js > adds\n${FAILS}`, 'error');
      await world.commit(turn.meta.cwd, 'add.js', 'export const add = (a, b) => a + b;\n');
      turn.say('F1: fixed. I ran the test, and it failed as described.', OPUS);
    } });
    await start(world, true);
    await eventually(() => expect(reviewOf(world)?.rounds[0]?.findings[0]?.proof).toMatchObject({ state: 'unseen', changedTest: { described: CHECK.trim() } }));
    expect(reviewOf(world)?.repairing?.detail).toContain('0 of 1 finding confirmed');
  });

  it('starts no recheck when the builder changed nothing', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: ({ say }) => say('F1: disputed, because it subtracts on purpose.', OPUS) });
    await start(world, true);
    await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'answered' }));
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    expect(reviewOf(world)?.rounds[0]?.findings[0]?.answer).toEqual({ said: 'disputed', reason: 'because it subtracts on purpose.' });
  });

  it('E09: sends nothing when the builder is gone, though another session of the job is there', async () => {
    const world = await makeWorld();
    const { chat, job } = await built(world);
    world.chat = async ({ text, call }) => { if (text.endsWith('A second one')) await call('add_session', { job: job.id, brief: 'Look around' }); };
    await world.manager.send(chat, { text: 'A second one' });
    await eventually(() => expect(world.jobOf(TITLE).sessionIds).toHaveLength(2));
    await quiet(world);
    let finish = () => undefined as void;
    const seen = script(world, { reviews: [async (turn) => { await new Promise<void>((resolve) => { finish = resolve; }); turn.say(CHANGES, OPUS); }] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await world.manager.deleteForBot(job.builderSessionId!);
    finish();
    await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'held', detail: 'The session that built this is gone, so nothing was sent.' }));
    expect(seen.packets).toEqual([]);
    expect((await quiet(world)).held).toContain('The session that built this is gone');
  });

  it.each(['plan', 'project', 'held'] as const)('R11: rights taken away during the review hold the packet (%s)', async (what) => {
    const world = await makeWorld();
    const { botId } = await built(world);
    let finish = () => undefined as void;
    const seen = script(world, { reviews: [async (turn) => { await new Promise<void>((resolve) => { finish = resolve; }); turn.say(CHANGES, OPUS); }] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    const { id: _id, createdAt: _created, updatedAt: _updated, chatSessionId: _chat, memory: _memory, ...profile } = world.state().bots[0]!;
    if (what === 'plan') await world.service.update(botId, { ...profile, permissionMode: 'plan' });
    else if (what === 'project') world.settings.folders = [];
    else Object.assign(world.state().bots[0]!, { held: true });
    finish();
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('held'));
    await aWhile();
    expect(seen.packets).toEqual([]);
  });

  it('E10: ends after the second round, whatever that found', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES), says(report({ outcome: 'changes_requested', findings: [{ ...DEFECT, id: 'F2' }] }))], repair: repairs(world) });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['changes', 'changes']));
    await aWhile();
    expect(seen).toMatchObject({ packets: { length: 1 }, reviews: { length: 2 } });
    await world.commit(job.worktree!.path, 'more.txt', 'more');
    expect((await quiet(world)).held).toBe('Both review rounds of this job are used.');
  });

  it('E10: the job’s own limit comes first', async () => {
    let world = await makeWorld();
    await built(world);
    await world.close();
    // The bot has carried it on eight times by itself: the review is the ninth, the packet the tenth, and nothing is left for a recheck.
    const bots = path.join(world.dir, 'data', 'bots.json');
    const saved = JSON.parse(await fs.readFile(bots, 'utf8')) as { jobs: { autoTurns: number }[] };
    saved.jobs[0]!.autoTurns = 8;
    await fs.writeFile(bots, JSON.stringify(saved));
    world = await makeWorld({ dir: world.dir });
    const seen = script(world, { reviews: [says(CHANGES)], repair: repairs(world) });
    await start(world, true);
    await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'answered' }));
    expect(world.jobOf(TITLE).autoTurns).toBe(10);
    await aWhile();
    expect(seen).toMatchObject({ packets: { length: 1 }, reviews: { length: 1 } });
    expect(reviewOf(world)?.repairing?.detail).toContain('used up its automatic turns');
    expect((await quiet(world)).held).toContain('used up its automatic turns');
  });

  it('E11: a stop during the repair starts no recheck', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: never });
    await start(world, true);
    await eventually(() => expect(seen.packets).toHaveLength(1));
    await world.service.jobAction(job.id, 'stop');
    await world.commit(job.worktree!.path, 'more.txt', 'more');
    await aWhile();
    expect(reviewOf(world)?.repairing?.state).toBe('held');
    expect(seen.reviews).toHaveLength(1);
  });

  it('sends findings later when the user asks, and only once', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: ({ say }) => say('F1: disputed, because.', OPUS) });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    await world.service.reviewAction(job.id, { action: 'repair' });
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('answered'));
    await expect(world.service.reviewAction(job.id, { action: 'repair' })).rejects.toThrow('already');
    await aWhile();
    expect(seen.packets).toHaveLength(1);
  });

  it('N05: an old version in between loses nothing, and nothing is sent twice', async () => {
    let world = await makeWorld();
    const { job } = await built(world);
    let seen = script(world, { reviews: [says(CHANGES)], repair: never });
    await start(world, true);
    await eventually(() => expect(seen.packets).toHaveLength(1));
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('sent'));
    await world.close();
    const before = await fs.readFile(companion(world), 'utf8');
    await changeWithOldApp(path.join(world.dir, 'data', 'bots.json'), (draft) => { draft.jobs[0]!.title = 'Renamed'; });
    expect(await fs.readFile(companion(world), 'utf8')).toBe(before);
    world = await makeWorld({ dir: world.dir });
    seen = script(world, {});
    await eventually(() => expect(reviewOf(world, 'Renamed')?.repairing?.state).toBe('held'));
    // Only now can it be seen that nothing is sent, however slow the PC is.
    await aWhile();
    await atRest(world);
    expect(seen).toEqual({ reviews: [], packets: [] });
    expect(world.jobOf('Renamed').builderSessionId).toBe(job.builderSessionId);
    expect(reviewOf(world, 'Renamed')).toMatchObject({ used: 1, repairing: { state: 'held' }, rounds: [{ status: 'changes', findings: [{ ref: 'F1' }] }] });
  });

  it('N05: a packet that can’t go at once is not kept anywhere, and goes once later', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    let finish = () => undefined as void;
    const react = world.job;
    world.job = async (turn) => { if (turn.text.includes('Mine first')) await new Promise<void>((resolve) => { finish = resolve; }); else await react(turn); };
    const seen = script(world, { reviews: [says(CHANGES)], repair: ({ say }) => say('F1: disputed, because.', OPUS) });
    const save = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true);
    await save.reached;
    await world.manager.send(job.builderSessionId!, { text: 'Mine first' });
    await eventually(() => expect(world.manager.get(job.builderSessionId!)?.status).toBe('running'));
    save.release();
    await aWhile();
    expect(seen.packets).toEqual([]);
    expect(await fs.readFile(path.join(world.dir, 'data', 'bots.json'), 'utf8')).not.toContain('Review packet');
    finish();
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('answered'));
    expect(seen.packets).toHaveLength(1);
  });

  it.each(['commit', 'stop'] as const)('E02, E11: a %s at the last moment keeps the packet from going', async (what) => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    const save = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true);
    await save.reached;
    const stopped = what === 'stop' ? world.service.reviewAction(job.id, { action: 'stop' }) : world.commit(job.worktree!.path, 'more.txt', 'more');
    await aWhile(50);
    save.release();
    await stopped;
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('held'));
    await aWhile();
    expect(seen.packets).toEqual([]);
    expect(world.jobOf(TITLE).autoTurns).toBe(1);
  });

  it('E11: a stop while the packet is on its way keeps it from being sent', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    const deliver = world.manager.deliverBot.bind(world.manager);
    let send = () => undefined as void;
    let reach = () => undefined as void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const held = new Promise<void>((resolve) => { send = resolve; });
    vi.spyOn(world.manager, 'deliverBot').mockImplementation(async (...args) => { if (args[0] === job.builderSessionId) { reach(); await held; } return deliver(...args); });
    await start(world, true);
    await reached;
    await world.service.reviewAction(job.id, { action: 'stop' });
    send();
    await aWhile();
    expect(seen.packets).toEqual([]);
    expect(reviewOf(world)?.repairing?.state).toBe('held');
    expect(world.jobOf(TITLE).autoTurns).toBe(1);
  });

  it('E11: a stop while the packet is being written to disk keeps it from being sent', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    const { store } = world.service['reviews'];
    const update = store.update.bind(store);
    let stopped: Promise<string> | undefined;
    store.update = (change) => update((draft) => {
      const result = change(draft);
      if (draft.operations.some(({ action }) => action === 'send-repair')) stopped ??= world.service.reviewAction(job.id, { action: 'stop' });
      return result;
    });
    await start(world, true);
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('held'));
    await stopped;
    await aWhile();
    expect(seen.packets).toEqual([]);
  });

  it('waits while somebody else writes in the job’s folder, and then sends the findings once', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: ({ say }) => say('F1: disputed, because.', OPUS) });
    expect(world.manager.leases.acquireSync({ sessionId: 'mine', title: 'Mine', cwd: job.worktree!.path, mode: 'write' })).toMatchObject({ ok: true });
    // An attempt counts as an automatic turn from before it is refused until that is taken back, so this looks once each one is over.
    const refused: { turns: number; kept: unknown; packets: number }[] = [];
    const { jobs } = world.service['reviews'] as unknown as { jobs: { message(...args: unknown[]): Promise<string> } };
    const message = jobs.message.bind(jobs);
    jobs.message = async (...args) => {
      try { return await message(...args); } catch (error) { refused.push({ turns: world.jobOf(TITLE).autoTurns, kept: world.jobOf(TITLE).outbox, packets: seen.packets.length }); throw error; }
    };
    await start(world, true);
    await eventually(() => expect(refused.length).toBeGreaterThanOrEqual(3));
    for (const after of refused) expect(after).toEqual({ turns: 1, kept: undefined, packets: 0 });
    expect(statuses(world)).toEqual(['changes']);
    expect(seen.packets).toEqual([]);
    expect(reviewOf(world)?.repairing).toEqual({ state: 'waiting' });
    world.manager.leases.release('mine');
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('answered'));
    expect(seen.packets).toHaveLength(1);
    expect(seen.packets[0]!.meta.id).toBe(job.builderSessionId);
    expect(world.jobOf(TITLE).autoTurns).toBe(2);
  });

  it('writes the packet again when files changed while it was saved', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: ({ say }) => say('F1: disputed, because.', OPUS) });
    const save = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true);
    await save.reached;
    await fs.writeFile(path.join(job.worktree!.path, 'app.txt'), 'mine\n');
    save.release();
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('answered'));
    expect(seen.packets).toHaveLength(1);
    expect(seen.packets[0]!.text).toContain('- app.txt');
    expect(world.jobOf(TITLE).autoTurns).toBe(2);
  });

  it('E09: a builder that goes at the last moment leaves nothing waiting for another session', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    script(world, { reviews: [says(CHANGES)] });
    const save = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true);
    await save.reached;
    await world.manager.deleteForBot(job.builderSessionId!);
    save.release();
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('held'));
    await aWhile();
    expect(world.jobOf(TITLE).outbox).toBeUndefined();
  });

  it('E11: a stop while the repair is being judged starts no recheck', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: repairs(world) });
    const save = holdSave(world, (state) => /"send-repair"[^}]*"state":"done"/.test(state));
    await start(world, true);
    await save.reached;
    const stopped = world.service.reviewAction(job.id, { action: 'stop' });
    await aWhile(50);
    save.release();
    await stopped;
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
  });

  it('B-48: a session that add_session opened in the builder’s place gets no findings', async () => {
    const world = await makeWorld();
    const { chat, job } = await built(world);
    let finish = () => undefined as void;
    const seen = script(world, { reviews: [async (turn) => { await new Promise<void>((resolve) => { finish = resolve; }); turn.say(CHANGES, OPUS); }] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await world.manager.deleteForBot(job.builderSessionId!);
    world.chat = async ({ text, call }) => { if (text.endsWith('Go on')) await call('add_session', { job: job.id, brief: 'Carry it on' }); };
    await world.manager.send(chat, { text: 'Go on' });
    await eventually(() => expect(world.jobOf(TITLE).sessionIds).toHaveLength(2));
    finish();
    await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'held', detail: 'The session that built this is gone, so nothing was sent.' }));
    expect(seen.packets).toEqual([]);
  });

  it('tells a builder nobody can name from one that is gone', async () => {
    let world = await makeWorld();
    await built(world);
    await world.close();
    const bots = path.join(world.dir, 'data', 'bots.json');
    await fs.writeFile(bots, (await fs.readFile(bots, 'utf8')).replace(/"builderSessionId":\s*"[^"]+"/, `"builderSessionId":"${UNKNOWN_BUILDER}"`));
    world = await makeWorld({ dir: world.dir });
    expect((await quiet(world)).held).toContain('can’t tell which session built this');
  });

  it('N05: an unreadable file turns reviews off and leaves the file and the job alone', async () => {
    let world = await makeWorld();
    const { job } = await built(world);
    await world.close();
    await fs.writeFile(companion(world), '{"version":2,"future":true}');
    world = await makeWorld({ dir: world.dir });
    expect(world.service.snapshot().reviewProblem).toBeTruthy();
    expect((await world.service.reviewQuote(job.id)).held).toBe(world.service.snapshot().reviewProblem);
    await world.service.jobAction(job.id, 'drop');
    expect(await fs.readFile(companion(world), 'utf8')).toBe('{"version":2,"future":true}');
  });
});
