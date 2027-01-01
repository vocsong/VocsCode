/**
 * S15, the exact commit: Q01 to Q04 with real Git on repositories made here and thrown away. Nothing in this file
 * reaches another repository: inherited `GIT_*` variables are cleared, and the app opens only what is marked.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCandidate, checkOut, DisposableTarget, type Candidate, type Change, type Method } from '../src/main/integration/build';
import { isExact, moveTarget, Writer, type Evidence, type WriterDeps } from '../src/main/integration/write';
import { ReviewStore } from '../src/main/review/store';
import { openWithAppBeforeS7 } from './support/review-store-abea48bb';
import { createTempDirs } from './support/temp-dir';

const tempDir = createTempDirs('vocs-exact-', { keep: 'all' });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();

/** The reader has to know the format the writer saves. Two changes can each be right and wrong together. */
const CHECK = `import { readFileSync } from 'node:fs';
const read = (name) => readFileSync(name, 'utf8').trim();
if (!read('reader.txt').split(' ').includes(read('writer.txt'))) process.exit(1);
`;

async function world() {
  const dir = tempDir();
  const bare = path.join(dir, 'target.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'develop', bare);
  git(bare, 'config', 'vocs.disposable', 'true');
  git(dir, 'init', '-q', '-b', 'develop', work);
  /** Commits these files on `branch`, made from `from` if it is new, and sends it to the target's repository. */
  const commit = async (branch: string, files: Record<string, string>, from?: string): Promise<string> => {
    if (from) git(work, 'checkout', '-q', '-B', branch, from);
    else if (git(work, 'branch', '--show-current') !== branch) git(work, 'checkout', '-q', branch);
    for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(work, name), content);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', `${branch}: ${Object.keys(files).join(', ')}`);
    git(work, 'push', '-q', bare, `HEAD:refs/heads/${branch}`);
    return git(work, 'rev-parse', 'HEAD');
  };
  const start = await commit('develop', { 'check.mjs': CHECK, 'reader.txt': 'v1\n', 'writer.txt': 'v1\n', 'other.txt': 'a\n' });
  const host = await DisposableTarget.open(bare);
  const workspace = path.join(dir, 'scratch');
  await fs.mkdir(workspace);
  let runs = 0;
  return {
    dir, bare, host, workspace, commit, start,
    tip: () => git(bare, 'rev-parse', 'refs/heads/develop'),
    change: async (branch: string, files: Record<string, string>): Promise<Change> => ({ id: branch, branch, title: `feat: ${branch}`, head: await commit(branch, files, start) }),
    build: (change: Change, method: Method = 'squash') => buildCandidate(host, workspace, { target: 'develop', change, method, checks: ['format'], author: { name: 'App', email: 'app@example.invalid' } }),
    /** What CI does: takes the commit, says which one it has, and runs the check in it. */
    test: async (candidate: Candidate): Promise<Evidence[]> => {
      const folder = path.join(dir, `run-${++runs}`);
      await fs.mkdir(folder);
      await checkOut(workspace, candidate, folder);
      let result: Evidence['result'] = 'passed';
      try { execFileSync(process.execPath, ['check.mjs'], { cwd: folder, env }); } catch { result = 'failed'; }
      return [{ check: 'format', result, binding: { base: candidate.base, head: git(folder, 'rev-parse', 'HEAD') }, tests: { expected: 1, run: 1, skipped: 0, failed: result === 'passed' ? 0 : 1 } }];
    },
    /** An app with its own saved records. The same name again is the app after a restart. */
    writer: async (name = 'app', deps: Partial<WriterDeps> = {}) => {
      const store = new ReviewStore(path.join(dir, name));
      return { store, writer: await Writer.open(host, { store, now: () => 1000, refuses: () => undefined, ...deps }) };
    }
  };
}
type World = Awaited<ReturnType<typeof world>>;

async function ready(w: World, name = 'feature', files: Record<string, string> = { 'feature.txt': 'x\n' }, method: Method = 'squash') {
  const change = await w.change(name, files);
  const built = await w.build(change, method);
  if (built.state !== 'built') throw new Error(`not built: ${built.state}`);
  return { change, candidate: built.candidate, runs: await w.test(built.candidate) };
}

describe.concurrent('exact commit', () => {
  // As if the tests were started by a Git hook of another repository.
  beforeAll(() => { vi.stubEnv('GIT_DIR', path.join(tempDir(), 'somewhere-else')); });
  afterAll(() => { vi.unstubAllEnvs(); });

  it.each(['squash', 'merge'] as const)('lands the commit that was tested, and only then calls it exact (%s)', async (method) => {
    const w = await world();
    const { change, candidate, runs } = await ready(w, 'feature', { 'feature.txt': 'x\n' }, method);
    expect(w.tip(), 'building writes nothing').toBe(w.start);
    const { writer } = await w.writer();
    const end = await writer.land(candidate, w.workspace, runs);
    if (end.state !== 'landed') throw new Error(JSON.stringify(end));
    expect(w.tip()).toBe(candidate.commit);
    expect(git(w.bare, 'rev-list', '--parents', '-n', '1', 'develop')).toBe([candidate.commit, w.start, ...(method === 'merge' ? [change.head] : [])].join(' '));
    expect(isExact(end.landing)).toBe(true);
    expect(isExact({ ...end.landing, tested: [{ check: 'format', commit: change.head }] })).toBe(false);
    // Asked again, it is the same landing.
    expect(await writer.land(candidate, w.workspace, runs)).toEqual(end);
    expect(writer.landings()).toHaveLength(1);
  });

  it('Q01: two writers, one target: one update, and the outdated one can’t move the branch', async () => {
    const w = await world();
    const one = await ready(w, 'one', { 'one.txt': '1\n' });
    const two = await ready(w, 'two', { 'two.txt': '2\n' });
    const old = await w.writer('first');
    const current = await w.writer('second');
    expect(await old.writer.land(one.candidate, w.workspace, one.runs)).toMatchObject({ state: 'refused', why: expect.stringContaining('Another writer') as string });
    expect(w.tip()).toBe(w.start);
    expect(await current.writer.land(two.candidate, w.workspace, two.runs)).toMatchObject({ state: 'landed' });
    expect(await current.writer.land(one.candidate, w.workspace, one.runs)).toMatchObject({ state: 'refused', rebuild: true });
    expect(w.tip()).toBe(two.candidate.commit);
  });

  it('Q01: the target itself refuses a writer that was replaced after its last look', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const old = await w.writer('first', { move: async (host, move) => { await w.writer('second'); return moveTarget(host, move); } });
    expect(await old.writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'refused', why: expect.stringContaining('Another writer') as string });
    expect(w.tip()).toBe(w.start);
    expect(old.writer.landings()).toMatchObject([{ state: 'failed' }]);
  });

  it('Q02: the target moves during the checks: built and tested again, and the old pass counts for nothing', async () => {
    const w = await world();
    const { change, candidate, runs } = await ready(w, 'writer', { 'writer.txt': 'v2\n', 'reader.txt': 'v1 v2\n' });
    const moved = await w.commit('develop', { 'other.txt': 'b\n' });
    const { writer } = await w.writer();
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'refused', rebuild: true, why: expect.stringContaining('moved') as string });
    expect(writer.landings(), 'nothing was sent').toEqual([]);
    const again = await w.build(change);
    if (again.state !== 'built') throw new Error(again.state);
    expect(again.candidate.base).toBe(moved);
    expect(await writer.land(again.candidate, w.workspace, runs)).toMatchObject({ state: 'refused', why: expect.stringContaining(again.candidate.commit) as string });
    expect(w.tip()).toBe(moved);
    expect(await writer.land(again.candidate, w.workspace, await w.test(again.candidate))).toMatchObject({ state: 'landed' });
    expect(w.tip()).toBe(again.candidate.commit);
  });

  it('Q02: the target moves after the last look: the target refuses, and nothing of it is lost', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    let moved = '';
    const { writer } = await w.writer('app', { move: async (host, move) => { moved = await w.commit('develop', { 'other.txt': 'b\n' }); return moveTarget(host, move); } });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'refused', rebuild: true });
    expect(w.tip()).toBe(moved);
    expect(writer.landings()).toMatchObject([{ state: 'failed' }]);
  });

  it('Q03: it moved and the answer is lost: the real result is found, and nothing is sent twice', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const move = vi.fn<typeof moveTarget>(async (...args) => { await moveTarget(...args); throw new Error('no answer'); });
    const { writer } = await w.writer('app', { move });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'landed' });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'landed' });
    expect(move).toHaveBeenCalledTimes(1);
    expect(w.tip()).toBe(candidate.commit);
  });

  it('Q03: it did not move and the answer is lost: that is known for sure before it may go again', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    let late: () => Promise<string | undefined> = () => Promise.reject(new Error('never sent'));
    const move = vi.fn<typeof moveTarget>(moveTarget).mockImplementationOnce((...args) => { late = () => moveTarget(...args); return Promise.reject(new Error('no answer')); });
    const { writer } = await w.writer('app', { move });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'refused', rebuild: false });
    expect(await late(), 'the old request arrives after all').toBeTypeOf('string');
    expect(w.tip()).toBe(w.start);
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'landed' });
    expect(writer.landings().map(({ state }) => state)).toEqual(['failed', 'landed']);
  });

  it.each(['before', 'after'] as const)('Q03: the app is closed right %s the write: the next start finds out what happened first', async (when) => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const closed = Promise.withResolvers<() => Promise<string | undefined>>();
    const first = await w.writer('app', { move: async (...args) => {
      if (when === 'after') await moveTarget(...args);
      closed.resolve(() => moveTarget(...args));
      return new Promise(() => undefined);
    } });
    void first.writer.land(candidate, w.workspace, runs);
    const late = await closed.promise;
    // Saved before it went out.
    expect(JSON.parse(await fs.readFile(first.store.file, 'utf8'))).toMatchObject({ landings: [{ state: 'intent', candidate: { base: w.start, commit: candidate.commit } }] });
    // Others work on meanwhile. That is an event of its own, and doesn't hide what landed.
    const later = when === 'after' ? await (async () => { git(path.join(w.dir, 'work'), 'fetch', '-q', w.bare, 'develop'); return w.commit('develop', { 'later.txt': 'y\n' }, 'FETCH_HEAD'); })() : w.start;
    const { writer } = await w.writer('app');
    expect(writer.landings()).toMatchObject([{ state: when === 'after' ? 'landed' : 'failed' }]);
    expect(await late(), 'what the closed app had sent is void').toBeTypeOf('string');
    expect(w.tip()).toBe(later);
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'landed' });
    expect(w.tip()).toBe(when === 'after' ? later : candidate.commit);
  });

  it('Q03: as long as the target can’t be asked, it stays unclear and nothing else goes there', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const away = `${w.bare}-away`;
    const { writer } = await w.writer('app', { move: async () => { await fs.rename(w.bare, away); throw new Error('no answer'); } });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'unclear' });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'unclear' });
    await fs.rename(away, w.bare);
    const again = await w.writer('app');
    expect(again.writer.landings()).toMatchObject([{ state: 'failed' }]);
  });

  it('Q04: a green head, but another combined commit: no exact claim, and the right evidence is asked for', async () => {
    const w = await world();
    // Alone it passes. Meanwhile the target gets a rule that only the two together break.
    const change = await w.change('reader', { 'reader.txt': 'v2\n', 'writer.txt': 'v2\n' });
    const head: Evidence = { check: 'format', result: 'passed', binding: { base: w.start, head: change.head }, tests: { expected: 1, run: 1, skipped: 0, failed: 0 } };
    await w.commit('develop', { 'check.mjs': `${CHECK}if (read('other.txt') !== read('reader.txt')) process.exit(1);\n`, 'other.txt': 'v1\n' });
    const built = await w.build(change);
    if (built.state !== 'built') throw new Error(built.state);
    const { candidate } = built;
    const { writer } = await w.writer();
    const asked = { state: 'refused', rebuild: false, why: `Not passed on ${candidate.commit}, the commit that would land: format.` };
    expect(await writer.land(candidate, w.workspace, [head])).toEqual(asked);
    const runs = await w.test(candidate);
    expect(runs).toMatchObject([{ result: 'failed', binding: { head: candidate.commit } }]);
    expect(await writer.land(candidate, w.workspace, [head, ...runs])).toEqual(asked);
    expect(w.tip()).toBe(candidate.base);
  });

  it('counts no run that was empty, skipped, on another base, or that failed before it passed', async () => {
    const w = await world();
    const { candidate, runs: [pass] } = await ready(w);
    if (!pass) throw new Error('no run');
    const { writer } = await w.writer();
    for (const runs of [
      [], [{ ...pass, tests: { ...pass.tests, run: 0 } }], [{ ...pass, result: 'skipped' as const }], [{ ...pass, check: 'another' }],
      [{ ...pass, binding: { ...pass.binding, base: candidate.commit } }], [{ ...pass, result: 'failed' as const }, pass]
    ]) expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'refused', rebuild: false });
    expect(w.tip()).toBe(w.start);
  });

  it('gives a conflict, a newer commit and a change that is there already back instead of building', async () => {
    const w = await world();
    const change = await w.change('feature', { 'other.txt': 'mine\n' });
    const moved = await w.commit('develop', { 'other.txt': 'theirs\n' });
    expect(await w.build(change)).toEqual({ state: 'conflict', base: moved, files: ['other.txt'] });
    await w.commit('develop', { 'other.txt': 'mine\n' });
    expect(await w.build(change)).toMatchObject({ state: 'empty' });
    await w.commit('feature', { 'more.txt': 'x\n' });
    expect(await w.build(change)).toMatchObject({ state: 'newer' });
  });

  it('refuses when the change got another commit, or the record says something else than Git', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const { writer } = await w.writer();
    const other = git(w.workspace, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit-tree', `${w.start}^{tree}`, '-p', w.start, '-m', 'something else');
    const swapped = { ...candidate, commit: other, members: candidate.members.map((member) => ({ ...member, commit: other })) };
    const passed = runs.map((run) => ({ ...run, binding: { ...run.binding, head: other } }));
    expect(await writer.land(swapped, w.workspace, passed)).toMatchObject({ state: 'refused', rebuild: true });
    await w.commit('feature', { 'more.txt': 'x\n' });
    expect(await writer.land(candidate, w.workspace, runs)).toMatchObject({ state: 'refused', rebuild: true, why: expect.stringContaining('another commit') as string });
    expect(w.tip()).toBe(w.start);
  });

  it('asks for holds and approvals again after it was saved, and sends nothing if somebody said stop meanwhile', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const move = vi.fn(moveTarget);
    const refuses = vi.fn<WriterDeps['refuses']>().mockReturnValueOnce(undefined).mockReturnValue('You stopped all automation.');
    const { writer } = await w.writer('app', { move, refuses });
    expect(await writer.land(candidate, w.workspace, runs)).toEqual({ state: 'refused', rebuild: false, why: 'You stopped all automation.' });
    expect(move).not.toHaveBeenCalled();
    expect(w.tip()).toBe(w.start);
    expect(writer.landings()).toMatchObject([{ state: 'failed', detail: 'You stopped all automation.' }]);
  });

  it('opens only a marked local bare repository without remotes', async () => {
    const w = await world();
    const refused = /not marked as disposable/;
    await expect(DisposableTarget.open('https://example.invalid/o/r.git')).rejects.toThrow('local folder');
    await expect(DisposableTarget.open(path.join(w.dir, 'work'))).rejects.toThrow(refused);
    git(w.bare, 'remote', 'add', 'origin', 'https://example.invalid/o/r.git');
    await expect(DisposableTarget.open(w.bare)).rejects.toThrow(refused);
    git(w.bare, 'remote', 'remove', 'origin');
    git(w.bare, 'config', '--unset', 'vocs.disposable');
    await expect(DisposableTarget.open(w.bare)).rejects.toThrow(refused);
  });

  it('keeps its records when an older version writes the file, and lands nothing if they can’t be read', async () => {
    const w = await world();
    const { candidate, runs } = await ready(w);
    const { store, writer } = await w.writer();
    await writer.land(candidate, w.workspace, runs);
    const saved = writer.landings();
    await openWithAppBeforeS7(store.file);
    expect((await w.writer()).writer.landings()).toEqual(saved);
    const state = JSON.parse(await fs.readFile(store.file, 'utf8')) as object;
    await fs.writeFile(store.file, JSON.stringify({ ...state, landings: [{ v: 2 }] }));
    await expect(w.writer()).rejects.toThrow('can’t be read');
  });
});
