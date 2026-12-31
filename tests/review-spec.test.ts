/** The second review, which checks the user's criteria: beside the first one, blind to it, and with one repair for both. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, git, makeWorld, type Turn, type World } from './support/bots';
import { aWhile, built, CHANGES, CHECK, DEFECT, FAILS, holdSave, NAMED, never, OPUS, quiet, report, reviewOf, says, script, spec, start, statuses, TITLE, UNMET } from './support/review';
import { overallStatus } from '../src/shared/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

const TWO = ['It adds two numbers', 'It is called sum'];
const ran = (world: World, title = TITLE) => reviewOf(world, title)?.rounds.map(({ axis, round, status }) => `${axis} ${round} ${status}`);
/** What the bot will hear of it with its next turn. */
const told = (world: World) => world.state().events.map(({ text }) => text).join('\n');
/** Everything a reviewer could read or was told. */
async function given({ meta, text, ctx }: Turn): Promise<string> {
  const files = await fs.readdir(meta.cwd, { recursive: true, withFileTypes: true });
  return [text, ctx.review?.prompt, ...await Promise.all(files.filter((entry) => entry.isFile()).map(async (entry) => `${entry.name}\n${await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8')}`))].join('\n');
}
/** Adds both tests, sees both fail, repairs, sees both pass and commits. */
const repairsBoth = (world: World, also: (cwd: string) => Promise<void> = async () => undefined) => async (turn: Turn) => {
  const { cwd } = turn.meta;
  await fs.mkdir(path.join(cwd, 'tests'), { recursive: true });
  for (const [name, text] of [['tests/add.test.js', CHECK], ['tests/name.test.js', NAMED]] as const) { await fs.writeFile(path.join(cwd, name), text); turn.wrote(path.join(cwd, name), text); }
  turn.ran('npx vitest run tests/add.test.js', `Exit code 1\n FAIL tests/add.test.js > adds\nAssertionError: ${FAILS}`, 'error');
  turn.ran('npx vitest run tests/name.test.js', `Exit code 1\n FAIL tests/name.test.js > is named sum\nAssertionError: ${UNMET.test.failsWith}`, 'error');
  const fixed = 'export const add = (a, b) => a + b;\nexport const sum = add;\n';
  turn.wrote(path.join(cwd, 'add.js'), fixed);
  for (const name of ['add', 'name']) turn.ran(`npx vitest run tests/${name}.test.js`, 'Tests  1 passed (1)');
  await also(cwd);
  git(cwd, 'add', '-A');
  await world.commit(cwd, 'add.js', fixed);
  turn.say('Standards-F1: fixed\nSpec-F1: fixed', OPUS);
};

describe('the Spec reviewer', () => {
  it('R02: runs like the job, in a session and a copy of its own, and is told nothing of the Standards result', async () => {
    const world = await makeWorld();
    const { job } = await built(world, TITLE, { model: { provider: 'anthropic', model: OPUS }, effort: 'high' });
    const read: string[] = [];
    const seen = script(world, { reviews: [
      async (turn) => { read.push(await given(turn)); turn.say(report({ outcome: 'changes_requested', findings: [{ ...DEFECT, impact: 'SECRET-OF-STANDARDS' }] }), OPUS); },
      async (turn) => { read.push(await given(turn)); turn.say(spec(['pass', 'pass']), OPUS); }
    ] });
    await start(world, false, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 changes', 'spec 1 passed']));
    const [first, second] = seen.reviews.map(({ meta }) => meta);
    expect(second!.id).not.toBe(first!.id);
    expect(second!.cwd).not.toBe(first!.cwd);
    expect(second!.config).toMatchObject({ harness: 'claude', model: { model: OPUS }, effort: 'high', permissionMode: 'plan' });
    expect(seen.reviews[1]!.ctx.review?.gate.tools).toEqual(['Read', 'Glob', 'Grep']);
    expect(read[1]).not.toMatch(/SECRET-OF-STANDARDS|earlier-findings\.json\n/);
    expect(read[1]).toContain('- AC2: It is called sum');
    expect(read[0]).not.toContain('It is called sum');
    expect(reviewOf(world)?.rounds[1]).toMatchObject({ why: 'first', independence: 'same', settings: { asked: { model: { model: OPUS }, effort: 'high' }, source: { model: 'bot', effort: 'bot' }, reported: { model: OPUS } } });
    expect(world.jobOf(TITLE)).toMatchObject({ sessionIds: job.sessionIds, autoTurns: 2 });
  });

  it('is left out without criteria, which is said and is no pass', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, {});
    await start(world);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed']));
    expect(reviewOf(world)?.axes).toEqual([{ axis: 'standards', id: reviewOf(world)!.rounds[0]!.id }, { axis: 'spec', why: 'No criteria were given to check it against.' }]);
  });

  it('R12: another job goes on while both reviews run, one after the other', async () => {
    const world = await makeWorld();
    const { chat } = await built(world, TITLE, { maxWorkingJobs: 2 });
    world.chat = async ({ text, call }) => { if (text.endsWith('One more')) await call('start_job', { project: 'repo', title: 'Other', brief: 'Brief for Other' }); };
    const react = world.job;
    world.job = async (turn) => { if (turn.text.includes('Brief for Other')) { await world.commit(turn.meta.cwd, 'other.js', 'export const other = 1;\n'); turn.say('Other is built.', OPUS); } else await react(turn); };
    let live = 0;
    const ends: (() => void)[] = [];
    const held = (text: string) => async (turn: Turn) => { expect(++live).toBe(1); await new Promise<void>((resolve) => { ends.push(resolve); }); live--; turn.say(text, OPUS); };
    script(world, { reviews: [held(report()), held(spec(['pass', 'pass']))] });
    await start(world, false, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 running', 'spec 1 queued']));
    await world.manager.send(chat, { text: 'One more' });
    await eventually(() => expect(world.jobOf('Other').sessionIds).toHaveLength(1));
    await quiet(world, 'Other');
    expect(git(world.repo, 'show', `${world.jobOf('Other').worktree!.branch}:other.js`)).toContain('other = 1');
    expect(ran(world)).toEqual(['standards 1 running', 'spec 1 queued']);
    ends[0]!();
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 running']));
    expect(world.jobOf('Other').sessionIds).toHaveLength(1);
    ends[1]!();
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 passed']));
    expect(reviewOf(world, 'Other')).toBeUndefined();
  });

  it('E04: new criteria for the same commit are a new revision, and only Spec looks again', async () => {
    const world = await makeWorld();
    await built(world);
    const read: string[] = [];
    const seen = script(world, { reviews: [says(report()), says(spec(['pass'])), async (turn) => { read.push(await given(turn)); turn.say(spec(['pass', 'fail']), OPUS); }] });
    await start(world, false, TITLE, TWO.slice(0, 1));
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 passed']));
    expect(await quiet(world)).toMatchObject({ held: 'This commit has been reviewed already.', revisable: true, standards: false, judged: TWO.slice(0, 1), criteria: TWO.slice(0, 1) });
    await expect(start(world, false, TITLE, TWO.slice(0, 1))).rejects.toThrow('has been reviewed already');
    await start(world, false, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 passed', 'spec 1 changes']));
    const review = reviewOf(world)!;
    expect(seen.reviews).toHaveLength(3);
    expect(read[0]).toContain('- AC2: It is called sum');
    expect(review.rounds[2]).toMatchObject({ why: 'criteria', head: review.rounds[0]!.head, criteria: [{ text: TWO[0], result: 'pass' }, { text: TWO[1], result: 'fail', evidence: ['F1'] }], findings: [{ fails: ['AC2'] }] });
    // The earlier answer is history with the words it was given for, and decides nothing any more.
    expect(review.rounds[1]!.criteria).toMatchObject([{ text: TWO[0] }]);
    expect(review.axes.map(({ id }) => id)).toEqual([review.rounds[0]!.id, review.rounds[2]!.id]);
    expect(overallStatus(review)).toBe('changes');
    await eventually(() => expect(told(world)).toContain('Standards: Nothing found; Spec: Changes needed, 1 finding'));
  });

  it('E04: findings under criteria that were changed repair nothing', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(report()), says(spec(['pass', 'fail'])), says(spec(['pass']))] });
    await start(world, false, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 changes']));
    await start(world, true, TITLE, TWO.slice(0, 1));
    await eventually(() => expect(ran(world)?.at(-1)).toBe('spec 1 passed'));
    await world.service.reviewAction(job.id, { action: 'repair' });
    await aWhile();
    expect(seen).toMatchObject({ packets: [], reviews: { length: 3 } });
    expect(overallStatus(reviewOf(world)!)).toBe('passed');
  });

  it.each([['Standards', report(), spec(['pass', 'fail'])], ['Spec', CHANGES, spec(['pass', 'pass'])]])('E05: a pass from one never hides what the other found (%s passes)', async (who, first, second) => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(first), says(second)] });
    await start(world, false, TITLE, TWO);
    await eventually(() => expect(statuses(world)?.slice().sort()).toEqual(['changes', 'passed']));
    expect(overallStatus(reviewOf(world)!)).toBe('changes');
    await eventually(() => expect(told(world)).toContain(`Standards: ${who === 'Standards' ? 'Nothing found; Spec: Changes needed, 1 finding' : 'Changes needed, 1 finding; Spec: Nothing found'}`));
  });

  it('E08: one packet holds the findings of both, each is answered for itself, and both look again', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const read: string[] = [];
    const again = (text: string) => async (turn: Turn) => { read.push(await fs.readFile(path.join(turn.meta.cwd, 'input/earlier-findings.json'), 'utf8')); turn.say(text, OPUS); };
    const seen = script(world, { reviews: [says(CHANGES), async (turn) => { await aWhile(); expect(seen.packets).toEqual([]); turn.say(spec(['pass', 'fail']), OPUS); }, again(report()), again(spec(['pass', 'pass']))], repair: repairsBoth(world) });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 changes', 'spec 1 changes', 'standards 2 passed', 'spec 2 passed']));
    expect(seen.packets).toHaveLength(1);
    const [{ text, meta }] = seen.packets as [Turn];
    expect(meta.id).toBe(job.builderSessionId);
    for (const part of ['## Standards-F1 · defect', '## Spec-F1 · criterion not met (AC2)', CHECK.trim(), NAMED.trim(), '- AC2: It is called sum']) expect(text).toContain(part);
    expect(reviewOf(world)).toMatchObject({
      used: 4, repairing: { state: 'answered', detail: '2 of 2 findings confirmed by a test the app saw fail.' },
      rounds: [{ findings: [{ ref: 'F1', proof: { state: 'confirmed' }, answer: { said: 'fixed' } }] }, { findings: [{ ref: 'F1', proof: { state: 'confirmed' }, answer: { said: 'fixed' } }] }, { why: 'recheck' }, { why: 'recheck' }]
    });
    // Each gets its own earlier findings and not the other's.
    expect(read[0]).toContain('Wrong sums.');
    expect(read[0]).not.toContain('Nobody finds it.');
    expect(read[1]).toContain('Nobody finds it.');
    expect(read[1]).not.toContain('Wrong sums.');
    expect(world.jobOf(TITLE).autoTurns).toBe(5);
  });

  it('E08: waits with the packet while one review gave no answer, unless the user wants it sent', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES), () => { throw new Error('It crashed'); }], repair: ({ say }) => say('F1: disputed, because.', OPUS) });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 changes', 'spec 1 interrupted']));
    await aWhile();
    expect(seen.packets).toEqual([]);
    expect(reviewOf(world)?.repairing).toBeUndefined();
    expect(overallStatus(reviewOf(world)!)).toBe('changes');
    // Reviewing again only asks the one that is missing.
    expect(await quiet(world)).toMatchObject({ standards: false, round: 1, repairable: true });
    await world.service.reviewAction(job.id, { action: 'repair' });
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('answered'));
    expect(seen.packets).toHaveLength(1);
  });

  /** The builder adds the described test and changes only these files. */
  const changes = (change: (cwd: string) => Promise<void>) => async (turn: Turn) => {
    const { cwd } = turn.meta;
    await fs.mkdir(path.join(cwd, 'tests'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'tests/name.test.js'), NAMED);
    await change(cwd);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', 'Repair');
    turn.say('F1: fixed', OPUS);
  };
  const readsApp = (text: string) => text.replace('"inspected":["add.js"]', '"inspected":["app.txt"]');
  it('leaves out a review that passed, when nothing its pass rests on was touched', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(report()), says(readsApp(spec(['pass', 'fail']))), says(spec(['pass', 'pass']))], repair: changes((cwd) => fs.writeFile(path.join(cwd, 'app.txt'), 'sum\n')) });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 changes', 'spec 2 passed']));
    const review = reviewOf(world)!;
    expect(review.axes).toMatchObject([{ id: review.rounds[0]!.id, why: 'Not rechecked: the repair changed no file of the reviewed commit, and none that this review had read.' }, { id: review.rounds[2]!.id }]);
    expect(overallStatus(review)).toBe('passed');
  });

  // Standards never named add.js, which the commit changed. Its pass covers it all the same.
  it.each([
    ['changes', (cwd: string) => fs.writeFile(path.join(cwd, 'add.js'), 'export const sum = 1;\n')], ['removes', (cwd: string) => fs.rm(path.join(cwd, 'add.js'))],
    ['renames', (cwd: string) => fs.rename(path.join(cwd, 'add.js'), path.join(cwd, 'sum.js'))]
  ])('keeps no pass when the repair %s a file of the reviewed commit, whatever that review named', async (_what, change) => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(readsApp(report())), says(spec(['pass', 'fail'])), ({ say }) => say(readsApp(report()), OPUS), says('Nothing.')], repair: changes(change) });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)?.slice(0, 3)).toEqual(['standards 1 passed', 'spec 1 changes', 'standards 2 passed']));
  });

  it('has everybody look again when Git can’t tell what the repair touched', async () => {
    const world = await makeWorld();
    await built(world);
    const { store } = world.service['reviews'];
    script(world, { reviews: [says(report()), says(readsApp(spec(['pass', 'fail']))), says(report()), says(spec(['pass', 'pass']))], repair: changes(async (cwd) => {
      await fs.writeFile(path.join(cwd, 'app.txt'), 'sum\n');
      // The commit the change was measured from is no longer to be found.
      await store.update((draft) => { for (const candidate of draft.candidates) candidate.mergeBase = 'f'.repeat(40); });
    }) });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 changes', 'standards 2 passed', 'spec 2 passed']));
    expect(world.log).toHaveBeenCalledWith('warn', expect.stringContaining('files of the repair'));
  });

  it('E11: a stop between the two reviews starts no second one', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    const save = holdSave(world, (state) => state.includes('"changes"'));
    await start(world, true, TITLE, TWO);
    await save.reached;
    const stopped = world.service.reviewAction(job.id, { action: 'stop' });
    save.release();
    await stopped;
    await eventually(() => expect(ran(world)?.[1]).toBe('spec 1 stopped'));
    await aWhile();
    expect(seen).toMatchObject({ reviews: { length: 1 }, packets: [] });
  });

  it('B-52, E11: stopping the job ends the reviewer that runs and the one that waits, each as a session of its own', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [never] });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 running', 'spec 1 queued']));
    const reviewer = seen.reviews[0]!.meta.id;
    await world.service.jobAction(job.id, 'stop');
    await eventually(() => expect(ran(world)).toEqual(['standards 1 stopped', 'spec 1 stopped']));
    await eventually(() => expect(world.manager.get(reviewer)?.archived).toBe(true));
    await aWhile();
    expect(seen).toMatchObject({ reviews: { length: 1 }, packets: [] });
    // Only the job's own sessions are handed over to have their processes ended.
    expect(world.endStarted.mock.calls.map(([ids]) => ids)).toEqual([job.sessionIds]);
    expect(job.sessionIds).not.toContain(reviewer);
    expect(world.jobOf(TITLE)).toMatchObject({ stopped: true });
  });

  it('B-52, E11: stopping the job keeps findings from going that both reviewers have, also later', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES), says(spec(['pass', 'fail']))] });
    const save = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true, TITLE, TWO);
    await save.reached;
    const stopped = world.service.jobAction(job.id, 'stop');
    await aWhile(50);
    save.release();
    await stopped;
    // The stop doesn't wait for the packet to be settled. Then a moment more, so one that goes late is still seen.
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('held'));
    await aWhile();
    expect(seen).toMatchObject({ reviews: { length: 2 }, packets: [] });
    expect(reviewOf(world)?.repairing?.state).toBe('held');
    expect(world.jobOf(TITLE).outbox).toBeUndefined();
  });

  it('E11: a stop while the packet for both is being saved keeps it from going', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES), says(spec(['pass', 'fail']))] });
    const save = holdSave(world, (state) => state.includes('"send-repair"'));
    await start(world, true, TITLE, TWO);
    await save.reached;
    const stopped = world.service.reviewAction(job.id, { action: 'stop' });
    await aWhile(50);
    save.release();
    await stopped;
    // The stop doesn't wait for the packet to be settled. Then a moment more, so one that goes late is still seen.
    await eventually(() => expect(reviewOf(world)?.repairing?.state).toBe('held'));
    await aWhile();
    expect(seen).toMatchObject({ reviews: { length: 2 }, packets: [] });
    expect(reviewOf(world)?.repairing?.state).toBe('held');
  });

  it('R04: the second reviewer is held to the address that was agreed to as well', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [(turn) => {
      world.settings.providers = [{ id: 'anthropic', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid', enabled: true, hasApiKey: false, models: [] }];
      turn.say(report(), OPUS);
    }] });
    await start(world, false, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 interrupted']));
    expect(reviewOf(world)?.rounds[1]?.detail).toContain('would now go to Gateway');
    expect(seen.reviews).toHaveLength(1);
    expect(overallStatus(reviewOf(world)!)).toBe('interrupted');
  });

  it('E04: criteria are those of the click, and a click on an old quote starts nothing once they were changed', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(report()), says(spec(['pass']))] });
    const quote = await quiet(world);
    const click = (criteria: string[]) => world.service.reviewAction(job.id, { action: 'start', head: quote.head!, agreement: quote.agreement, repair: false, criteria });
    await click(TWO.slice(0, 1));
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 passed']));
    await quiet(world);
    await expect(click(TWO)).rejects.toThrow('has changed since you saw it');
    expect(reviewOf(world)?.rounds[1]?.criteria).toMatchObject([{ text: TWO[0] }]);
    expect(seen.reviews).toHaveLength(2);
  });

  it('looks again at a file nobody had read', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(report({ inspected: ['app.txt'] })), says(spec(['pass', 'fail'])), says(report()), says(spec(['pass', 'pass']))], repair: repairsBoth(world, async (cwd) => { await fs.writeFile(path.join(cwd, 'new.js'), 'x\n'); }) });
    await start(world, true, TITLE, TWO);
    await eventually(() => expect(ran(world)).toEqual(['standards 1 passed', 'spec 1 changes', 'standards 2 passed', 'spec 2 passed']));
  });

  it('N12: 5 are planned and 9 the limit, new commits reset neither, and then the app asks', async () => {
    const world = await makeWorld();
    const { job, chat } = await built(world);
    const seen = script(world, { reviews: Array.from({ length: 12 }, () => never) });
    expect((await quiet(world)).sessions).toEqual({ planned: 5, most: 9 });
    for (let used = 1; used <= 9; used++) {
      await start(world, false, TITLE, []);
      await eventually(() => expect(statuses(world)?.at(-1)).toBe('running'));
      await world.service.reviewAction(job.id, { action: 'stop' });
      await eventually(() => expect(statuses(world)?.at(-1)).toBe('stopped'));
      await world.commit(job.worktree!.path, 'more.txt', `${used}`);
      expect(await quiet(world)).toMatchObject({ used, sessions: { planned: Math.max(0, 5 - used), most: 9 - used } });
    }
    await expect(start(world, false, TITLE, TWO)).rejects.toThrow('All 9 review sessions of this job are used.');
    expect(seen.reviews).toHaveLength(9);
    await start(world, false, TITLE, TWO, true);
    await eventually(() => expect(seen.reviews).toHaveLength(10));
    expect(reviewOf(world)).toMatchObject({ used: 11, most: 11 });
    await world.service.reviewAction(job.id, { action: 'stop' });
    await eventually(() => expect(statuses(world)?.slice(-2)).toEqual(['stopped', 'stopped']));
    // Each reviewer is an automatic step, and those are used up by ten. A word of the user starts them afresh.
    // That was for this once. The second one never opened a session, so it was not used.
    await world.manager.send(chat, { text: 'Go on' });
    await eventually(() => expect(world.jobOf(TITLE).autoTurns).toBe(0));
    expect((await quiet(world)).sessions.most).toBe(1);
    await expect(start(world, false, TITLE, TWO)).rejects.toThrow('Only 1 of the 11 review sessions of this job is left.');
  });
});
