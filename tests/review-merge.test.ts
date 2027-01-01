/** What a review means for the merge of its job, and what a moved target branch does to both (N06, N08 to N11). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TestedCheck } from '../src/main/git/github';
import { closeWorlds, eventually, git, makeWorld, type World } from './support/bots';
import { aWhile, built, CHANGES, OPUS, quiet, repairs, report, reviewOf, says, script, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

const CI = 'name: CI\non:\n  pull_request:\n    types: [opened, synchronize, edited]\njobs: {}\n';
/** Others merge something into main. */
const move = async (world: World, name = 'other/far.md', text = `${Math.random()}\n`) => {
  await fs.mkdir(path.dirname(path.join(world.repo, name)), { recursive: true });
  return world.commit(world.repo, name, text);
};
const tip = (world: World) => git(world.repo, 'rev-parse', 'main');
/** The bot calls the job ready, and what it is told. News it had not read comes first, and then it asks again. */
async function ready(world: World, chat: string): Promise<string> {
  for (let tries = 0; ; tries++) {
    let answer: string | undefined;
    world.chat = async ({ text, call }) => { if (text.includes('Ready?')) answer = (await call('request_merge', { job: world.jobOf(TITLE).id, summary: 'Fixes it' })).text; };
    await world.manager.send(chat, { text: 'Ready?' });
    await eventually(() => expect(answer).toBeDefined());
    if (tries > 2 || !answer!.includes('you haven’t read yet')) return answer!;
  }
}
/** Time goes on, so the app looks at GitHub again and again. */
const later = (world: World, check: () => void) => eventually(() => { world.clock.now += 100; check(); });
const cardOf = async (world: World, chat: string) => (await world.items(chat)).flatMap((item) => (item.kind === 'info' && item.mergeRequest ? [item.mergeRequest] : [])).at(-1);
/** Hosted checks that test what GitHub merges at that moment. */
function hosted(world: World) {
  const state = { base: tip(world) };
  world.github.tested.mockImplementation(async (): Promise<TestedCheck[]> => [{ name: 'test', workflow: 'CI', base: state.base }]);
  world.github.retest.mockImplementation(async (url, _head, { sha }) => { state.base = sha; return { ok: true, url }; });
  return state;
}
/** Built, reviewed without findings, and in a pull request. */
async function reviewed(world: World, merge: 'auto' | 'ask' = 'auto') {
  await move(world, '.github/workflows/ci.yml', CI);
  const made = await built(world, undefined, { merge });
  const seen = script(world, {});
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  await quiet(world);
  const pr = world.openPr(world.jobOf(TITLE));
  return { ...made, seen, pr };
}

it('N06, N08: a review survives an unconnected move, and the merge waits until GitHub has tested the two together', async () => {
  const world = await makeWorld();
  const { chat, seen, pr } = await reviewed(world);
  const checks = hosted(world);
  const base = await move(world);
  world.github.retest.mockImplementation(async (url) => ({ ok: true, url }));
  expect(await ready(world, chat)).toContain('GitHub tests them again now');
  expect(reviewOf(world)?.axes[0]?.base).toMatch(/^Reviewed on main [0-9a-f]{8}\. Still valid on [0-9a-f]{8}: no shared files\.$/);
  world.clock.now += 60_000;
  await aWhile();
  expect(world.github.retest).toHaveBeenCalledExactlyOnceWith(pr.url, pr.head, { name: 'main', sha: base }, expect.any(Function));
  expect(world.github.merge).not.toHaveBeenCalled();
  checks.base = base;
  await later(world, () => expect(world.github.merge).toHaveBeenCalledOnce());
  expect(seen.reviews).toHaveLength(1);
});

it('N08: redoes a review the move touched without a repair round, and says so at the third move', async () => {
  const world = await makeWorld();
  const { chat, seen, pr } = await reviewed(world);
  hosted(world);
  // Its own copy of the rules is part of what Standards goes by.
  await move(world, 'AGENTS.md', 'Rule one.\n');
  expect(await ready(world, chat)).toContain('the project’s rules changed. Standards is done again now');
  await eventually(() => expect(statuses(world)).toEqual(['passed', 'passed']));
  expect(reviewOf(world)?.rounds[1]).toMatchObject({ round: 1, why: 'base', target: { sha: tip(world) } });
  expect(seen.reviews[1]!.text).not.toContain('input/target.patch');
  expect(world.github.merge).not.toHaveBeenCalled();
  // Quiet for a while: the merge that was asked for goes on by itself, unless something moves again before it.
  world.github.tested.mockResolvedValue([{ name: 'test', workflow: 'CI' }]);
  await move(world);
  await later(world, () => expect(world.github.retest).toHaveBeenCalled());
  const asked = world.github.retest.mock.calls.length;
  await move(world);
  await later(world, () => expect(world.jobOf(TITLE).mergeRequest?.cardId).toBeDefined());
  expect((await cardOf(world, chat))?.reason).toContain('main moved 3 times');
  expect(world.github.retest).toHaveBeenCalledTimes(asked);
  expect(world.github.merge).not.toHaveBeenCalled();
  expect(world.prs.get(pr.url)?.state).toBe('open');
});

it('redoes two by itself, then asks; an answer that never came is no pass', async () => {
  const world = await makeWorld();
  const { chat, seen } = await reviewed(world);
  const before = world.job;
  world.job = async (turn) => { if (turn.meta.bot?.role === 'review' && seen.reviews.length === 1) { seen.reviews.push(turn); turn.say('No report.', OPUS); } else if (turn.meta.bot?.role === 'review' && seen.reviews.length === 2) turn.say('Still none.', OPUS); else await before(turn); };
  await move(world, 'AGENTS.md', 'Rule one.\n');
  expect(await ready(world, chat)).toContain('done again now');
  await eventually(() => expect(statuses(world)).toEqual(['passed', 'inconclusive']));
  await later(world, () => expect(world.jobOf(TITLE).mergeRequest?.cardId).toBeDefined());
  expect((await cardOf(world, chat))?.reason).toContain('gave no answer');
  expect(world.github.merge).not.toHaveBeenCalled();
});

it('touches no pull request of a job that asks before it merges, and says on the card what is open', async () => {
  const world = await makeWorld();
  const { chat } = await reviewed(world, 'ask');
  hosted(world);
  await move(world);
  expect(await ready(world, chat)).toContain('The user was asked');
  expect((await cardOf(world, chat))?.reason).toContain('have not been seen to test this commit together with main');
  expect(world.github.retest).not.toHaveBeenCalled();
  expect(world.github.merge).not.toHaveBeenCalled();
});

it('shows a reviewer what had changed on the target and matters to the commit', async () => {
  const world = await makeWorld();
  await built(world);
  await move(world, 'add.js', 'export const add = 0;\n');
  const seen = script(world, { reviews: [async (turn) => { expect(await fs.readFile(path.join(turn.meta.cwd, 'input/target.patch'), 'utf8')).toContain('+export const add = 0;'); turn.say(report(), OPUS); }] });
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['passed']));
  expect(seen.reviews[0]!.text).toContain('input/target.patch');
});

it('sends no merge past a review that began while GitHub was asked, and goes on after it', async () => {
  const world = await makeWorld();
  const { chat, seen, job } = await reviewed(world);
  let look = () => undefined as void;
  world.lastLook = new Promise((resolve) => { look = resolve; });
  let finish = () => undefined as void;
  const last = new Promise<void>((resolve) => { finish = resolve; });
  const before = world.job;
  world.job = async (turn) => { if (turn.meta.bot?.role !== 'review') return before(turn); seen.reviews.push(turn); await last; turn.say(report({ axis: 'spec', criteria: [{ id: 'AC1', result: 'pass', seen: 'Read.', evidence: ['add.js:1'] }] }), OPUS); };
  const asked = ready(world, chat);
  await eventually(() => expect(world.github.merge).toHaveBeenCalledOnce());
  const quote = await world.service.reviewQuote(job.id);
  await world.service.reviewAction(job.id, { action: 'start', head: quote.head!, agreement: quote.agreement, repair: false, criteria: ['It adds'] });
  look();
  expect(await asked).toContain('A review of it has just begun');
  expect(world.jobOf(TITLE).pr?.state).toBe('open');
  finish();
  await eventually(() => expect(statuses(world)).toEqual(['passed', 'passed']));
  await later(world, () => expect(world.jobOf(TITLE).mergedBy).toBe('bot'));
});

it('asks when a recheck gave no answer, or when saved reviews can’t be read', async () => {
  const world = await makeWorld();
  const { chat } = await built(world, undefined, { merge: 'auto' });
  script(world, { reviews: [says(CHANGES), says('No report.'), says('Still none.')], repair: repairs(world) });
  const act = world.job;
  world.job = (turn) => (turn.text.includes('could not be read') || /form/i.test(turn.text) && turn.meta.bot?.role === 'review' && !turn.text.startsWith('Re') ? turn.say('Still none.', OPUS) : act(turn));
  await start(world, true);
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'inconclusive']));
  await quiet(world);
  world.openPr(world.jobOf(TITLE));
  await ready(world, chat);
  await eventually(() => expect(world.jobOf(TITLE).mergeRequest?.cardId).toBeDefined());
  expect((await cardOf(world, chat))?.reason).toContain('gave no answer');
  world.service['reviews'].store.problem = 'Saved reviews could not be read.';
  expect(await world.service['reviews'].beforeMerge(world.jobOf(TITLE).id, { url: 'x', head: 'x', base: 'main' }, () => true)).toEqual({ ask: expect.stringContaining('can’t tell whether') as string });
  expect(world.github.merge).not.toHaveBeenCalled();
});

it('takes back a merge that was asked for when the pull request goes to another branch', async () => {
  const world = await makeWorld();
  const { chat, pr } = await reviewed(world);
  world.prs.set(pr.url, { ...pr, checks: 'running' });
  expect(await ready(world, chat)).toContain('still running');
  git(world.repo, 'branch', 'next');
  world.prs.set(pr.url, { ...pr, base: 'next' });
  await later(world, () => expect(world.jobOf(TITLE).mergeRequest).toBeUndefined());
  await eventually(() => expect(world.chatTurns.join('\n')).toContain('goes to next now, not to main'));
  expect(world.github.merge).not.toHaveBeenCalled();
});

it('has a review whose report is gone done again', async () => {
  const world = await makeWorld();
  await reviewed(world);
  expect((await quiet(world)).held).toBe('This commit has been reviewed already.');
  await fs.rm(path.join(world.dir, 'data', 'review-artifacts'), { recursive: true });
  expect(await quiet(world)).toMatchObject({ standards: true });
});

it('does not carry a review over to another target, and starts none by itself after a stop', async () => {
  const world = await makeWorld();
  const { chat, seen, pr, job } = await reviewed(world);
  git(world.repo, 'branch', 'next');
  world.prs.set(pr.url, { ...pr, base: 'next' });
  // Stopped while the redone one waits: from then on only the user starts one.
  const before = world.job;
  world.job = (turn) => turn.meta.bot?.role === 'review' ? (seen.reviews.push(turn), new Promise<void>(() => undefined)) : before(turn);
  expect(await ready(world, chat)).toContain('the commit was compared with main. Standards is done again now');
  await eventually(() => expect(seen.reviews).toHaveLength(2));
  await world.service.reviewAction(job.id, { action: 'stop' });
  await later(world, () => expect(world.jobOf(TITLE).mergeRequest?.cardId).toBeDefined());
  expect((await cardOf(world, chat))?.reason).toContain('gave no answer');
  await aWhile();
  expect(seen.reviews).toHaveLength(2);
  expect(world.github.merge).not.toHaveBeenCalled();
});

it('N09: a new job with a repair pushes once, after the last round, and has its checks run once', async () => {
  const world = await makeWorld();
  const remote = path.join(world.dir, 'remote.git');
  git(world.dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(remote, 'config', 'core.logAllRefUpdates', 'true');
  git(world.repo, 'remote', 'add', 'origin', remote);
  git(world.repo, 'push', '-q', 'origin', 'main');
  const { job } = await built(world, undefined, { merge: 'auto' });
  const { branch, path: cwd } = job.worktree!;
  const pushes = () => fs.readFile(path.join(remote, 'logs/refs/heads', ...branch.split('/')), 'utf8').then((log) => log.trim().split('\n').length, () => 0);
  let done = () => undefined as void;
  const last = new Promise<void>((resolve) => { done = resolve; });
  script(world, { reviews: [says(CHANGES), async ({ say }) => { await last; say(report(), OPUS); }], repair: repairs(world) });
  // As told: the builder pushes when its bot passes on that it may.
  const news: string[] = [];
  world.chat = async ({ text, call }) => {
    if (text.includes('push once')) { news.push(text); await call('message_job', { job: job.id, text: 'Push it' }); }
  };
  const act = world.job;
  world.job = async (turn) => {
    if (!turn.text.includes('Push it')) return act(turn);
    git(cwd, 'push', '-q', 'origin', branch);
    world.openPr(world.jobOf(TITLE));
    turn.say('Pushed.', OPUS);
  };
  await start(world, true);
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'running']));
  expect([await pushes(), news.length]).toEqual([0, 0]);
  done();
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed']));
  await quiet(world);
  // It goes along with the user's next message, and is saved a moment after the result.
  await eventually(() => expect(world.state().events.map(({ text }) => text).join()).toContain('push once'));
  await world.manager.send(world.state().bots[0]!.chatSessionId!, { text: 'And?' });
  await eventually(() => expect(world.jobOf(TITLE).pr?.state).toBe('open'));
  expect(await pushes()).toBe(1);
  expect(git(remote, 'rev-parse', branch)).toBe(reviewOf(world)!.rounds[1]!.head);
  expect(world.github.retest).not.toHaveBeenCalled();
});

it('N10: a finding holds the merge of a ready pull request, which stays as it is', async () => {
  const world = await makeWorld();
  const { chat } = await built(world, undefined, { merge: 'auto' });
  const pr = world.openPr(world.jobOf(TITLE));
  let finish = () => undefined as void;
  const last = new Promise<void>((resolve) => { finish = resolve; });
  script(world, { reviews: [says(CHANGES), async ({ say }) => { await last; say(report(), OPUS); }], repair: repairs(world) });
  await start(world, true);
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'running']));
  expect(await ready(world, chat)).toContain('review is not over yet');
  expect(world.github.merge).not.toHaveBeenCalled();
  expect(world.prs.get(pr.url)).toEqual(pr);
  finish();
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed']));
  world.prs.set(pr.url, { ...pr, head: reviewOf(world)!.rounds[1]!.head });
  await quiet(world);
  await ready(world, chat);
  await eventually(() => expect(world.github.merge).toHaveBeenCalledOnce());
});

it('asks the user about findings nobody repairs, instead of merging by itself', async () => {
  const world = await makeWorld();
  const { chat } = await built(world, undefined, { merge: 'auto' });
  world.openPr(world.jobOf(TITLE));
  script(world, { reviews: [says(CHANGES)] });
  await start(world);
  await eventually(() => expect(statuses(world)).toEqual(['changes']));
  await quiet(world);
  expect(await ready(world, chat)).toContain('The user was asked');
  expect((await cardOf(world, chat))?.reason).toContain('not settled');
  expect(world.github.merge).not.toHaveBeenCalled();
});

it('has the reviewer that was left out look at the current commit when the user asks', async () => {
  const world = await makeWorld();
  await built(world);
  script(world, { reviews: [says(CHANGES), ({ say }) => say(report({ axis: 'spec', inspected: ['app.txt'], criteria: [{ id: 'AC1', result: 'pass', seen: 'Read it.', evidence: ['app.txt:1'] }] }), OPUS), says(report()), ({ say }) => say(report({ axis: 'spec', criteria: [{ id: 'AC1', result: 'pass', seen: 'Read it.', evidence: ['add.js:1'] }] }), OPUS)], repair: async (turn) => {
    // Only the described test and one new file, so nothing Spec had read.
    await fs.mkdir(path.join(turn.meta.cwd, 'tests'), { recursive: true });
    await world.commit(turn.meta.cwd, 'tests/add.test.js', 'x\n');
    turn.say('F1: fixed', OPUS);
  } });
  await start(world, true, TITLE, ['It adds']);
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed', 'passed']));
  const head = git(world.repo, 'rev-parse', world.jobOf(TITLE).worktree!.branch);
  expect(reviewOf(world)?.axes[1]).toMatchObject({ why: expect.stringContaining('Not rechecked') as string });
  const quote = await quiet(world);
  expect(quote).toMatchObject({ round: 2, standards: false, again: [expect.stringContaining('Spec has only seen the earlier commit')] });
  expect(quote.judged).toBeUndefined();
  await start(world, false, TITLE, ['It adds']);
  await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed', 'passed', 'passed']));
  expect(reviewOf(world)?.rounds[3]).toMatchObject({ axis: 'spec', head, round: 2 });
  expect((await quiet(world)).held).toBe('This commit has been reviewed already.');
});

it('N11: tells jobs of a project with the draft rule to begin as a draft, others not, and lets the user’s words win', async () => {
  const world = await makeWorld();
  await move(world, 'AGENTS.md', 'Keep the PR a draft while required proof is missing.\n');
  const { job } = await built(world);
  const told = () => world.service.instructions(world.sessionOf(job))!;
  // Only proposed until the user confirms it.
  expect(await world.service.draftRules()).toEqual([{ root: world.repo, file: 'AGENTS.md', says: 'Keep the PR a draft while required proof is missing.' }]);
  expect(told()).toContain('jobs create non-draft PRs');
  world.settings.folderSessionDefaults = { [world.repo]: { pullRequests: 'draft' } };
  expect(told()).toContain('open it as a draft while proof the project asks for is missing');
  expect(told()).toContain('without another push or edit');
  expect(told()).toContain('If the task says that the user wants it ready at once, or a draft for good, that wins');
  expect(told()).not.toContain('jobs create non-draft PRs');
  for (const rule of ['push once, after the last review round', 'Write the description before that push', 'never turn a ready one into a draft']) expect(told()).toContain(rule);
  world.settings.folderSessionDefaults = { [world.repo]: { pullRequests: 'ready' } };
  expect(told()).toContain('jobs create non-draft PRs');
});
