/** After a merge, the user's own copy of the target branch follows by itself, on real repositories with a real remote (spec 2026-12-26, B-55). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotStore } from '../src/main/bots/store';
import { syncText, type BotJobSync } from '../src/shared/bots';
import type { SessionMeta } from '../src/shared/types';
import { closeWorlds, eventually, git, makeWorld, withJob, type World } from './support/bots';
import { changeWithOldApp } from './support/bots-store-4da92f6d';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

afterEach(async () => {
  await closeWorlds();
  vi.restoreAllMocks();
});

const TITLE = 'Fix the flicker';
const write = (dir: string, name: string, text: string) => fs.writeFile(path.join(dir, name), text);
const jobIdOf = ({ bot }: SessionMeta) => bot?.role === 'job' ? bot.jobId : '';
const read = (dir: string, name: string) => fs.readFile(path.join(dir, name), 'utf8');
const tip = (dir: string, ref: string) => git(dir, 'rev-parse', ref);
const other = (world: World) => path.join(world.dir, 'other');
const syncOf = (world: World, title = TITLE) => world.jobOf(title).sync;
const until = (world: World, state: BotJobSync['state'], title = TITLE) => eventually(() => expect(syncOf(world, title)?.state).toBe(state));
const line = (world: World, title = TITLE) => syncText(syncOf(world, title)!);
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 200));

/** A world whose project has a remote, and somebody else's clone of it. */
async function remote(options: Parameters<typeof makeWorld>[0] = {}): Promise<World> {
  const world = await makeWorld(options);
  await write(world.repo, 'notes.txt', 'notes\n');
  git(world.repo, 'add', '-A');
  git(world.repo, 'commit', '-qm', 'Notes');
  const bare = path.join(world.dir, 'origin.git');
  git(world.dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(world.repo, 'remote', 'add', 'origin', bare);
  git(world.repo, 'push', '-q', 'origin', 'main');
  git(world.dir, 'clone', '-q', '-c', 'core.autocrlf=false', bare, other(world));
  return opensPrs(world);
}

/** Each job commits something and opens a pull request in its first turn. */
function opensPrs(world: World): World {
  world.job = async ({ meta, say }) => {
    await world.commit(meta.cwd, `${jobIdOf(meta)}.txt`, 'fixed\n');
    world.openPr(world.service.snapshot().jobs.find(({ id }) => id === jobIdOf(meta))!);
    say('PR is up.');
  };
  return world;
}

/** Someone pressed Merge on GitHub. */
async function merge(world: World, title: string): Promise<void> {
  await eventually(() => expect(world.jobOf(title).pr?.state).toBe('open'));
  const { url } = world.jobOf(title).pr!;
  world.prs.set(url, { ...world.prs.get(url)!, state: 'merged' });
}

/** What a merge does on GitHub: one more commit on the target branch, and nothing here. */
async function onOrigin(world: World, files: Record<string, string>): Promise<string> {
  git(other(world), 'pull', '-q', '--ff-only');
  for (const [name, text] of Object.entries(files)) await write(other(world), name, text);
  git(other(world), 'add', '-Af');
  git(other(world), 'commit', '-qm', 'Merged on GitHub');
  git(other(world), 'push', '-q', 'origin', 'HEAD:main');
  return tip(other(world), 'HEAD');
}

/** The job's pull request is merged by someone on GitHub, and the app finds out. */
async function land(world: World, files: Record<string, string> = { 'app.txt': 'two\n' }, title = TITLE): Promise<string> {
  const merged = await onOrigin(world, files);
  await merge(world, title);
  world.clock.now += 10 * 60_000;
  await eventually(() => expect(world.jobOf(title).ended?.outcome).toBe('landed'));
  return merged;
}

describe('B-55: the user’s own branch after a merge', () => {
  it('is brought up to date after the app merged it, and the card, the bot and its instructions say so', async () => {
    const world = await remote();
    let merged = '';
    world.github.merge.mockImplementation(async ({ url }) => {
      merged = await onOrigin(world, { 'app.txt': 'two\n' });
      world.prs.set(url, { ...world.prs.get(url)!, state: 'merged' });
      return { ok: true, url };
    });
    world.chat = async ({ text, call }) => { if (text.includes('finished a turn')) await call('request_merge', { job: world.jobOf(TITLE).id, summary: 'Fixes it' }); };
    const { chat } = await withJob(world, TITLE, { merge: 'auto' });
    await until(world, 'done');
    expect(world.github.merge).toHaveBeenCalledOnce();
    expect(tip(world.repo, 'main')).toBe(merged);
    expect(await read(world.repo, 'app.txt')).toBe('two\n');
    expect(git(world.repo, 'status', '--porcelain')).toBe('');
    expect(line(world)).toBe('Merged. Your local main is up to date.');
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'));
    await world.manager.send(chat, { text: 'Is my folder current?' });
    await eventually(() => expect(world.chatTurns.at(-1)).toContain('Is my folder current?'));
    await eventually(() => expect(world.chatTurns.join('\n')).toContain('Your local main is up to date.'));
    expect(world.chatStarts.at(-1)).toContain('After a merge the app itself brings the user’s local copy of the target branch up to date');
    expect(world.notify.mock.calls.flat().join('\n')).not.toContain('local main');
  });

  it('follows a merge by someone on GitHub, and leaves a folder on another branch as it is', async () => {
    const world = await remote();
    await withJob(world);
    git(world.repo, 'checkout', '-q', '-b', 'mine');
    await write(world.repo, 'app.txt', 'my own\n');
    const mine = tip(world.repo, 'HEAD');
    const merged = await land(world);
    await until(world, 'done');
    expect(tip(world.repo, 'main')).toBe(merged);
    expect(git(world.repo, 'branch', '--show-current')).toBe('mine');
    expect(tip(world.repo, 'HEAD')).toBe(mine);
    expect(await read(world.repo, 'app.txt')).toBe('my own\n');
  });

  it('goes past changes it doesn’t touch, and keeps them', async () => {
    const world = await remote();
    await withJob(world);
    await write(world.repo, 'notes.txt', 'my notes\n');
    await write(world.repo, 'draft.txt', 'mine\n');
    // Git would run this after a merge. Nobody asked for that here.
    await write(world.repo, '.git/hooks/post-merge', '#!/bin/sh\necho ran > hook-ran.txt\n');
    await fs.chmod(path.join(world.repo, '.git/hooks/post-merge'), 0o755);
    const merged = await land(world);
    await until(world, 'done');
    expect(tip(world.repo, 'HEAD')).toBe(merged);
    expect(await read(world.repo, 'app.txt')).toBe('two\n');
    expect(await read(world.repo, 'notes.txt')).toBe('my notes\n');
    expect(git(world.repo, 'status', '--porcelain')).toBe('M notes.txt\n?? draft.txt');
  });

  it.each([
    ['a changed file', 'app.txt', 'you have changes in app.txt', async (repo: string) => { await write(repo, 'app.txt', 'my own\n'); }],
    ['a changed file, with autostash on', 'app.txt', 'you have changes in app.txt', async (repo: string) => { git(repo, 'config', 'merge.autoStash', 'true'); await write(repo, 'app.txt', 'my own\n'); }],
    ['an untracked file', 'new.txt', 'your own new.txt would be overwritten', async (repo: string) => { await write(repo, 'new.txt', 'my own\n'); }],
    ['an ignored file', 'secret.env', 'your own secret.env would be overwritten', async (repo: string) => { await write(repo, '.git/info/exclude', 'secret.env\n'); await write(repo, 'secret.env', 'my own\n'); }]
  ])('leaves everything alone when %s is in the way, says so, and has “Update now”', async (_what, name, reason, mine) => {
    const world = await remote();
    const { job } = await withJob(world);
    await mine(world.repo);
    const before = tip(world.repo, 'main');
    const merged = await land(world, { [name]: 'theirs\n', 'more.txt': 'more\n' });
    await until(world, 'failed');
    expect(line(world)).toBe(`Merged. Your local main was not updated: ${reason}.`);
    expect(tip(world.repo, 'main')).toBe(before);
    expect(await read(world.repo, name)).toBe('my own\n');
    expect(await fs.readdir(world.repo)).not.toContain('more.txt');
    expect(git(world.repo, 'stash', 'list')).toBe('');
    // It stands still until something changes, and asks nothing of anyone.
    await aWhile();
    expect(world.log.mock.calls.filter(([, text]) => text.includes('was not updated'))).toHaveLength(1);
    expect(world.jobOf(TITLE).attention).toBeUndefined();
    await expect(world.service.jobAction(job.id, 'sync')).rejects.toThrow(reason);
    if (name === 'app.txt') git(world.repo, 'checkout', '-q', '--', name); else await fs.rm(path.join(world.repo, name));
    expect(await world.service.jobAction(job.id, 'sync')).toBe('Your local main is up to date');
    expect(tip(world.repo, 'main')).toBe(merged);
    expect(syncOf(world)).toEqual({ branch: 'main', state: 'done' });
  });

  it('leaves commits of the user’s own, on the branch or on another one, where they are', async () => {
    const world = await remote();
    await withJob(world);
    const mine = await world.commit(world.repo, 'mine.txt', 'mine\n');
    await land(world);
    await until(world, 'failed');
    expect(line(world)).toBe('Merged. Your local main was not updated: it has 1 commit of your own.');
    expect(tip(world.repo, 'main')).toBe(mine);
    expect(git(world.repo, 'status', '--porcelain')).toBe('');
    git(world.repo, 'checkout', '-q', '-b', 'elsewhere');
    await expect(world.service.jobAction(world.jobOf(TITLE).id, 'sync')).rejects.toThrow('1 commit of your own');
    expect(tip(world.repo, 'main')).toBe(mine);
  });

  it('creates no branch the user doesn’t have', async () => {
    const world = await remote();
    await withJob(world);
    git(world.repo, 'checkout', '-q', '-b', 'mine');
    git(world.repo, 'branch', '-qD', 'main');
    await land(world);
    await until(world, 'skipped');
    expect(line(world)).toBe('Merged. Your local main was not updated: you have no local main.');
    expect(git(world.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).not.toMatch(/^main$/m);
  });

  it('ends the job all the same when offline, and tries once more after the next merge', async () => {
    const world = await remote();
    const { chat } = await withJob(world);
    const bare = git(world.repo, 'remote', 'get-url', 'origin');
    git(world.repo, 'remote', 'set-url', 'origin', path.join(world.dir, 'nowhere.git'));
    await land(world);
    await until(world, 'failed');
    expect(line(world)).toBe('Merged. Your local main was not updated: the remote could not be reached.');
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'));
    git(world.repo, 'remote', 'set-url', 'origin', bare);
    await aWhile();
    expect(syncOf(world)?.state, 'nothing is tried again by itself in between').toBe('failed');
    world.chat = async ({ text, call }) => { if (text.includes('Second please')) await call('start_job', { project: 'repo', title: 'Second', brief: 'Second' }); };
    await world.manager.send(chat, { text: 'Second please' });
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    const merged = await land(world, { 'more.txt': 'more\n' }, 'Second');
    await until(world, 'done', 'Second');
    expect(syncOf(world)).toEqual({ branch: 'main', state: 'done' });
    expect(tip(world.repo, 'main')).toBe(merged);
  });

  it('updates once for merges that come close together', async () => {
    const world = await remote({ waits: { batchMs: 400 } });
    const { chat } = await withJob(world);
    world.chat = async ({ text, call }) => { if (text.includes('Second please')) await call('start_job', { project: 'repo', title: 'Second', brief: 'Second' }); };
    await world.manager.send(chat, { text: 'Second please' });
    await eventually(() => expect(world.jobTurns).toHaveLength(2));
    await onOrigin(world, { 'app.txt': 'two\n' });
    const merged = await onOrigin(world, { 'app.txt': 'three\n' });
    for (const title of [TITLE, 'Second']) await merge(world, title);
    world.clock.now += 10 * 60_000;
    await eventually(() => { expect([TITLE, 'Second'].map((title) => world.jobOf(title).ended?.outcome)).toEqual(['landed', 'landed']); });
    await until(world, 'done');
    await until(world, 'done', 'Second');
    expect(tip(world.repo, 'main')).toBe(merged);
    expect(git(world.repo, 'reflog', 'show', '--format=%gs', 'main').split('\n').filter((entry) => /fast-forward/i.test(entry))).toHaveLength(1);
  });

  it('waits for a session that is in the middle of something in that folder', async () => {
    const world = await remote();
    await withJob(world);
    const finish = Promise.withResolvers<void>();
    const session = await world.manager.create({ config: { harness: 'claude', projectRoot: world.repo, permissionMode: 'full-auto' } });
    world.job = () => finish.promise;
    await world.manager.send(session.id, { text: 'Work here' });
    await eventually(() => expect(world.manager.get(session.id)?.status).toBe('running'));
    const title = world.manager.get(session.id)!.title;
    const merged = await land(world);
    await eventually(() => expect(syncOf(world)?.reason).toBeTruthy());
    expect(line(world)).toBe(`Merged. Your local main is updated once “${title}” is done in that folder.`);
    await aWhile();
    expect(await read(world.repo, 'app.txt')).toBe('one\n');
    finish.resolve();
    await until(world, 'done');
    expect(tip(world.repo, 'HEAD')).toBe(merged);
  });

  it('does nothing for a bot that leaves the folder alone, also when that is chosen later', async () => {
    const world = await remote();
    const { botId } = await withJob(world, TITLE, { afterMerge: 'leave' });
    const before = tip(world.repo, 'main');
    await land(world);
    await eventually(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'));
    await aWhile();
    expect(syncOf(world)).toBeUndefined();
    expect(tip(world.repo, 'main')).toBe(before);
    expect(world.chatStarts.at(-1)).toContain('leaves the user’s own project folder alone');
    await world.service.update(botId, world.profile());
    expect(world.service.snapshot().bots[0]).not.toHaveProperty('afterMerge');

    const second = await remote();
    const later = await withJob(second);
    await write(second.repo, 'app.txt', 'my own\n');
    await land(second);
    await until(second, 'failed');
    await second.service.update(later.botId, second.profile({ afterMerge: 'leave' }));
    expect(syncOf(second)).toBeUndefined();
  });

  it('is made up for at the next start when the app closed in between', async () => {
    const world = await remote({ waits: { batchMs: 60_000 } });
    await withJob(world);
    const before = tip(world.repo, 'main');
    const merged = await land(world);
    expect(syncOf(world)).toEqual({ branch: 'main', state: 'todo' });
    const again = await world.restart();
    await until(again, 'done');
    expect(before).not.toBe(merged);
    expect(tip(again.repo, 'main')).toBe(merged);
  });
});

describe('B-55: the folder the app itself runs from', () => {
  it('is held under a dev server until the app is gone', async () => {
    const world = await remote();
    await world.close();
    const app = opensPrs(await world.restart({ runsFrom: { folder: world.repo, devServer: true } }));
    await withJob(app);
    const merged = await land(app);
    await until(app, 'held');
    expect(line(app)).toBe('Merged. Your local main is updated when you close Vocs Code, because it runs from that folder.');
    expect(await read(app.repo, 'app.txt')).toBe('one\n');
    await app.service.jobAction(app.jobOf(TITLE).id, 'sync');
    expect(await read(app.repo, 'app.txt')).toBe('one\n');
    await app.close();
    await app.service.updateHeld();
    expect(tip(app.repo, 'HEAD')).toBe(merged);
    const again = await app.restart({ runsFrom: { folder: app.repo, devServer: true } });
    await until(again, 'done');
    expect(line(again)).toBe('Merged. Your local main is up to date.');
  });

  it('is updated without one, and says that a restart is needed until there was one', async () => {
    const world = await remote();
    const runsFrom = { folder: world.repo, devServer: false };
    const app = opensPrs(await world.restart({ runsFrom }));
    await withJob(app);
    await land(app);
    await until(app, 'done');
    expect(line(app)).toBe('Merged. Your local main is up to date. Restart Vocs Code to use the new version.');
    const again = await app.restart({ runsFrom });
    await eventually(() => expect(line(again)).toBe('Merged. Your local main is up to date.'));
  });
});

it('keeps the switch where an earlier version can still read the file, which then drops it', async () => {
  const world = await makeWorld();
  const { id } = await world.service.create(world.profile({ afterMerge: 'leave' }));
  await world.close();
  const userData = path.join(world.dir, 'data');
  const saved = async () => { const store = new BotStore(userData); await store.load(); expect(store.problem).toBeUndefined(); return store.current.bots; };
  expect(await saved()).toMatchObject([{ id, afterMerge: 'leave' }]);
  await changeWithOldApp(path.join(userData, 'bots.json'), (state) => { expect(state.bots).toHaveLength(1); });
  const [after] = await saved();
  expect(after!.id).toBe(id);
  expect(after).not.toHaveProperty('afterMerge');
});
