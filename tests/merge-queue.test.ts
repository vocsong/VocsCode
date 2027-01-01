/** Pull requests in order: N20, N21 and Q03 of the integration queue, and what an older app makes of its records. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergeItem, MergeOperation } from '../src/shared/merge-queue';
import type { PrFacts } from '../src/main/git/github';
import { SETTLES_MS } from '../src/main/integration/operations';
import { MergeQueue, UNCLEAR } from '../src/main/integration/queue';
import { ReviewStore } from '../src/main/review/store';
import { closeWorlds, eventually, git, makeWorld, quiet, type World } from './support/bots';
import { companion, file, never, OPUS, report, reviewOf, says, script, start, statuses } from './support/review';
import { openWithAppBeforeS14 } from './support/review-store-4033ad1d';
import { createTempDirs } from './support/temp-dir';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

const MINUTE = 60_000;
/** Asks to merge these jobs, one after the other, whenever its turn says so. */
function asks(titles: readonly string[], when: string | RegExp, answers: string[] = []): World['chat'] {
  return async ({ text, call }) => {
    if (!text.match(when)) return;
    for (const title of titles) for (let tries = 0; tries < 3; tries++) {
      const [, id] = new RegExp(`(job_[0-9a-f]+) · ${title}`).exec(text) ?? [undefined, ids.get(title)];
      const answer = (await call('request_merge', { job: id, summary: `Merges ${title}` })).text;
      answers.push(`${title}: ${answer}`);
      if (!answer.includes('you haven’t read yet')) break;
    }
  };
}
const ids = new Map<string, string>();

/** One bot that may merge, and a finished job with a pull request for each title. */
async function ready(world: World, titles: readonly string[], checks: PrFacts['checks'] = 'passed'): Promise<{ chat: string; prs: Record<string, PrFacts> }> {
  const bot = await world.service.create(world.profile({ merge: 'auto' }));
  const chat = bot.chatSessionId!;
  world.job = async ({ text, meta, say }) => {
    const title = titles.find((entry) => text.includes(`Brief for ${entry}`));
    if (title) await world.commit(meta.cwd, `${title}.txt`, `${title}\n`);
    say('Built.', OPUS);
  };
  world.chat = async ({ text, call }) => { if (text === 'Begin') for (const title of titles) await call('start_job', { project: 'repo', title, brief: `Brief for ${title}` }); };
  await world.manager.send(chat, { text: 'Begin' });
  await eventually(() => { for (const title of titles) expect(Object.keys(world.jobOf(title).seenTurns)).toHaveLength(1); });
  await quiet(world);
  for (const title of titles) ids.set(title, world.jobOf(title).id);
  const prs = Object.fromEntries(titles.map((title) => [title, world.openPr(world.jobOf(title), { checks })]));
  return { chat, prs };
}
async function request(world: World, chat: string, titles: readonly string[]): Promise<string[]> {
  const answers: string[] = [];
  world.chat = asks(titles, 'Ready?', answers);
  await world.manager.send(chat, { text: 'Ready?' });
  await eventually(() => expect(titles.every((title) => answers.some((answer) => answer.startsWith(`${title}:`) && !answer.includes('you haven’t read yet')))).toBe(true));
  return answers;
}
const set = (world: World, url: string, over: Partial<PrFacts>) => world.prs.set(url, { ...world.prs.get(url)!, ...over });
const later = (world: World, check: () => void) => eventually(() => { world.clock.now += 100; check(); });
const sent = (world: World) => world.github.merge.mock.calls.map(([{ url }]) => Number(url.split('/').at(-1)));
const line = (world: World) => world.service.snapshot().mergeQueue?.waiting ?? [];
const waits = (world: World, title: string) => line(world).find(({ jobId }) => jobId === ids.get(title));
const saved = async (world: World) => (await file(world)) as unknown as { mergeItems: MergeItem[]; mergeOperations: MergeOperation[] };
const cardsIn = async (world: World, chat: string) => (await world.items(chat)).flatMap((entry) => entry.kind === 'info' && entry.mergeRequest ? [entry.mergeRequest] : []);
/** GitHub does it, and its answer never arrives. */
const loses = (world: World, { does = true, hangs = false } = {}) => {
  const merge = world.github.merge.getMockImplementation()!;
  world.github.merge.mockImplementationOnce(async (wish, wanted) => {
    if (does) await merge(wish, wanted); else if (!wanted()) return { ok: false };
    if (hangs) await new Promise(() => undefined);
    return { ok: false, output: 'Incomplete response.' };
  });
};

describe('N20', () => {
  it('merges three in order over a restart, each once, while the held one waits with its reason', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat, prs } = await ready(world, ['one', 'two', 'three'], 'running');
    await request(world, chat, ['one', 'two', 'three']);
    await world.service.jobAction(ids.get('two')!, 'ask');
    await eventually(() => expect(line(world).map(({ jobId, place }) => [jobId, place])).toEqual([[ids.get('one'), 1], [ids.get('two'), 2], [ids.get('three'), 3]]));
    set(world, prs['one']!.url, { checks: 'passed' });
    await later(world, () => expect(world.jobOf('one').ended?.outcome).toBe('landed'));
    const places = (await saved(world)).mergeItems.filter(({ jobId }) => jobId !== ids.get('one')).map(({ jobId, at }) => [jobId, at]);

    const again = await world.restart({ chat: asks(['two', 'three'], /call request_merge again/) });
    set(again, prs['two']!.url, { checks: 'passed' });
    set(again, prs['three']!.url, { checks: 'passed' });
    await later(again, () => expect(again.jobOf('three').ended?.outcome).toBe('landed'));
    await later(again, () => expect(waits(again, 'two')).toEqual({ jobId: ids.get('two'), target: 'main', why: 'This job asks before it is merged.' }));
    expect([...sent(world), ...sent(again)]).toEqual([1, 3]);
    expect(again.prs.get(prs['two']!.url)?.state).toBe('open');
    expect(places).toHaveLength(2);
    await eventually(() => expect((again.service['jobs'].reviews!.store.current.mergeItems as MergeItem[]).map(({ jobId, at }) => [jobId, at]), 'its place is the one it had').toEqual(places.slice(0, 1)));
    const { mergeOperations } = await saved(again);
    expect(mergeOperations.map(({ url, head, state }) => [url, head, state])).toEqual([prs['one']!, prs['three']!].map(({ url, head }) => [url, head, 'landed']));
  });

  it('lets the one that asked first go first, whoever was ready sooner while another one merged', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat, prs } = await ready(world, ['one', 'two', 'three'], 'running');
    await request(world, chat, ['one', 'two', 'three']);
    const gate = Promise.withResolvers<void>();
    world.lastLook = gate.promise;
    const looked = (title: string) => later(world, () => expect(world.github.preview).toHaveBeenCalledWith(prs[title]!.url));
    set(world, prs['one']!.url, { checks: 'passed' });
    await later(world, () => expect(sent(world)).toEqual([1]));
    set(world, prs['three']!.url, { checks: 'passed' });
    await looked('three');
    set(world, prs['two']!.url, { checks: 'passed' });
    await looked('two');
    expect(sent(world), 'one at a time').toEqual([1]);
    gate.resolve();
    await later(world, () => expect(sent(world)).toEqual([1, 2, 3]));
    await eventually(() => expect(world.jobOf('three').ended?.outcome).toBe('landed'));
  });
});

describe('N21', () => {
  it('takes a merge by hand of the same pull request for what it is', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat } = await ready(world, ['one']);
    // Between the app's look and the preview of the merge.
    world.github.preview.mockImplementation(async (url) => { set(world, url, { state: 'merged' }); return { error: 'Only open, non-draft pull requests can be merged.' }; });
    expect(await request(world, chat, ['one'])).toContain('one: It was merged on GitHub meanwhile.');
    expect(world.jobOf('one')).toMatchObject({ mergedBy: 'you', ended: { outcome: 'landed' } });
    expect(sent(world)).toEqual([]);
    expect(await cardsIn(world, chat)).toEqual([]);
  });

  it('brings a reviewed one up to date after a merge by hand, keeps its turn meanwhile, and merges each once', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    await fs.mkdir(path.join(world.repo, '.github/workflows'), { recursive: true });
    await world.commit(world.repo, '.github/workflows/ci.yml', 'name: CI\non:\n  pull_request:\n    types: [opened, synchronize, edited]\njobs: {}\n');
    const { chat, prs } = await ready(world, ['one', 'two']);
    script(world, { reviews: [says(report({ inspected: ['one.txt'] }))] });
    await start(world, false, 'one');
    await eventually(() => expect(statuses(world, 'one')).toEqual(['passed']));
    await quiet(world);
    const tested = { base: git(world.repo, 'rev-parse', 'main') };
    world.github.tested.mockImplementation(async () => [{ name: 'test', workflow: 'CI', base: tested.base }]);
    // Somebody merges something else on GitHub.
    const tip = await world.commit(world.repo, 'theirs.md', 'Theirs.\n');
    const answers = await request(world, chat, ['one', 'two']);
    expect(answers.findLast((answer) => answer.startsWith('one:'))).toContain('GitHub tests them again now');
    expect(answers.at(-1)).toContain('two: It waits its turn: “one” is being brought up to date with main and goes first.');
    expect(waits(world, 'two')).toMatchObject({ place: 2, why: 'It waits its turn: “one” is being brought up to date with main and goes first.' });
    expect(world.github.retest).toHaveBeenCalledExactlyOnceWith(prs['one']!.url, prs['one']!.head, { name: 'main', sha: tip }, expect.any(Function));
    tested.base = tip;
    await later(world, () => expect(world.jobOf('two').ended?.outcome).toBe('landed'));
    expect(sent(world)).toEqual([1, 2]);
    expect(await cardsIn(world, chat)).toEqual([]);
  });

  it('holds nobody up for one that is never brought up to date, or that has to ask', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat } = await ready(world, ['one', 'two']);
    const { reviews } = world.service['jobs'];
    const before = reviews!.beforeMerge.bind(reviews);
    vi.spyOn(reviews!, 'beforeMerge').mockImplementation(async (id, pr, may) => id === ids.get('one') ? { wait: 'GitHub tests it again now.', keeps: true } : before(id, pr, may));
    await request(world, chat, ['one', 'two']);
    await quiet(world);
    expect(sent(world)).toEqual([]);
    world.clock.now += 46 * MINUTE;
    await later(world, () => expect(sent(world)).toEqual([2]));
    await world.service.jobAction(ids.get('one')!, 'ask');
    await later(world, () => expect(waits(world, 'one')?.why).toBe('GitHub tests it again now.'));
  });
});

describe('Q03', () => {
  it('finds the merge GitHub accepted when only its answer was lost', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat, prs } = await ready(world, ['one']);
    loses(world);
    set(world, prs['one']!.url, { mergeCommit: 'c'.repeat(40) });
    expect(await request(world, chat, ['one'])).toContain('one: Merged.');
    expect(world.jobOf('one')).toMatchObject({ mergedBy: 'bot', ended: { outcome: 'landed' } });
    expect(sent(world)).toEqual([1]);
    expect(await cardsIn(world, chat)).toEqual([]);
    expect((await saved(world)).mergeOperations).toMatchObject([{ state: 'landed', sent: true, head: prs['one']!.head, landed: 'c'.repeat(40) }]);
  });

  it('sends nothing else to that branch before it knows, and nothing twice', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat, prs } = await ready(world, ['one', 'two']);
    loses(world, { does: false });
    const answers = await request(world, chat, ['one', 'two']);
    expect(answers.join('\n')).toContain('one: The merge was sent, and GitHub has not confirmed it. It is not sent again.');
    expect(answers.join('\n')).toContain('two: It waits its turn: GitHub has not said yet what became of the merge of “one”.');
    await quiet(world);
    expect(sent(world)).toEqual([1]);
    // It had got it after all.
    set(world, prs['one']!.url, { state: 'merged' });
    await later(world, () => expect(world.jobOf('two').ended?.outcome).toBe('landed'));
    expect(world.jobOf('one').mergedBy).toBe('bot');
    expect(sent(world)).toEqual([1, 2]);
  });

  it('asks the user when GitHub did not merge it, instead of sending it again', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat } = await ready(world, ['one']);
    loses(world, { does: false });
    await request(world, chat, ['one']);
    world.clock.now += 4 * MINUTE;
    await later(world, () => expect(world.jobOf('one').mergeRequest?.cardId).toBeDefined());
    expect(await cardsIn(world, chat)).toMatchObject([{ reason: 'It could not be merged for you: Incomplete response.' }]);
    expect(sent(world)).toEqual([1]);
  });

  it('knows after a crash between sent and confirmed that it was merged', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat, prs } = await ready(world, ['one']);
    loses(world, { hangs: true });
    world.chat = asks(['one'], 'Ready?');
    await world.manager.send(chat, { text: 'Ready?' });
    await eventually(() => expect(world.prs.get(prs['one']!.url)?.state).toBe('merged'));
    expect((await saved(world)).mergeOperations).toMatchObject([{ state: 'intent', head: prs['one']!.head }]);
    const again = await world.restart();
    await eventually(() => expect(again.jobOf('one')).toMatchObject({ mergedBy: 'bot', ended: { outcome: 'landed' } }));
    expect([...sent(world), ...sent(again)]).toEqual([1]);
    expect(await cardsIn(again, chat)).toEqual([]);
    expect((await saved(again)).mergeOperations).toMatchObject([{ state: 'landed' }]);
  });

  it('sends it once more after a crash only when GitHub surely never merged it and the bot asks again', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat } = await ready(world, ['one']);
    loses(world, { does: false, hangs: true });
    world.chat = asks(['one'], 'Ready?');
    await world.manager.send(chat, { text: 'Ready?' });
    await eventually(() => expect(sent(world)).toEqual([1]));
    await world.service['reviews'].store.flush();
    const answers: string[] = [];
    const again = await world.restart({ chat: asks(['one'], /call request_merge again|Ready\?/, answers) });
    await again.manager.send(chat, { text: 'Ready?' });
    await eventually(() => expect(answers.at(-1)).toContain('It is not sent again'));
    await quiet(again);
    expect(sent(again)).toEqual([]);
    again.clock.now += 4 * MINUTE;
    await later(again, () => expect(again.jobOf('one')).toMatchObject({ mergedBy: 'bot', ended: { outcome: 'landed' } }));
    expect(sent(again)).toEqual([1]);
    expect((await saved(again)).mergeOperations.map(({ state }) => state)).toEqual(['failed', 'landed']);
  });
});

it('changes nothing as long as it is off: no record, no order, and a card when GitHub’s answer is lost', async () => {
  const world = await makeWorld();
  const { chat } = await ready(world, ['one', 'two']);
  expect(await request(world, chat, ['one'])).toContain('one: Merged.');
  loses(world, { does: false });
  await request(world, chat, ['two']);
  expect(await cardsIn(world, chat)).toMatchObject([{ reason: 'It could not be merged for you: Incomplete response.' }]);
  expect(world.service.snapshot().mergeQueue).toBeUndefined();
  await expect(fs.access(companion(world))).rejects.toThrow();
});

it('approves nothing: a bot that asks still asks, and Stop all automation holds every merge', async () => {
  const world = await makeWorld();
  await world.service.setMergeQueue(true);
  const { chat } = await ready(world, ['one', 'two']);
  await world.service.jobAction(ids.get('one')!, 'ask');
  await request(world, chat, ['one']);
  await world.service.stopAutomation();
  await request(world, chat, ['two']);
  await quiet(world);
  expect((await cardsIn(world, chat)).map(({ reason }) => reason)).toEqual(['This job asks before it is merged.', 'You stopped all automation, so nothing is merged by itself.']);
  expect(sent(world)).toEqual([]);
  expect((await file(world))['mergeOperations']).toBeUndefined();
});

it.each(['stop', 'pause'] as const)('merges nothing that the user holds back with %s while it waits its turn', async (how) => {
  const world = await makeWorld();
  await world.service.setMergeQueue(true);
  const { chat, prs } = await ready(world, ['one', 'two'], 'running');
  await request(world, chat, ['one', 'two']);
  const gate = Promise.withResolvers<void>();
  world.lastLook = gate.promise;
  for (const title of ['one', 'two']) {
    set(world, prs[title]!.url, { checks: 'passed' });
    await later(world, () => expect(world.github.preview).toHaveBeenCalledWith(prs[title]!.url));
  }
  expect(sent(world), 'the first is going out, the second waits').toEqual([1]);
  if (how === 'stop') await world.service.stopAutomation();
  else {
    script(world, { reviews: [never] });
    await start(world, false, 'two');
    await eventually(() => expect(statuses(world, 'two')).toEqual(['running']));
    await world.service.reviewAction(ids.get('two')!, { action: 'pause' });
  }
  gate.resolve();
  const reason = how === 'stop' ? 'You stopped all automation, so nothing is merged by itself.' : 'Its review is paused and not over yet.';
  await later(world, () => expect(world.jobOf('two').mergeRequest?.reason).toBe(reason));
  expect(sent(world)).toEqual([1]);
  expect(world.prs.get(prs['two']!.url)?.state).toBe('open');
  expect((await saved(world)).mergeOperations.map(({ jobId }) => jobId), 'none was begun for it').toEqual([ids.get('one')]);
});

it('asks the user instead of merging when the merge can’t be written down first', async () => {
  const world = await makeWorld();
  await world.service.setMergeQueue(true);
  const { chat } = await ready(world, ['one']);
  const { store } = world.service['reviews'];
  const update = store.update.bind(store);
  store.update = async (change) => { const draft = structuredClone(store.current); change(draft as never); if (JSON.stringify(draft).includes('"intent"')) throw new Error('The disk is full.'); return update(change); };
  await request(world, chat, ['one']);
  expect(await cardsIn(world, chat)).toMatchObject([{ reason: 'It could not be merged for you: The disk is full.' }]);
  expect(sent(world)).toEqual([]);
});

describe('a computer that sleeps between saving a merge and sending it', () => {
  const url = 'https://github.com/o/r/pull/1';
  const head = 'a'.repeat(40);
  const SLEPT = 60 * MINUTE;
  const clock = { now: 1000 };
  const open = async (dir: string) => {
    const store = new ReviewStore(dir);
    await store.load();
    const facts: PrFacts = { url, number: 1, state: 'open', head, base: 'main', checks: 'passed', merge: 'ready', conflicts: false, comments: [] };
    const queue = new MergeQueue({ store: () => store, facts: async () => facts, now: () => clock.now, warn: () => (error) => { throw error; }, stands: () => true, titleOf: String });
    return { queue, facts, states: () => queue.operations.open(() => true).map(({ state }) => state), turn: () => queue.enter({ jobId: 'job_1', url, head, base: 'main', at: 1 }) };
  };
  const tempDir = createTempDirs('vocs-merge-sleep-');

  it('gives GitHub its time from when the answer was lost', async () => {
    const { queue, facts, states, turn } = await open(tempDir());
    const answer = await (await turn()).send(async (wanted) => { clock.now += SLEPT; wanted(); return { ok: false, output: 'no answer' }; }, () => true);
    expect(answer).toBe(UNCLEAR);
    clock.now += SETTLES_MS - 1;
    await queue.saw('job_1', facts);
    expect(states()).toEqual(['unclear']);
    clock.now += 1;
    await queue.saw('job_1', facts);
    expect(states()).toEqual([]);
    expect(queue.operations.last('job_1')).toMatchObject({ state: 'failed', detail: 'no answer' });
  });

  it('gives GitHub its time from the next start when the app was closed before the answer', async () => {
    const dir = tempDir();
    const first = await open(dir);
    const went = Promise.withResolvers<void>();
    void (await first.turn()).send((wanted) => { clock.now += SLEPT; wanted(); went.resolve(); return new Promise(() => undefined); }, () => true);
    await went.promise;
    await first.queue.saw('job_1', first.facts);
    expect(first.states(), 'GitHub has it right now').toEqual(['intent']);
    const again = await open(dir);
    await again.queue.saw('job_1', again.facts);
    expect(again.states()).toEqual(['intent']);
    clock.now += SETTLES_MS;
    await again.queue.saw('job_1', again.facts);
    expect(again.queue.operations.last('job_1')).toMatchObject({ state: 'failed' });
  });
});

describe('version 2 of the companion file', () => {
  it('is read, changed and written back by the app before it, which loses and refuses nothing', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat, prs } = await ready(world, ['one', 'two']);
    script(world, { reviews: [says(report({ inspected: ['two.txt'] }))] });
    await start(world, false, 'two');
    await eventually(() => expect(statuses(world, 'two')).toEqual(['passed']));
    await quiet(world);
    await request(world, chat, ['one']);
    set(world, prs['two']!.url, { checks: 'running' });
    await request(world, chat, ['two']);
    await quiet(world);
    const reviews = reviewOf(world, 'two');
    await world.close();
    const before = await saved(world);
    expect([before.mergeItems.length, before.mergeOperations.length]).toEqual([1, 1]);
    await openWithAppBeforeS14(companion(world), (state) => { state.scopes[0]!.updatedAt += 1; });
    const { scopes: _scopes, ...kept } = await file(world);
    const { scopes: _before, ...had } = before as unknown as Record<string, unknown>;
    expect(kept).toEqual(had);
    const again = await world.restart();
    expect(again.service.snapshot().mergeQueue?.on).toBe(true);
    expect(reviewOf(again, 'two')).toEqual(reviews);
  });

  it('merges nothing by itself on records it can’t read, leaves them as they are, and keeps reviews on', async () => {
    const world = await makeWorld();
    await world.service.setMergeQueue(true);
    const { chat } = await ready(world, ['one']);
    await world.close();
    const later = [{ v: 1, id: 'merge_x', state: 'of a later version' }];
    await fs.writeFile(companion(world), JSON.stringify({ ...await file(world), mergeOperations: later }));
    const again = await world.restart();
    expect(again.service.snapshot()).toMatchObject({ mergeQueue: { on: true, problem: expect.stringContaining('can’t be read') as string } });
    expect(again.service.snapshot().reviewProblem).toBeUndefined();
    await request(again, chat, ['one']);
    expect((await cardsIn(again, chat)).at(-1)?.reason).toContain('can’t be read by this version');
    expect(sent(again)).toEqual([]);
    expect((await file(again))['mergeOperations']).toEqual(later);
  });
});
