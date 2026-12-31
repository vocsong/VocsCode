/** Reviews over restarts, usage limits and pauses: they go on, never twice, and never after the user's no (E01, E10, E11, E16, N13). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMIT_MARGIN } from '../src/shared/bot-limits';
import { jobDetail } from '../src/shared/bots';
import { closeWorlds, eventually, git, makeWorld, there, type Turn, type World } from './support/bots';
import { changeWithOldApp } from './support/bots-store-4da92f6d';
import { aWhile, built, CHANGES, companion, holdSave, isReview, never, OPUS, quiet, repairs, report, reviewOf, says, script, start, statuses, TITLE } from './support/review';
import { openWithOldApp } from './support/review-store-ab1406d4';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings'));
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
});
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const HOUR = 3_600_000;
type Act = (turn: Turn) => void | Promise<void>;
/** What the next run of the app finds: reviewers in the order they start, and a builder that answers packets. */
function next({ reviews = [], repair }: { reviews?: Act[]; repair?: Act } = {}) {
  const seen: { reviews: Turn[]; packets: Turn[]; others: Turn[] } = { reviews: [], packets: [], others: [] };
  const job: Act = async (turn) => {
    if (isReview(turn)) await (reviews[seen.reviews.push(turn) - 1] ?? says(report()))(turn);
    else if (turn.text.includes('Review packet')) { seen.packets.push(turn); await repair?.(turn); }
    else { seen.others.push(turn); turn.say('Done.', OPUS); }
  };
  return { seen, job };
}
type Saved = Record<'scopes' | 'candidates' | 'attempts' | 'operations', Record<string, unknown>[]> & { handed?: unknown; auto?: unknown };
/** Closes the app, and changes what it left, as a crash at another moment would have. */
async function closedOn(world: World, change: (saved: Saved) => void): Promise<void> {
  await world.close();
  const saved = JSON.parse(await fs.readFile(companion(world), 'utf8')) as Saved;
  change(saved);
  await fs.writeFile(companion(world), JSON.stringify(saved));
}
const act = (world: World, action: 'stop' | 'pause' | 'resume' | 'repair') => world.service.reviewAction(world.jobOf(TITLE).id, { action });
const detail = (world: World, at = 0) => reviewOf(world)?.rounds[at]?.detail;
/** Keeps whatever is saved next waiting, as a slow disk does. */
function slowDisk(store: { chain: Promise<unknown> }): () => void {
  const gate = Promise.withResolvers<void>();
  store.chain = gate.promise;
  return () => gate.resolve();
}
const disk = (world: World) => slowDisk(world.service['reviews'].store as unknown as { chain: Promise<unknown> });
const pr = (world: World) => ({ url: 'https://github.com/o/r/pull/1', head: git(world.repo, 'rev-parse', world.jobOf(TITLE).worktree!.branch), base: 'main' });
const limited = (turn: Turn, world: World, away = HOUR) => {
  const at = new Date(world.clock.now + away);
  turn.ran('git log');
  throw new Error(`success: You've hit your 5-hour limit · resets ${at.toLocaleTimeString('en-US', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).replace(/\s/g, '').toLowerCase()} (Asia/Singapore) · out of usage credits`);
};

describe('after a restart', () => {
  it('E01: one that waited for its turn runs once', async () => {
    const world = await makeWorld();
    await built(world);
    const before = script(world, {});
    vi.spyOn(world.service['jobs'], 'hasRoom').mockReturnValue(false);
    await start(world);
    await aWhile();
    expect(statuses(world)).toEqual(['queued']);
    const { seen, job } = next();
    const again = await world.restart({ job });
    await eventually(() => expect(statuses(again)).toEqual(['passed']));
    await aWhile();
    expect([before.reviews.length, seen.reviews.length, reviewOf(again)?.used]).toEqual([0, 1, 1]);
  });

  it('E01: one it was cut off in is started again once, and not a second time', async () => {
    let world = await makeWorld();
    await built(world);
    script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    world = await world.restart({ job: next({ reviews: [never] }).job });
    await eventually(() => expect(statuses(world)).toEqual(['interrupted', 'running']));
    expect(detail(world)).toContain('started again by itself, once');
    const { seen, job } = next();
    world = await world.restart({ job });
    await aWhile();
    expect(statuses(world)).toEqual(['interrupted', 'interrupted']);
    expect(detail(world, 1)).toContain('once already');
    expect(seen.reviews).toHaveLength(0);
    // The user still can.
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted', 'interrupted', 'passed']));
  });

  it('takes a report that was complete, and asks nobody again', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(CHANGES)] });
    const { reached } = holdSave(world, (state) => state.includes('"status":"changes"'));
    await start(world);
    await reached;
    const session = reviewOf(world)!.rounds[0]!.sessionId!;
    const { seen, job } = next();
    const again = await world.restart({ job });
    expect(statuses(again)).toEqual(['changes']);
    expect(reviewOf(again)?.rounds[0]?.findings).toHaveLength(1);
    await aWhile();
    expect([seen.reviews.length, seen.packets.length]).toEqual([0, 0]);
    expect(again.manager.get(session)?.archived).toBe(true);
    expect(await there(again.manager.get(session)!.cwd)).toBe(false);
  });

  it('a new commit meanwhile makes it history', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    const { cwd } = world.sessionOf(world.jobOf(TITLE));
    await world.close();
    await world.commit(cwd, 'add.js', 'export const add = 2;\n');
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect(statuses(again)).toEqual(['interrupted']);
    expect(detail(again)).toContain('another commit by now');
    expect(seen.reviews).toHaveLength(0);
  });

  it('E10: replaces a second round in that round, and sends nothing more', async () => {
    const world = await makeWorld();
    await built(world);
    const before = script(world, { reviews: [says(CHANGES), never], repair: repairs(world) });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['changes', 'running']));
    const { seen, job } = next({ reviews: [says(CHANGES)] });
    const again = await world.restart({ job });
    await eventually(() => expect(statuses(again)).toEqual(['changes', 'interrupted', 'changes']));
    await aWhile();
    expect(reviewOf(again)?.rounds.map(({ round }) => round)).toEqual([1, 2, 2]);
    expect([before.packets.length, seen.packets.length, seen.reviews.length]).toEqual([1, 0, 1]);
  });

  it('E10: starts none past the limit of the job', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await closedOn(world, ({ attempts }) => {
      const [one] = attempts;
      attempts.unshift(...Array.from({ length: 8 }, (_, at) => ({ ...one!, id: `rev_${at}`, status: 'interrupted', endedAt: 1 })));
    });
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
    expect(reviewOf(again)?.rounds).toHaveLength(9);
    expect(detail(again, 8)).toContain('All 9 review sessions');
  });

  it.each(['running', 'queued'])('E11: a stop that was still being saved as the app closed holds for one that is %s', async (status) => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [never] });
    if (status === 'queued') vi.spyOn(world.service['jobs'], 'hasRoom').mockReturnValue(false);
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual([status]));
    const release = disk(world);
    void act(world, 'stop');
    const { seen, job } = next();
    const closing = world.restart({ job });
    await aWhile(50);
    release();
    const again = await closing;
    await aWhile();
    expect(statuses(again)).toEqual(['stopped']);
    expect(seen.reviews).toHaveLength(0);
  });

  it('E11: a stop of the whole job holds, though its review never heard of it', async () => {
    const world = await makeWorld();
    const { job: { id } } = await built(world);
    script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    const saved = await fs.readFile(companion(world), 'utf8');
    await world.service.jobAction(id, 'stop');
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    await world.close();
    await fs.writeFile(companion(world), saved);
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect(statuses(again)).toEqual(['stopped']);
    expect(seen.reviews).toHaveLength(0);
  });
});

describe('E16: a repair the app closed on', () => {
  const sent = async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(CHANGES)], repair: never });
    await start(world, true);
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('sent'));
    return world;
  };

  it.each(['sent', 'intent'])('is held if the builder had it, and never sent again (%s)', async (state) => {
    let world = await sent();
    await closedOn(world, ({ operations }) => { for (const one of operations) if (one.action === 'send-repair') one.state = state; });
    for (let times = 0; times < 2; times++) {
      const { seen, job } = next();
      world = await world.restart({ job });
      await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'held', detail: expect.stringContaining('isn’t sent again') as string }));
      await aWhile();
      expect(seen.packets).toHaveLength(0);
      expect(seen.reviews).toHaveLength(0);
    }
    await expect(act(world, 'repair')).rejects.toThrow('The builder has these findings already');
  });

  it('is held and says so if nobody can tell, until the user has it sent', async () => {
    const world = await sent();
    // Its mark is nowhere in what the builder was told.
    await closedOn(world, ({ operations }) => { for (const one of operations) if (one.action === 'send-repair') Object.assign(one, { state: 'intent', id: 'op_unknown' }); });
    const { seen, job } = next({ repair: repairs(world) });
    const again = await world.restart({ job });
    await aWhile();
    expect(reviewOf(again)?.repairing).toMatchObject({ state: 'held', detail: expect.stringContaining('can’t tell') as string });
    expect(seen.packets).toHaveLength(0);
    await quiet(again);
    await act(again, 'repair');
    await eventually(() => expect(statuses(again)).toEqual(['changes', 'passed']));
    expect(seen.packets).toHaveLength(1);
  });

  it('goes on to the recheck if the builder was done', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(CHANGES)], repair: repairs(world) });
    const { reached } = holdSave(world, (state) => state.includes('confirmed by a test'));
    await start(world, true);
    await reached;
    const { seen, job } = next();
    const again = await world.restart({ job });
    await eventually(() => expect(statuses(again)).toEqual(['changes', 'passed']));
    expect([seen.packets.length, seen.reviews.length]).toEqual([0, 1]);
  });

  it('goes out once after the restart if the app closed before it had', async () => {
    const world = await makeWorld();
    await built(world);
    const before = script(world, { reviews: [says(CHANGES)] });
    const { reached, release } = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true);
    await reached;
    const { seen, job } = next({ repair: repairs(world) });
    const closing = world.restart({ job });
    await aWhile(50);
    release();
    const again = await closing;
    await eventually(() => expect(statuses(again)).toEqual(['changes', 'passed']));
    expect([before.packets.length, seen.packets.length]).toEqual([0, 1]);
  });
});

describe('N13: at a usage limit', () => {
  it('waits over a restart, lets three jobs go first, and goes on in its session', async () => {
    const world = await makeWorld();
    const { botId, chat, job: { id } } = await built(world);
    const others = ['Second', 'Third', 'Fourth'];
    const react = world.chat;
    // Its bot is at work since before the limit: an answer of the model after that would say the limit is over.
    const limit = Promise.withResolvers<void>();
    let asked = false;
    world.chat = async (turn) => {
      if (!turn.text.includes('Three more')) { await react(turn); return; }
      asked = true;
      await limit.promise;
      for (const title of others) await turn.call('start_job', { project: 'repo', title, brief: `Brief for ${title}` });
    };
    await world.manager.send(chat, { text: 'Three more' });
    await eventually(() => expect(asked).toBe(true));
    script(world, { reviews: [(turn) => limited(turn, world)] });
    await start(world);
    await eventually(() => expect(reviewOf(world)?.rounds).toMatchObject([{ status: 'queued', limit: { resetsAt: expect.any(Number) as number } }]));
    const { sessionId } = reviewOf(world)!.rounds[0]!;
    // It gave its place away.
    expect(world.service['reviews'].holds(id)).toBe(false);
    limit.resolve();
    await eventually(() => expect(world.service.snapshot().jobs).toHaveLength(4));
    await eventually(() => expect(world.manager.get(chat)?.status).toBe('idle'));

    // Whatever the user writes clears it, and going on adds nothing.
    const { autoTurns } = world.jobOf(TITLE);
    const order: string[] = [];
    let atOnce = 0;
    let most = 0;
    const again = await world.restart({
      job: async (turn) => {
        most = Math.max(most, ++atOnce);
        order.push(isReview(turn) ? 'review' : others.find((title) => turn.text.includes(title)) ?? 'other');
        await aWhile(40);
        turn.say(isReview(turn) ? report() : 'Done.', OPUS);
        atOnce--;
      }
    });
    await aWhile();
    expect(order).toEqual([]);
    expect(reviewOf(again)?.rounds).toMatchObject([{ status: 'queued', sessionId, limit: {} }]);
    expect(await there(again.manager.get(sessionId!)!.cwd)).toBe(true);
    again.clock.now += HOUR + LIMIT_MARGIN[1] + 60_000;
    await eventually(() => { again.clock.now += 1000; expect(statuses(again)).toEqual(['passed']); });
    expect(order.filter((what) => what === 'review')).toHaveLength(1);
    expect(order.at(-1)).toBe('review');
    expect([...order.slice(0, 3)].sort()).toEqual([...others].sort());
    expect(most).toBeLessThanOrEqual(3);
    expect(reviewOf(again)).toMatchObject({ used: 1, rounds: [{ sessionId }] });
    expect(again.jobOf(TITLE)).toMatchObject({ autoTurns, botId });
  });

  it('goes on once where it stopped, with the work it had, and says what cut it off', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [(turn) => limited(turn, world), says(CHANGES)] });
    await start(world);
    await eventually(() => expect(reviewOf(world)?.rounds[0]?.limit).toBeDefined());
    world.clock.now += HOUR / 2;
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    world.clock.now += HOUR;
    await eventually(() => { world.clock.now += 1000; expect(statuses(world)).toEqual(['changes']); });
    expect(seen.reviews.map(({ meta }) => meta.id)).toEqual([seen.reviews[0]!.meta.id, seen.reviews[0]!.meta.id]);
    expect(seen.reviews[1]!.text).toContain('A usage limit cut you off');
    expect(reviewOf(world)).toMatchObject({ used: 1, rounds: [{ round: 1 }] });
  });

  it('is tried at once when the user asks, and ends with its session and copy when they stop it', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [(turn) => limited(turn, world), (turn) => limited(turn, world)] });
    await start(world);
    await eventually(() => expect(reviewOf(world)?.rounds[0]?.limit).toBeDefined());
    await act(world, 'resume');
    await eventually(() => { world.clock.now += 1000; expect(seen.reviews).toHaveLength(2); });
    await eventually(() => expect(reviewOf(world)?.rounds[0]?.limit).toBeDefined());
    const { meta } = seen.reviews[0]!;
    await act(world, 'stop');
    expect(statuses(world)).toEqual(['stopped']);
    await eventually(() => expect(world.manager.get(meta.id)?.archived).toBe(true));
    await aWhile();
    expect(await there(meta.cwd)).toBe(false);
    world.clock.now += 3 * HOUR;
    await aWhile();
    expect(seen.reviews).toHaveLength(2);
  });
});

describe('a commit that was handed over', () => {
  /** Switched on, handed over, and closed before its review could start. */
  async function handed() {
    const world = await makeWorld();
    const { job } = await built(world);
    const { agreement } = await world.service.autoReviewQuote('project', world.repo);
    await world.service.setAutoReview({ scope: 'project', key: world.repo, mode: 'review', agreement });
    vi.spyOn(world.service['jobs'], 'hasRoom').mockReturnValue(false);
    await world.service['reviews'].handOver(job.builderSessionId!, git(world.repo, 'rev-parse', job.worktree!.branch));
    return world;
  }

  it('is reviewed after the restart, once', async () => {
    let world = await handed();
    const { seen, job } = next();
    world = await world.restart({ job });
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    world = await world.restart({ job });
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
  });

  it.each([
    ['the switch is off by then', (saved: Saved) => { delete saved.auto; }],
    ['it can’t be read', (saved: Saved) => { saved.handed = [{ v: 2, jobId: 7 }, 'x']; }],
    ['it is no list', (saved: Saved) => { saved.handed = 'x'; }]
  ])('is not reviewed if %s', async (_what, change) => {
    const world = await handed();
    await closedOn(world, change);
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
    expect(again.service.snapshot().problem).toBeUndefined();
    expect(reviewOf(again)).toBeUndefined();
  });

  it('is not reviewed if the user switched that off while the app closed', async () => {
    const world = await handed();
    const release = disk(world);
    void world.service.setAutoReview({ scope: 'project', key: world.repo, mode: 'off' });
    const { seen, job } = next();
    const closing = world.restart({ job });
    await aWhile(50);
    release();
    await closing;
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
  });
});

describe('Pause review', () => {
  it('lets the reviewer at work finish, then sends and starts nothing, also after a restart, until the user goes on', async () => {
    let world = await makeWorld();
    await built(world);
    const finish = Promise.withResolvers<void>();
    script(world, { reviews: [async ({ say }) => { await finish.promise; say(CHANGES, OPUS); }] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await act(world, 'pause');
    expect(reviewOf(world)?.paused).toBe(true);
    finish.resolve();
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    const { seen, job } = next({ repair: repairs(world) });
    world = await world.restart({ job });
    await aWhile();
    expect(reviewOf(world)).toMatchObject({ paused: true, repairing: { state: 'waiting' } });
    expect(seen.packets).toHaveLength(0);
    expect(world.service['reviews'].blocks(world.jobOf(TITLE).id)).toBe(true);
    expect(await world.service['reviews'].beforeMerge(world.jobOf(TITLE).id, pr(world), () => true)).toEqual({ ask: 'Its review is paused and not over yet.' });
    await act(world, 'resume');
    await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed']));
    expect(reviewOf(world)?.paused).toBeUndefined();
    expect(seen.packets).toHaveLength(1);
  });

  it('never lets a merge through by itself, also once the review has passed', async () => {
    const world = await makeWorld();
    await built(world);
    const finish = Promise.withResolvers<void>();
    script(world, { reviews: [async ({ say }) => { await finish.promise; say(report(), OPUS); }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await act(world, 'pause');
    finish.resolve();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(await world.service['reviews'].beforeMerge(world.jobOf(TITLE).id, pr(world), () => true)).toEqual({ ask: 'Its review is paused.' });
    await act(world, 'resume');
    expect(world.service['reviews'].blocks(world.jobOf(TITLE).id)).toBe(false);
  });

  it('holds when it was still being saved as the app closed, and Stop ends it for good', async () => {
    const world = await makeWorld();
    await built(world);
    vi.spyOn(world.service['jobs'], 'hasRoom').mockReturnValue(false);
    script(world, {});
    await start(world);
    const release = disk(world);
    void act(world, 'pause');
    const { seen, job } = next();
    const closing = world.restart({ job });
    await aWhile(50);
    release();
    const again = await closing;
    await aWhile();
    expect(reviewOf(again)).toMatchObject({ paused: true, rounds: [{ status: 'queued' }] });
    expect(jobDetail(again.jobOf(TITLE), 'idle')).toMatch(/^You paused its review\. Choose “Continue review” to go on\./);
    expect(seen.reviews).toHaveLength(0);
    await act(again, 'stop');
    expect(reviewOf(again)?.paused).toBeUndefined();
    await expect(act(again, 'resume')).rejects.toThrow('not waiting for you');
    await expect(act(again, 'pause')).rejects.toThrow('no review to pause');
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
  });
});

describe('an older version of the app', () => {
  it('reads what this one saved, starts nothing of it, and leaves it readable', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [(turn) => limited(turn, world)] });
    await start(world);
    await eventually(() => expect(reviewOf(world)?.rounds[0]?.limit).toBeDefined());
    await act(world, 'pause');
    await closedOn(world, (saved) => { saved.handed = [{ v: 1, jobId: world.jobOf(TITLE).id, head: 'a'.repeat(40), at: 1 }]; });
    const before = await fs.readFile(companion(world), 'utf8');
    await changeWithOldApp(path.join(world.dir, 'data', 'bots.json'), (draft) => { draft.jobs[0]!.title = TITLE; });
    expect(await fs.readFile(companion(world), 'utf8')).toBe(before);
    await openWithOldApp(companion(world));
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect(statuses(again)).toEqual(['interrupted']);
    expect(reviewOf(again)?.rounds[0]?.limit).toBeUndefined();
    expect(seen.reviews).toHaveLength(0);
    // Whoever starts it now gets a new one.
    again.clock.now += 2 * HOUR;
    await start(again);
    await eventually(() => expect(statuses(again)).toEqual(['interrupted', 'passed']));
  });
});
