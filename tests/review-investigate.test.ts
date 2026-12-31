/** Who is asked before the user when a reviewer and a builder disagree, and what that may cost and decide (R02, E06, decision 11). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, git, makeWorld, there, type Turn, type World } from './support/bots';
import { aWhile, built, CHANGES, CHECK, companion, DEFECT, FAILS, holdSave, isReview, never, OPUS, quiet, report, reviewOf, says, script, start, TITLE } from './support/review';
import { openWithAppBeforeS7 } from './support/review-store-abea48bb';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings'));
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
});
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const HOUR = 3_600_000;
type Act = (turn: Turn) => void | Promise<void>;
const CLAIM = 'because it subtracts on purpose.';
const disputes: Act = ({ say }) => say(`F1: disputed, ${CLAIM}`, OPUS);
const answer = (over: object = {}) => `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, answer: 'reproduced', because: 'It subtracts.', path: ['Call add(1, 2)', 'It returns 1 - 2'], evidence: [{ place: 'source/add.js:1', shows: 'a - b' }], notChecked: ['Whether anybody uses it'], ...over })}\n\`\`\``;
const VAGUE = report({ outcome: 'inconclusive', findings: [{ id: 'F1', classification: 'suspicion', impact: 'May be slow.', location: 'add.js:1', expected: 'fast', observed: 'not known', path: [] }] });

/** The user starts a review with the repair, and with the investigation that dialog names. */
async function begin(world: World, over: { repair?: boolean; investigate?: boolean } = {}): Promise<void> {
  const quote = await quiet(world);
  expect(quote.held).toBeUndefined();
  await world.service.reviewAction(world.jobOf(TITLE).id, { action: 'start', head: quote.head!, agreement: quote.agreement, repair: true, investigate: true, ...over });
}
/** The user presses "Look into it". */
async function look(world: World, more?: boolean): Promise<string> {
  const { id } = world.jobOf(TITLE);
  const finding = reviewOf(world)!.questions![0]!.findingId;
  const quote = await world.service.investigationQuote(id, finding);
  expect(quote.held).toBeUndefined();
  return world.service.reviewAction(id, { action: 'investigate', finding, agreement: quote.agreement, ...(more ? { more } : {}) });
}
const asked = (world: World) => reviewOf(world)?.investigations ?? [];
const results = (world: World) => asked(world).map(({ status, diagnosis }) => diagnosis?.result ?? status);
const cards = (world: World) => world.service.snapshot().decisions ?? [];
const act = (world: World, action: 'stop' | 'pause' | 'resume') => world.service.reviewAction(world.jobOf(TITLE).id, { action });
const settled = async (world: World) => { await eventually(() => expect(world.service['reviews'].isActive(world.jobOf(TITLE).id)).toBe(false)); await aWhile(); };
/** What the next run of the app finds. */
function next(...reviews: Act[]) {
  const seen: Turn[] = [];
  const job: Act = async (turn) => { if (isReview(turn)) await (reviews[seen.push(turn) - 1] ?? never)(turn); else turn.say('Done.', OPUS); };
  return { seen, job };
}

describe('R02: the investigator', () => {
  it('is a fresh session like the job’s that only reads, with one question and both sides as claims', async () => {
    const world = await makeWorld();
    const { job, head } = await built(world, TITLE, { effort: 'high' });
    const files: Record<string, string> = {};
    let during: unknown;
    const seen = script(world, { repair: disputes, reviews: [says(CHANGES), async ({ meta, ctx, say }) => {
      // Asked while it works: its session is put away right after the answer.
      during = [await ctx.mcpServers(), await there(path.join(meta.cwd, 'source')), await there(path.join(meta.cwd, '.git'))];
      for (const name of ['input/question.md', 'source/add.js']) files[name] = await fs.readFile(path.join(meta.cwd, name), 'utf8');
      say(answer(), OPUS);
    }] });
    await begin(world);
    await eventually(() => expect(results(world)).toEqual(['reproduced']));
    const { meta, ctx, text } = seen.reviews[1]!;
    const builder = world.sessionOf(job);
    expect(meta.id).not.toBe(seen.reviews[0]!.meta.id);
    expect(meta.id).not.toBe(builder.id);
    expect(meta.config).toMatchObject({ harness: builder.config.harness, effort: builder.config.effort, permissionMode: 'plan' });
    expect(meta.config.model).toEqual(builder.config.model);
    expect(meta.cwd).not.toBe(builder.cwd);
    expect(during).toEqual([[], true, false]);
    expect(text).not.toContain(CLAIM);
    expect(ctx.review?.prompt).toContain('You answer one question about one finding');
    expect(ctx.review?.gate.tools).toEqual(['Read', 'Glob', 'Grep']);
    const question = files['input/question.md']!;
    for (const part of ['Is F1 real', `bad: commit ${head}`, 'Claim of the reviewer (standards). Not a fact', 'Call add(1, 2)', 'Claim of the builder. Not a fact', CLAIM, 'What the app itself saw']) expect(question).toContain(part);
    expect(files['source/add.js']).toContain('a - b');
    await settled(world);
    // Its session and copy are gone, and the builder is still who it was.
    expect([world.manager.get(meta.id)?.archived, await there(meta.cwd)]).toEqual([true, false]);
    expect(world.jobOf(TITLE).builderSessionId).toBe(job.builderSessionId);
    expect(git(world.repo, 'rev-parse', job.worktree!.branch)).toBe(head);
  });

  it('gets one chance to correct the form, and then it is unresolved', async () => {
    const world = await makeWorld();
    await built(world);
    let turns = 0;
    script(world, { repair: disputes, reviews: [says(CHANGES), ({ say }) => { turns++; say(answer({ path: [], evidence: [{ place: 'add.js', shows: 'x' }] }), OPUS); }, ({ say }) => { turns++; say(answer({ evidence: [{ place: 'add.js:900', shows: 'x' }] }), OPUS); }] });
    await begin(world);
    await eventually(() => expect(results(world)).toEqual(['unresolved']));
    expect(turns).toBe(2);
    expect(asked(world)[0]?.diagnosis?.because).toMatch(/could not be read.*not there/);
    expect(reviewOf(world)?.used).toBe(2);
  });
});

describe('a dispute', () => {
  it('is looked into once before the user is asked, who gets one question with two answers', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { repair: disputes, reviews: [says(CHANGES), says(answer())] });
    await begin(world);
    await settled(world);
    expect(seen.reviews).toHaveLength(2);
    expect(reviewOf(world)).toMatchObject({ used: 2, investigations: [{ by: 'app', kind: 'disputed', status: 'answered', diagnosis: { basis: 'code' } }] });
    // Both sides are still there, and the opinion changed neither.
    expect(reviewOf(world)?.rounds.map(({ status }) => status)).toEqual(['changes']);
    expect(reviewOf(world)?.rounds[0]?.findings[0]).toMatchObject({ observed: '-1', answer: { said: 'disputed', reason: CLAIM } });
    expect(cards(world)).toHaveLength(1);
    expect(cards(world)[0]).toMatchObject({ recommended: 0, options: [{ label: 'Have it repaired', goesOn: true }, { label: 'Leave it as it is' }] });
    expect(cards(world)[0]?.why).toContain('Nothing was run for this.');
  });

  it('counts as one automatic turn', async () => {
    const world = await makeWorld();
    await built(world);
    const before = world.jobOf(TITLE).autoTurns;
    script(world, { repair: disputes, reviews: [says(CHANGES), says(answer())] });
    await begin(world);
    await settled(world);
    // The reviewer, the packet and the investigator.
    expect(world.jobOf(TITLE).autoTurns - before).toBe(3);
  });

  it.each([['failed as described', true], ['passed', false]])('is decided by the described test where the app saw that it %s, and no session is spent', async (_what, fails) => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says(CHANGES)], repair: async (turn) => {
      const file = path.join(turn.meta.cwd, 'tests/add.test.js');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, CHECK);
      turn.wrote(file, CHECK);
      if (fails) turn.ran('npx vitest run tests/add.test.js', `Exit code 1\n FAIL tests/add.test.js > adds\nAssertionError: ${FAILS}`, 'error');
      else turn.ran('npx vitest run tests/add.test.js', 'Tests  1 passed (1)');
      turn.say(`F1: disputed, ${CLAIM}`, OPUS);
    } });
    await begin(world);
    await settled(world);
    expect(reviewOf(world)?.rounds[0]?.findings[0]).toMatchObject({ proof: { state: fails ? 'confirmed' : 'not-failing' }, answer: { said: 'disputed' } });
    expect(seen.reviews).toHaveLength(1);
    expect([asked(world), reviewOf(world)?.questions, cards(world)]).toEqual([[], undefined, []]);
  });

  it('starts nothing by itself without a yes that named it, and is a button then', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { repair: disputes, reviews: [says(CHANGES), says(answer({ answer: 'existing', evidence: [{ place: 'app.txt:1', shows: 'It was there' }] }))] });
    await start(world, true);
    await settled(world);
    expect([seen.reviews.length, reviewOf(world)?.questions]).toEqual([1, [{ findingId: expect.any(String), kind: 'disputed' }]]);
    expect(await look(world)).toBe('A fresh session looks into it');
    await settled(world);
    expect(results(world)).toEqual(['existing']);
    expect(asked(world)[0]?.by).toBe('you');
    // It was there before, so leaving it is what is recommended. The review itself still isn't settled.
    expect(cards(world)[0]?.recommended).toBe(1);
    expect(reviewOf(world)?.rounds[0]?.status).toBe('changes');
  });

  it('gets one session by itself per job, and more only from the user, past the limit only knowingly', async () => {
    const world = await makeWorld();
    await built(world);
    const two = report({ outcome: 'changes_requested', findings: [DEFECT, { ...DEFECT, id: 'F2', impact: 'Also wrong.' }] });
    const seen = script(world, { repair: ({ say }) => say('F1: disputed, no.\nF2: disputed, no.', OPUS), reviews: [says(two), says(answer()), says(answer()), says(answer())] });
    await begin(world);
    await settled(world);
    expect(seen.reviews).toHaveLength(2);
    expect(reviewOf(world)?.questions).toMatchObject([{ again: true }, { kind: 'disputed' }]);
    const { id } = world.jobOf(TITLE);
    const [first] = reviewOf(world)!.questions!;
    const quote = await world.service.investigationQuote(id, first!.findingId);
    expect(quote).toMatchObject({ again: true, used: 2 });
    const { store } = world.service['reviews'];
    // As if seven others had been used.
    await store.update((draft) => { const [one] = draft.attempts; for (let at = 0; at < 7; at++) draft.attempts.unshift({ ...one!, id: `rev_00000000000${at}`, status: 'stale' }); });
    const full = await world.service.investigationQuote(id, first!.findingId);
    expect(full.sessions.most).toBe(0);
    const ask = { action: 'investigate' as const, finding: first!.findingId, agreement: full.agreement };
    await expect(world.service.reviewAction(id, { ...ask, agreement: quote.agreement, more: true })).rejects.toThrow('has changed');
    await expect(world.service.reviewAction(id, ask)).rejects.toThrow('All 9 review sessions');
    await world.service.reviewAction(id, { ...ask, more: true });
    await settled(world);
    expect([seen.reviews.length, reviewOf(world)?.used, reviewOf(world)?.most]).toEqual([3, 10, 10]);
  });

  it('about an older commit is history, and asks nobody anything', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { repair: disputes, reviews: [says(CHANGES), async ({ say }) => { await world.commit(world.sessionOf(world.jobOf(TITLE)).cwd, 'add.js', 'export const add = 2;\n'); say(answer(), OPUS); }] });
    await begin(world);
    await settled(world);
    expect(asked(world)[0]).toMatchObject({ status: 'stale', outdated: true });
    expect(cards(world)).toEqual([]);
  });
});

describe('E06: a suspicion without evidence', () => {
  it('is looked into once, and only noted if nobody can show it', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says(VAGUE), says(answer({ answer: 'unresolved', path: [], evidence: [{ place: 'add.js:1', shows: 'One line' }] }))] });
    await begin(world);
    await settled(world);
    expect(results(world)).toEqual(['unresolved']);
    expect([seen.packets.length, cards(world).length, seen.reviews.length]).toEqual([0, 0, 2]);
    expect((await quiet(world)).held).toBeUndefined();
  });

  it('is no question for a session where the review passed, nor is a matter of taste ever one', async () => {
    const world = await makeWorld();
    await built(world);
    const note = (classification: string, id: string) => ({ id, classification, impact: 'x', location: 'add.js:1', expected: 'y', observed: 'z', path: [] });
    const seen = script(world, { reviews: [says(report({ findings: [note('suspicion', 'F1'), note('taste', 'F2')] }))] });
    await begin(world);
    await settled(world);
    expect(reviewOf(world)?.rounds[0]?.status).toBe('passed');
    expect(seen.reviews).toHaveLength(1);
    expect(reviewOf(world)?.questions?.map(({ kind }) => kind)).toEqual(['suspicion']);
  });
});

describe('over a restart, a limit and a stop', () => {
  const working = async (second: Act = never) => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { repair: disputes, reviews: [says(CHANGES), second] });
    await begin(world);
    await eventually(() => expect(asked(world).map(({ status }) => status)).toEqual(['running']));
    return { world, seen };
  };

  it('is started again once if the app closed on it, and not a second time', async () => {
    let { world } = await working();
    world = await world.restart({ job: next(never).job });
    await eventually(() => expect(asked(world).map(({ status }) => status)).toEqual(['interrupted', 'running']));
    expect(asked(world)[0]?.detail).toContain('started again by itself, once');
    const { seen, job } = next();
    world = await world.restart({ job });
    await aWhile();
    expect(asked(world).map(({ status }) => status)).toEqual(['interrupted', 'interrupted']);
    expect(seen).toHaveLength(0);
  });

  it('takes an answer that was complete, and asks nobody again', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { repair: disputes, reviews: [says(CHANGES), says(answer())] });
    const { reached } = holdSave(world, (state) => state.includes('"status":"answered"'));
    await begin(world);
    await reached;
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect([results(again), seen.length]).toEqual([['reproduced'], 0]);
    expect(cards(again)).toHaveLength(1);
  });

  it('waits out a usage limit, and goes on in the same session', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { repair: disputes, reviews: [says(CHANGES), (turn) => {
      const at = new Date(world.clock.now + HOUR);
      turn.ran('git log');
      throw new Error(`success: You've hit your 5-hour limit · resets ${at.toLocaleTimeString('en-US', { timeZone: 'Asia/Singapore', hour: 'numeric', minute: '2-digit' }).replace(/\s/g, '').toLowerCase()} (Asia/Singapore) · out of usage credits`);
    }, says(answer())] });
    await begin(world);
    await eventually(() => expect(asked(world)[0]?.limit).toBeDefined());
    await aWhile();
    expect(seen.reviews).toHaveLength(2);
    world.clock.now += 2 * HOUR;
    await act(world, 'resume');
    await eventually(() => expect(results(world)).toEqual(['reproduced']));
    expect(seen.reviews[2]!.meta.id).toBe(seen.reviews[1]!.meta.id);
    expect(reviewOf(world)?.used).toBe(2);
  });

  it('a stop ends it for good', async () => {
    const { world, seen } = await working();
    await act(world, 'stop');
    await settled(world);
    expect(asked(world)[0]?.status).toBe('stopped');
    expect(world.manager.get(seen.reviews[1]!.meta.id)?.archived).toBe(true);
    const { seen: later, job } = next();
    await aWhile();
    const again = await world.restart({ job });
    await aWhile();
    expect([later.length, cards(again).length]).toEqual([0, 0]);
  });

  it('Stop all automation ends it, and allowing automation again starts none', async () => {
    const { world, seen } = await working();
    await world.service.stopAutomation();
    await eventually(() => expect(asked(world)[0]?.status).toBe('stopped'));
    await world.service.allowAutomation();
    await aWhile();
    expect([seen.reviews.length, asked(world).length]).toEqual([2, 1]);
  });

  it('Pause review holds it until the user goes on', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says(CHANGES), says(answer())], repair: async (turn) => { await act(world, 'pause'); await disputes(turn); } });
    await begin(world);
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('answered'));
    await aWhile();
    expect([seen.reviews.length, asked(world)]).toEqual([1, []]);
    await act(world, 'resume');
    await eventually(() => expect(results(world)).toEqual(['reproduced']));
  });
});

describe('the version before this one', () => {
  it('reads the file and keeps what it doesn’t know', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { repair: disputes, reviews: [says(CHANGES), says(answer())] });
    const { agreement } = await world.service.autoReviewQuote('project', world.repo);
    await world.service.setAutoReview({ scope: 'project', key: world.repo, mode: 'review', agreement, investigates: true });
    await begin(world);
    await settled(world);
    const before = asked(world);
    await world.close();
    const saved = JSON.parse(await fs.readFile(companion(world), 'utf8')) as Record<string, unknown>;
    expect([saved['investigations'], saved['autoInvestigates']]).toEqual([[expect.anything()], [expect.objectContaining({ scope: 'project' })]]);
    // Its own switches are read more strictly than the rest, so nothing may be added to one.
    expect(Object.keys((saved['auto'] as object[])[0]!).sort()).toEqual(['at', 'key', 'mode', 'scope', 'shown', 'v']);
    await openWithAppBeforeS7(companion(world));
    expect(JSON.parse(await fs.readFile(companion(world), 'utf8'))).toEqual(saved);
    const again = await world.restart({ job: next().job });
    expect(asked(again)).toEqual(before);
  });

  it('takes the session of an investigator for a reviewer that is over, which can’t write', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { repair: disputes, reviews: [says(CHANGES), never] });
    await begin(world);
    await eventually(() => expect(asked(world)[0]?.status).toBe('running'));
    const session = asked(world)[0]!.sessionId!;
    await world.close();
    // What that version knows of it: a session marked as a review, and no attempt with its number.
    const saved = JSON.parse(await fs.readFile(companion(world), 'utf8')) as Record<string, unknown>;
    delete saved['investigations'];
    for (const scope of saved['scopes'] as Record<string, unknown>[]) delete scope['investigates'];
    await fs.writeFile(companion(world), JSON.stringify(saved));
    const { seen, job } = next();
    const again = await world.restart({ job });
    await aWhile();
    expect(again.manager.get(session)).toMatchObject({ archived: true, bot: { role: 'review' }, config: { permissionMode: 'plan' } });
    await expect(again.manager.send(session, { text: 'Go on and change it' })).rejects.toThrow('This is a review');
    await aWhile();
    expect(seen).toHaveLength(0);
  });
});
