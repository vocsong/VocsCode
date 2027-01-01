/** Stop all automation: nothing starts by itself any more, over restarts too, and only the user lets it go on. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, git, makeWorld, withJob, type World } from './support/bots';
import { aWhile, built, CHANGES, never, OPUS, report, reviewOf, says, script, start, statuses } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings'));
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
});
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const switchFile = (world: World) => path.join(world.dir, 'data', 'bot-automation.json');
const stopped = (world: World) => world.service.snapshot().automation;

describe('Stop all automation', () => {
  it('is off until the user stops it, and saves nothing before that', async () => {
    const world = await makeWorld();
    expect(stopped(world)).toBeUndefined();
    expect(world.service.isAutomationStopped).toBe(false);
    await expect(fs.stat(switchFile(world))).rejects.toThrow();
  });

  it('ends a review and its repair, holds over a restart, and brings nothing back once it is allowed again', async () => {
    let world = await makeWorld();
    await built(world);
    script(world, { reviews: [never] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await world.service.stopAutomation();
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    expect(reviewOf(world)?.rounds[0]?.detail).toBe('You stopped all automation.');
    const turns: string[] = [];
    world = await world.restart({ job: ({ text, say }) => { turns.push(text); say(report(), OPUS); } });
    expect(stopped(world)).toEqual({ at: expect.any(Number) as number });
    await world.service.allowAutomation();
    await aWhile();
    expect(stopped(world)).toBeUndefined();
    expect([statuses(world), turns]).toEqual([['stopped'], []]);
    world = await world.restart();
    expect(stopped(world)).toBeUndefined();
  });

  it('holds back a job that is to start and news for the bot, and lets both go on afterwards', async () => {
    const world = await makeWorld();
    const gate = Promise.withResolvers<void>();
    world.job = async ({ text, say }) => { if (text.includes('Brief for First')) await gate.promise; say('Done.'); };
    const { botId, chat } = await withJob(world, 'First', { maxWorkingJobs: 1 });
    const react = world.chat;
    world.chat = async (turn) => { if (turn.text.includes('Now Second')) await turn.call('start_job', { project: 'repo', title: 'Second', brief: 'Brief for Second' }); else await react(turn); };
    await world.manager.send(chat, { text: 'Now Second' });
    await eventually(() => expect(world.jobOf('Second').botId).toBe(botId));
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    const told = world.chatTurns.length;
    await world.service.stopAutomation();
    gate.resolve();
    await aWhile(500);
    expect(world.jobOf('Second').sessionIds).toEqual([]);
    expect(world.chatTurns).toHaveLength(told);
    expect(await world.service['wakes'].checkIn(botId)).toBe('skipped');
    await world.service.allowAutomation();
    await eventually(() => expect(world.jobOf('Second').sessionIds).toHaveLength(1));
    await eventually(() => expect(world.chatTurns.length).toBeGreaterThan(told));
  });

  it('still does what the user asks for themselves, and refuses a bot that goes by older words', async () => {
    const world = await makeWorld();
    const { chat } = await withJob(world, 'First');
    await eventually(() => expect(world.chatTurns.length).toBeGreaterThan(1));
    const gate = Promise.withResolvers<void>();
    const said: boolean[] = [];
    world.chat = async ({ text, call }) => {
      if (text.includes('Before it')) await gate.promise;
      if (/Before it|After it/.test(text)) said.push((await call('start_job', { project: 'repo', title: `Job ${said.length}`, brief: 'x' })).ok);
    };
    await world.manager.send(chat, { text: 'Before it' });
    await eventually(() => expect(world.chatTurns.at(-1)).toContain('Before it'));
    world.clock.now += 1000;
    await world.service.stopAutomation();
    gate.resolve();
    await eventually(() => expect(said).toEqual([false]));
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));
    world.clock.now += 1000;
    await world.manager.send(chat, { text: 'After it' });
    await eventually(() => expect(said).toEqual([false, true]));
    await eventually(() => expect(world.jobOf('Job 1').sessionIds).toHaveLength(1));
    expect(world.service.snapshot().jobs.map(({ title }) => title)).not.toContain('Job 0');
  });

  it('merges nothing by itself, but asks', async () => {
    const world = await makeWorld();
    world.job = async ({ meta, say }) => { await world.commit(meta.cwd, 'fix.txt', 'fixed\n'); world.openPr(world.jobOf('First'), { checks: 'running' }); say('Opened it.'); };
    const requested = () => world.jobOf('First').mergeRequest;
    world.chat = async ({ text, call }) => {
      // The report can come in while the bot still reads of the pull request.
      for (let tries = 0; tries < 2 && text.startsWith('Updates from') && !requested(); tries++) await call('request_merge', { job: world.jobOf('First').id, summary: 'Fixes it' });
    };
    await withJob(world, 'First', { merge: 'auto' });
    await eventually(() => expect(requested()).toBeDefined());
    await world.service.stopAutomation();
    for (const [url, pr] of world.prs) world.prs.set(url, { ...pr, checks: 'passed' });
    await eventually(() => { world.clock.now += 100; expect(requested()?.reason).toBe('You stopped all automation, so nothing is merged by itself.'); });
    await aWhile();
    expect(world.github.merge).not.toHaveBeenCalled();
  });

  it('refuses what would go on by itself after a review, until it is allowed', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    await world.service.stopAutomation();
    world.clock.now += 1000;
    // Their own click is no automation.
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    await aWhile();
    expect(seen.packets).toHaveLength(0);
    await expect(world.service.reviewAction(job.id, { action: 'repair' })).rejects.toThrow('stopped all automation');
    await expect(world.service['reviews'].handOver(job.builderSessionId!, git(world.repo, 'rev-parse', job.worktree!.branch))).rejects.toThrow('stopped all automation');
  });

  it.each([['broken', '{'], ['of another kind', '{"version":2,"stopped":false,"at":1}']])('counts as stopped if its file is %s, and says why', async (_what, text) => {
    let world = await makeWorld();
    await world.close();
    await fs.writeFile(switchFile(world), text);
    world = await world.restart();
    expect(stopped(world)?.problem).toContain('could not read');
    expect(await fs.readFile(switchFile(world), 'utf8')).toBe(text);
    await world.service.allowAutomation();
    expect(stopped(world)).toBeUndefined();
    world = await world.restart();
    expect(stopped(world)).toBeUndefined();
  });

  it('holds when it was still being saved as the app closed', async () => {
    const world = await makeWorld();
    const gate = Promise.withResolvers<void>();
    world.service['ctx'].automation['chain'] = gate.promise;
    void world.service.stopAutomation();
    const closing = world.restart();
    await aWhile(50);
    gate.resolve();
    expect(stopped(await closing)).toBeDefined();
  });

  it('counts though it can’t be saved, says so, and tries again', async () => {
    const world = await makeWorld();
    await fs.mkdir(switchFile(world));
    await expect(world.service.stopAutomation()).rejects.toThrow('could not be saved');
    expect(stopped(world)).toBeDefined();
    await fs.rmdir(switchFile(world));
    await eventually(() => expect(world.service['ctx'].automation['unsaved']).toBe(false));
    expect(JSON.parse(await fs.readFile(switchFile(world), 'utf8'))).toMatchObject({ stopped: true });
  });
});
