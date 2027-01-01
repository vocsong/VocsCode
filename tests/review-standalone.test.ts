/** Reviews the user asks for outside a bot's job, from what they are shown to the result: the real services, Git and files, with the model scripted. */
import { createHash } from 'node:crypto';
import { promises as fs, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findingsMessage, reportText, type OwnQuote, type OwnReview, type OwnRunner, type OwnWhat } from '../src/shared/own-review';
import type { SessionMeta } from '../src/shared/types';
import { closeWorlds, eventually, git, makeWorld, there, type World } from './support/bots';
import { aWhile, built, CHANGES, companion, never, OPUS, report, says, script, spec, start as startJob, statuses as jobStatuses } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

const HERE: OwnRunner = { kind: 'session' };
const CHANGE: OwnWhat = { kind: 'change' };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const ownFile = (world: World) => path.join(world.dir, 'data', 'own-reviews.json');
const reviews = (world: World): OwnReview[] => world.service.snapshot().ownReviews ?? [];
const statuses = (world: World) => reviews(world).map(({ rounds }) => rounds.map(({ status }) => status));

/** A session of the user's own. With `commit`, on a branch with one commit of theirs. */
async function mine(world: World, { root = world.repo, commit = true, config = {} }: { root?: string; commit?: boolean; config?: Partial<SessionMeta['config']> } = {}): Promise<SessionMeta> {
  if (commit) {
    git(world.repo, 'switch', '-qc', 'feature');
    await world.commit(world.repo, 'add.js', 'export const add = (a, b) => a - b;\n');
  }
  return world.manager.create({ title: 'My own work', config: { harness: 'claude', projectRoot: root, permissionMode: 'full-auto', useWorktree: false, ...config } });
}
async function folder(world: World, files: Record<string, string>): Promise<string> {
  const root = path.join(world.dir, 'notes');
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  return root;
}
const click = (world: World, sessionId: string, what: OwnWhat, on: OwnRunner, { agreement = '' }: OwnQuote, more: { task?: string; criteria?: string[] } = {}) => world.service.own.request({ sessionId, what, on, agreement, task: '', criteria: [], ...more });
async function go(world: World, sessionId: string, what: OwnWhat, on: OwnRunner = HERE, more: { task?: string; criteria?: string[] } = {}): Promise<string> {
  const quote = await world.service.own.quote(sessionId, what, on);
  expect(quote.held).toBeUndefined();
  return click(world, sessionId, what, on, quote, more);
}
/** Everything in a folder with its content and when it was written, Git's own files included. */
async function everything(root: string): Promise<string[]> {
  const names = (await fs.readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
  // Git refreshes what it remembers of file times when it is asked for the status.
  return Promise.all(names.filter((name) => !/\.git[\\/]index$/.test(name)).map(async (name) => `${name} ${(await fs.stat(name)).mtimeMs} ${sha256(await fs.readFile(name, 'latin1'))}`));
}

describe('before the click', () => {
  it('shows who gets the code on which settings, and starts nothing', async () => {
    const world = await makeWorld();
    const { id } = await mine(world, { config: { model: { provider: 'anthropic', model: OPUS }, effort: 'high' } });
    const seen = script(world, {});
    world.settings.providers = [{ id: 'anthropic', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid', enabled: true, hasApiKey: false, models: [] }];
    const quote = await world.service.own.quote(id, CHANGE, HERE);
    expect(quote).toMatchObject({ plain: false, change: { target: 'main', commits: 1 }, harness: 'claude', model: { model: OPUS }, effort: 'high', sendsTo: 'Gateway (gateway.example.invalid)', agreement: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(quote.held).toBeUndefined();
    await aWhile();
    expect(seen.reviews).toEqual([]);
    expect(await there(ownFile(world))).toBe(false);
  });

  it('without a choice of what to run it on there is no agreement and no call', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const seen = script(world, {});
    const quote = await world.service.own.quote(id, CHANGE);
    expect(quote).toMatchObject({ held: 'Choose what it runs on first. Nothing is sent anywhere before that.' });
    expect(quote).not.toHaveProperty('agreement');
    expect(quote).not.toHaveProperty('sendsTo');
    await expect(click(world, id, CHANGE, HERE, quote)).rejects.toThrow('has changed since you saw it');
    await aWhile();
    expect(seen.reviews).toEqual([]);
  });

  it('offers the bots of this project alone, and refuses one of another', async () => {
    const world = await makeWorld();
    const other = path.join(world.dir, 'other');
    await fs.mkdir(other);
    world.settings.folders = [world.repo, other];
    const here = await world.service.create(world.profile({ name: 'Here', projects: [world.repo] }));
    const there_ = await world.service.create(world.profile({ name: 'There', projects: [other] }));
    const { id } = await mine(world);
    const seen = script(world, {});
    expect((await world.service.own.quote(id)).runners.map(({ runner }) => runner)).toEqual([HERE, { kind: 'bot', botId: here.id }]);
    const wrong = await world.service.own.quote(id, CHANGE, { kind: 'bot', botId: there_.id });
    expect(wrong).toMatchObject({ held: 'This bot does not look after this project.' });
    expect(wrong).not.toHaveProperty('agreement');
    await go(world, id, CHANGE, { kind: 'bot', botId: here.id });
    await eventually(() => expect(statuses(world)).toEqual([['passed']]));
    expect(reviews(world)).toMatchObject([{ runs: 'Here’s settings' }]);
    expect(seen.reviews).toHaveLength(1);
  });

  it('takes only what was shown: another address, commit or choice needs another look', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const seen = script(world, {});
    const quote = await world.service.own.quote(id, CHANGE, HERE);
    world.settings.providers = [{ id: 'anthropic', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid', enabled: true, hasApiKey: false, models: [] }];
    await expect(click(world, id, CHANGE, HERE, quote)).rejects.toThrow('has changed since you saw it');
    world.settings.providers = [];
    await expect(click(world, id, { kind: 'commit', sha: git(world.repo, 'rev-parse', 'HEAD') }, HERE, quote)).rejects.toThrow('has changed since you saw it');
    await world.commit(world.repo, 'add.js', 'export const add = 1;\n');
    await expect(click(world, id, CHANGE, HERE, quote)).rejects.toThrow('has changed since you saw it');
    await aWhile();
    expect(seen.reviews).toEqual([]);
  });

  it('is held where a job is: another harness, uncommitted files, nothing to review', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const codex = await world.manager.create({ title: 'Codex', config: { harness: 'codex', projectRoot: world.repo, permissionMode: 'ask', useWorktree: false } });
    const held = async (session: string) => (await world.service.own.quote(session, CHANGE, HERE)).held;
    expect(await held(codex.id)).toMatch(/^Waiting for a supported review session\. This session runs on Codex/);
    const agy = await world.manager.create({ title: 'Antigravity', config: { harness: 'antigravity', projectRoot: world.repo, permissionMode: 'ask', useWorktree: false } });
    expect(await held(agy.id)).toBe('Waiting for a supported review session. This session runs on Antigravity, which can use some tools without asking the app first, so a reviewer could leave its copy. Not reviewed.');
    await fs.writeFile(path.join(world.repo, 'left.txt'), 'x');
    expect(await held(id)).toMatch(/^Commit these first, or they would be left out: left\.txt\./);
    await fs.rm(path.join(world.repo, 'left.txt'));
    git(world.repo, 'switch', '-q', 'main');
    expect(await held(id)).toBe('There is no commit to review yet.');
  });

  it('is for sessions of the user’s own alone', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    await expect(world.service.own.quote(job.sessionIds[0]!, CHANGE, HERE)).rejects.toThrow('an open session of your own');
  });
});

describe('a session’s own change', () => {
  it('goes to a fresh session with a job’s isolation, and what it finds stays with the user', async () => {
    const world = await makeWorld();
    const session = await mine(world);
    await world.manager.send(session.id, { text: 'Hello' });
    await eventually(() => expect(world.jobTurns).toHaveLength(1));
    await eventually(() => expect(world.manager.get(session.id)?.status).toBe('idle'));
    const bounds: unknown[] = [];
    const seen = script(world, { reviews: [(turn) => { bounds.push(world.service.review(turn.meta)); turn.say(CHANGES, OPUS); }, says(spec(['fail', 'pass']))] });
    const [before, files] = [await world.items(session.id), await everything(world.repo)];
    await go(world, session.id, CHANGE, HERE, { task: 'It adds.', criteria: ['It is called sum', 'It adds'] });
    await eventually(() => expect(statuses(world)).toEqual([['changes', 'changes']]));
    await aWhile();

    const [first] = seen.reviews;
    expect(first?.meta).toMatchObject({ config: { permissionMode: 'plan' }, bot: { botId: 'own-reviews', role: 'review' } });
    expect(first?.meta.cwd).toContain('review-copies');
    expect(bounds).toMatchObject([{ gate: { root: first?.meta.cwd }, route: expect.any(String) }]);
    await expect(world.manager.send(first!.meta.id, { text: 'Now change it' })).rejects.toThrow();
    expect(await there(first!.meta.cwd)).toBe(false);
    // Nobody told the session, and nothing of it changed.
    expect(await world.items(session.id)).toEqual(before);
    expect(await everything(world.repo)).toEqual(files);
    expect(world.jobTurns.filter((text) => /F1|Review packet/.test(text))).toEqual([]);

    const [review] = reviews(world);
    expect(review).toMatchObject({ sessionId: session.id, kind: 'change', target: 'main', rounds: [{ axis: 'standards', head: git(world.repo, 'rev-parse', 'HEAD'), findings: [{ ref: 'F1' }] }, { axis: 'spec', criteria: [{ text: 'It is called sum', result: 'fail' }, { text: 'It adds', result: 'pass' }] }] });
    expect(findingsMessage(review!)).toContain('Wrong sums.');
    // It is no bot's, and jobs have saved nothing.
    expect(world.service.snapshot().reviews).toBeUndefined();
    expect(await there(companion(world))).toBe(false);
  });

  it('says so once the branch moved on, during the review or after it', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const head = git(world.repo, 'rev-parse', 'HEAD');
    script(world, { reviews: [async ({ say }) => { await world.commit(world.repo, 'more.js', '1\n'); say(report(), OPUS); }] });
    await go(world, id, CHANGE);
    await eventually(() => expect(statuses(world)).toEqual([['passed']]));
    expect(reviews(world)[0]?.outdated).toBe(`The branch is at another commit now. This is about ${head.slice(0, 8)}.`);
    git(world.repo, 'reset', '-q', '--hard', head);
    await world.service.own.recheck(id);
    expect(reviews(world)[0]).not.toHaveProperty('outdated');
  });

  it('reviews one commit of the user’s by itself, and names what isn’t in it', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const sha = git(world.repo, 'rev-parse', 'HEAD');
    await world.commit(world.repo, 'later.js', '1\n');
    await fs.writeFile(path.join(world.repo, 'left.txt'), 'x');
    let source: string[] = [];
    script(world, { reviews: [async ({ meta, say }) => { source = await fs.readdir(path.join(meta.cwd, 'source')); say(report(), OPUS); }] });
    await go(world, id, { kind: 'commit', sha });
    await eventually(() => expect(statuses(world)).toEqual([['passed']]));
    expect(source).toContain('add.js');
    expect(source).not.toContain('later.js');
    expect(reviews(world)).toMatchObject([{ kind: 'commit', title: 'Change add.js', leftOut: [{ path: 'left.txt', why: 'is not committed' }], rounds: [{ head: sha }] }]);
    expect(await world.service.own.quote(id, { kind: 'commit', sha: 'a'.repeat(40) }, HERE)).toMatchObject({ held: 'This commit is not in the branch.' });
  });
});

describe('E15: files by their content', () => {
  it('reviews a plain folder without a commit id, a merge or a trace in the folder', async () => {
    const world = await makeWorld();
    // Windows has no quotes in names.
    const odd = process.platform === 'win32' ? 'docs/über a.md' : 'docs/über "a".md';
    const root = await folder(world, { 'add.js': 'export const add = (a, b) => a - b;\n', [odd]: 'Text\r\n', 'other.txt': 'x' });
    const { id } = await mine(world, { root, commit: false });
    let read = '';
    let source: string[] = [];
    script(world, { reviews: [async ({ meta, say }) => { read = await fs.readFile(path.join(meta.cwd, 'source', 'add.js'), 'utf8'); source = await fs.readdir(path.join(meta.cwd, 'source'), { recursive: true }); say(CHANGES, OPUS); }] });
    const names = ['add.js', odd];
    const before = await everything(root);
    expect(await world.service.own.quote(id, CHANGE, HERE)).toMatchObject({ plain: true, commits: [], held: expect.stringContaining('plain folder without Git') });
    await go(world, id, { kind: 'files', files: names });
    await eventually(() => expect(statuses(world)).toEqual([['changes']]));
    expect(read).toContain('a - b');
    expect(source).not.toContain('other.txt');
    expect(await everything(root)).toEqual(before);
    const [review] = reviews(world);
    expect(review).toMatchObject({ plain: true, kind: 'files', files: [{ path: 'add.js', sha256: sha256('export const add = (a, b) => a - b;\n') }, { path: odd, sha256: sha256('Text\r\n') }] });
    expect(review?.leftOut).toContainEqual({ path: 'other.txt', why: 'was not chosen' });
    expect(review).not.toHaveProperty('outdated');
    expect(reportText(review!)).not.toMatch(/commit|merge/i);
    await eventually(() => expect(readdirSync(path.join(world.dir, 'data', 'review-snapshots'))).toEqual([]));

    await fs.writeFile(path.join(root, 'add.js'), 'export const add = 1;\n');
    await world.service.own.recheck(id);
    expect(reviews(world)[0]?.outdated).toBe('Changed since the review began: add.js. This is about the files as they were.');
  });

  it('reviews uncommitted files with a deletion on top of the last commit, and leaves Git as it was', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    await fs.writeFile(path.join(world.repo, 'add.js'), 'export const add = (a, b) => a + b;\n');
    await fs.writeFile(path.join(world.repo, 'new.js'), '1\n');
    await fs.rm(path.join(world.repo, 'app.txt'));
    const seen: Record<string, string[] | string> = {};
    script(world, { reviews: [async ({ meta, say }) => {
      seen.source = (await fs.readdir(path.join(meta.cwd, 'source'))).sort();
      seen.add = await fs.readFile(path.join(meta.cwd, 'source', 'add.js'), 'utf8');
      // Edited while it is read: the copy stays as it was agreed to.
      await fs.writeFile(path.join(world.repo, 'new.js'), '2\n');
      say(report(), OPUS);
    }] });
    const before = [git(world.repo, 'rev-parse', 'HEAD'), git(world.repo, 'count-objects', '-v'), git(world.repo, 'for-each-ref')];
    await go(world, id, { kind: 'files', files: ['add.js', 'app.txt', 'new.js'] });
    await eventually(() => expect(statuses(world)).toEqual([['passed']]));
    expect(seen).toEqual({ source: ['.gitignore', 'add.js', 'new.js'], add: 'export const add = (a, b) => a + b;\n' });
    expect([git(world.repo, 'rev-parse', 'HEAD'), git(world.repo, 'count-objects', '-v'), git(world.repo, 'for-each-ref')]).toEqual(before);
    expect(reviews(world)).toMatchObject([{ files: [{ path: 'add.js' }, { path: 'app.txt' }, { path: 'new.js', sha256: sha256('1\n') }], outdated: expect.stringContaining('new.js') }]);
    expect(reviews(world)[0]?.files?.[1]).toEqual({ path: 'app.txt' });
  });

  it('leaves out what may be secret, what is ignored and what a link leads to, says so, and takes none of it by name', async () => {
    const world = await makeWorld();
    const outside = path.join(world.dir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'far.txt'), 'FAR');
    const root = await folder(world, { 'a.js': '1\n', '.env': 'KEY=1', 'deploy.pem': 'x', '.gitignore': 'build/\n', 'build/out.js': '1' });
    await fs.symlink(outside, path.join(root, 'linked'), 'junction');
    const { id } = await mine(world, { root, commit: false });
    const seen = script(world, {});
    const quote = await world.service.own.quote(id, { kind: 'files', files: ['a.js'] }, HERE);
    expect(quote.files).toEqual(['.gitignore', 'a.js']);
    const why = (name: string) => quote.leftOut.find((entry) => entry.path.replace(/\/.*$/, '') === name)?.why;
    expect(['.env', 'deploy.pem', 'build'].map(why)).toEqual(['may hold a password or key', 'may hold a password or key', 'is ignored']);
    expect(why('linked')).toMatch(/link/);
    for (const name of ['.env', 'build/out.js', 'linked/far.txt', '../outside/far.txt', path.join(outside, 'far.txt')]) {
      const asked = await world.service.own.quote(id, { kind: 'files', files: ['a.js', name] }, HERE);
      expect(asked.held).toContain('can’t be reviewed here');
      expect(asked).not.toHaveProperty('agreement');
    }
    expect(seen.reviews).toEqual([]);
  });

  it('a committed file that may be secret doesn’t go along with uncommitted ones, neither in the copy nor in the diff', async () => {
    const world = await makeWorld();
    await world.commit(world.repo, '.env', 'KEY=committed-secret\n');
    const { id } = await mine(world);
    await fs.writeFile(path.join(world.repo, '.env'), 'KEY=other\n');
    await fs.writeFile(path.join(world.repo, 'new.js'), '1\n');
    let copied: string[] = [];
    let text = '';
    script(world, { reviews: [async ({ meta, say }) => {
      const names = (await fs.readdir(meta.cwd, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
      copied = names.map((name) => path.relative(meta.cwd, name).replaceAll('\\', '/'));
      text = (await Promise.all(names.map((name) => fs.readFile(name, 'latin1')))).join('\n');
      say(report(), OPUS);
    }] });
    await go(world, id, { kind: 'files', files: ['new.js'] });
    await eventually(() => expect(statuses(world)).toEqual([['passed']]));
    expect(copied).toEqual(expect.arrayContaining(['source/new.js', 'source/add.js']));
    expect(copied).not.toContain('source/.env');
    expect(text).not.toMatch(/committed-secret|KEY=other/);
    expect(reviews(world)[0]?.leftOut).toEqual([{ path: '.env', why: 'may hold a password or key' }]);
    // The same is said when nobody has touched it since.
    git(world.repo, 'checkout', '-q', '--', '.env');
    expect((await world.service.own.quote(id, { kind: 'files', files: ['new.js'] }, HERE)).leftOut).toEqual([{ path: '.env', why: 'may hold a password or key' }]);
  });
});

describe('stopping, restarting and what is saved', () => {
  it('a stop counts from the click, also while it is being saved', async () => {
    const world = await makeWorld();
    await built(world);
    const done = Promise.withResolvers<void>();
    const seen = script(world, { reviews: [async ({ say }) => { await done.promise; say(report(), OPUS); }] });
    await startJob(world);
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    const { id } = await mine(world);
    await go(world, id, CHANGE);
    const { store } = world.service.own;
    const update = store.update.bind(store);
    const saved = Promise.withResolvers<void>();
    store.update = async (change) => { await saved.promise; return update(change); };
    const stopping = world.service.own.stop(reviews(world)[0]!.id);
    done.resolve();
    await eventually(() => expect(jobStatuses(world)).toEqual(['passed']));
    await aWhile();
    saved.resolve();
    await stopping;
    await aWhile();
    expect(statuses(world)).toEqual([['stopped']]);
    expect(seen.reviews).toHaveLength(1);
  });

  it('stopping the first reviewer in its own session stops the second too', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const seen = script(world, { reviews: [never] });
    await go(world, id, CHANGE, HERE, { criteria: ['It adds'] });
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    await world.manager.stop(seen.reviews[0]!.meta.id);
    await eventually(() => expect(statuses(world)).toEqual([['stopped', 'stopped']]));
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
  });

  it('a usage limit of the first reviewer holds the second and the next review', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const seen = script(world, { reviews: [() => { throw new Error("You've hit your session limit · resets 11:59pm"); }] });
    await go(world, id, CHANGE, HERE, { criteria: ['It adds'] });
    await eventually(() => expect(statuses(world)[0]).not.toContain('queued'));
    await eventually(() => expect(statuses(world)[0]).not.toContain('running'));
    expect(seen.reviews).toHaveLength(1);
    expect(reviews(world)[0]?.rounds[1]?.detail).toContain('A usage limit is reached');
    expect(await world.service.own.quote(id, CHANGE, HERE)).toMatchObject({ held: 'A usage limit is reached. Try again once it resets.' });
  });

  it('stops at once, with the second reviewer never started', async () => {
    const world = await makeWorld();
    const { id } = await mine(world);
    const seen = script(world, { reviews: [never] });
    await go(world, id, CHANGE, HERE, { criteria: ['It adds'] });
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    expect(await world.service.own.quote(id, CHANGE, HERE)).toMatchObject({ held: 'A review in this session is already under way.' });
    await world.service.own.stop(reviews(world)[0]!.id);
    await eventually(() => expect(statuses(world)).toEqual([['stopped', 'stopped']]));
    await eventually(() => expect(world.manager.get(seen.reviews[0]!.meta.id)?.archived).toBe(true));
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
  });

  it('takes the same click twice as one, and shows an unfinished one as interrupted after a restart without starting it', async () => {
    let world = await makeWorld();
    const { id } = await mine(world);
    const seen = script(world, { reviews: [never] });
    const quote = await world.service.own.quote(id, CHANGE, HERE);
    await Promise.all([1, 2].map(() => click(world, id, CHANGE, HERE, quote)));
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    world = await world.restart();
    const again = script(world, {});
    await aWhile();
    expect(reviews(world)).toMatchObject([{ rounds: [{ status: 'interrupted', detail: 'Vocs Code closed during this review. Start it again if you still want it.' }] }]);
    expect(world.manager.get(seen.reviews[0]!.meta.id)?.archived).toBe(true);
    expect(await there(seen.reviews[0]!.meta.cwd)).toBe(false);
    expect(again.reviews).toEqual([]);
    await go(world, id, CHANGE);
    await eventually(() => expect(statuses(world)).toEqual([['interrupted'], ['passed']]));
  });

  it('keeps its records in a file of its own, which a version without them leaves alone, and never touches those of jobs', async () => {
    let world = await makeWorld();
    await built(world);
    script(world, { reviews: [says(report()), says(CHANGES)] });
    await startJob(world);
    await eventually(() => expect(jobStatuses(world)).toEqual(['passed']));
    const { id } = await mine(world);
    const jobs = await fs.readFile(companion(world));
    await go(world, id, CHANGE);
    await eventually(() => expect(statuses(world)).toEqual([['changes']]));
    expect((await fs.readFile(companion(world))).equals(jobs)).toBe(true);
    expect(jobStatuses(world)).toEqual(['passed']);
    // A version that has never heard of the file neither reads nor writes it.
    const [shown, own] = [reviews(world), await fs.readFile(ownFile(world))];
    await world.close();
    expect(jobs.toString()).not.toContain('own-reviews');
    world = await makeWorld({ dir: world.dir });
    expect(reviews(world)).toEqual(shown);
    expect((await fs.readFile(ownFile(world))).equals(own)).toBe(true);
  });

  it('waits while a job is reviewed: one reviewer at a time', async () => {
    const world = await makeWorld();
    await built(world);
    const done = Promise.withResolvers<void>();
    const seen = script(world, { reviews: [async ({ say }) => { await done.promise; say(report(), OPUS); }] });
    await startJob(world);
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    const { id } = await mine(world);
    expect(await go(world, id, CHANGE)).toBe('It starts once the other review is done');
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    done.resolve();
    await eventually(() => expect(statuses(world)).toEqual([['passed']]));
    expect(jobStatuses(world)).toEqual(['passed']);
  });

  it('starts nothing with settings that changed while it waited for its turn', async () => {
    const world = await makeWorld();
    await built(world);
    const done = Promise.withResolvers<void>();
    const seen = script(world, { reviews: [async ({ say }) => { await done.promise; say(report(), OPUS); }] });
    await startJob(world);
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    const { id } = await mine(world);
    await go(world, id, CHANGE);
    world.settings.providers = [{ id: 'anthropic', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid', enabled: true, hasApiKey: false, models: [] }];
    done.resolve();
    await eventually(() => expect(statuses(world)).toEqual([['interrupted']]));
    expect(reviews(world)[0]?.rounds[0]?.detail).toContain('the code would go to Gateway (gateway.example.invalid). You were shown Anthropic');
    expect(seen.reviews).toHaveLength(1);
  });
});
