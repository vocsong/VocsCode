/**
 * S16, batches: Q05 and Q06 with real Git on repositories made here and thrown away, and the splitting by itself
 * against every small case.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Batches, type BatchDeps, type BatchPlan, type Ready } from '../src/main/integration/batch';
import { decide, withNeeds, type Decision, type Member, type Tried } from '../src/main/integration/bisect';
import { bareGit, type Candidate } from '../src/main/integration/build';
import { isExact, moveTarget, type Evidence } from '../src/main/integration/write';
import { ReviewStore } from '../src/main/review/store';
import { env, git, tempDir, world } from './support/disposable-target';
import { openWithAppBeforeS7 } from './support/review-store-abea48bb';

/** Fails if one change is broken by itself, or if two are there that don't go together. */
const RULE = `import { existsSync, readdirSync, readFileSync } from 'node:fs';
if (readdirSync('.').some((name) => name.endsWith('.txt') && readFileSync(name, 'utf8').includes('broken'))) process.exit(1);
if (existsSync('saves-v2.txt') && existsSync('reads-v1.txt')) process.exit(1);
`;

/** `real`: each check is a program that runs in a checkout. Otherwise the same rule is read from the same commit, which is quicker. */
async function batches(real = false) {
  const w = await world();
  const start = await w.commit('develop', { 'check.mjs': RULE });
  const ready: Ready[] = [];
  /** Commits the files on a branch of its own. */
  const add = async (id: string, files: Record<string, string> = { [`${id}.txt`]: 'fine\n' }, more: Partial<Ready> & { from?: string | undefined } = {}): Promise<Ready> => {
    const { from = start, ...rest } = more;
    const change: Ready = { id, branch: id, title: `feat: ${id}`, head: await w.commit(id, files, from), at: ready.length + 1, ...rest };
    ready.push(change);
    return change;
  };
  /** What was checked, in order: the changes in it, or `target`. */
  const tried: string[] = [];
  const held = new Map<string, string>();
  const stop: { why?: string } = {};
  const test = vi.fn(async (candidate: Candidate): Promise<Evidence[]> => {
    tried.push(candidate.members.map(({ id }) => id).join(' ') || 'target');
    if (real) return w.test(candidate);
    const { code } = await bareGit(w.workspace, ['grep', '-q', 'broken', candidate.commit, '--', '*.txt']);
    if (code !== 0 && code !== 1) throw new Error('The commit can’t be read.');
    return [{ check: 'format', result: code ? 'passed' : 'failed', binding: { base: candidate.base, head: candidate.commit }, tests: { expected: 1, run: 1, skipped: 0, failed: code ? 0 : 1 } }];
  });
  const plan: BatchPlan = { target: 'develop', method: 'squash', checks: ['format'], author: { name: 'App', email: 'app@example.invalid' }, size: 8 };
  return {
    ...w, start, ready, add, tried, held, stop, test,
    /** An app with its own saved records. The same name again is the app after a restart. */
    app: async (deps: Partial<BatchDeps> = {}, name = 'app') => {
      const store = new ReviewStore(path.join(w.dir, name));
      const app = await Batches.open(w.host, { store, now: () => 1000, refuses: ({ id }) => held.get(id), stopped: () => stop.why, test, ...deps });
      return { store, app, run: (more: Partial<BatchPlan> = {}) => app.run(ready, w.workspace, { ...plan, ...more }) };
    },
    /** What is on the target since the start, oldest first. */
    landed: () => git(w.bare, 'log', '--reverse', '--first-parent', '--format=%s', `${start}..develop`).split('\n').filter(Boolean).map((line) => line.replace('feat: ', '')),
    saved: async () => JSON.parse(await fs.readFile(path.join(w.dir, 'app', path.basename(new ReviewStore(path.join(w.dir, 'app')).file)), 'utf8')) as { batches?: unknown[]; landings?: Array<{ state: string }> }
  };
}
/** `c1` and so on, each on a branch of its own, made in one go. */
const several = async (b: Awaited<ReturnType<typeof batches>>, broken: number[], count = 8) => {
  const names = Array.from({ length: count }, (_, index) => `c${index + 1}`);
  const stream = names.map((id, index) => {
    const content = broken.includes(index + 1) ? 'broken\n' : 'fine\n';
    return `commit refs/heads/${id}\ncommitter Test <t@example.invalid> ${1_700_000_000 + index} +0000\ndata ${id.length}\n${id}\nfrom ${b.start}\nM 100644 inline ${id}.txt\ndata ${content.length}\n${content}\n`;
  }).join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: b.bare, env, input: stream });
  const heads = git(b.bare, 'rev-parse', ...names).split(/\r?\n/);
  names.forEach((id, index) => b.ready.push({ id, branch: id, title: `feat: ${id}`, head: heads[index] ?? '', at: index + 1 }));
};

describe.concurrent('batches', () => {
  // As if the tests were started by a Git hook of another repository.
  beforeAll(() => { vi.stubEnv('GIT_DIR', path.join(tempDir(), 'somewhere-else')); });
  afterAll(() => { vi.unstubAllEnvs(); });

  it.each(['squash', 'merge'] as const)('lands a batch that passes with one check, as the commit that was checked (%s)', async (method) => {
    const b = await batches(true);
    for (const id of ['a', 'b', 'c']) await b.add(id);
    const { run } = await b.app();
    const end = await run({ method });
    if (end.state !== 'landed') throw new Error(JSON.stringify(end));
    expect(b.tried).toEqual(['a b c']);
    expect(b.landed()).toEqual(['a', 'b', 'c']);
    expect(isExact(end.landing)).toBe(true);
    expect(b.tip()).toBe(end.landing.tested[0]?.commit);
    expect((await b.saved()).batches).toEqual([]);
  });

  it('Q05: one broken change among eight is found in three rounds, and the rest is checked again as a whole', async () => {
    const b = await batches(true);
    await several(b, [6]);
    const { run } = await b.app();
    const end = await run();
    if (end.state !== 'landed') throw new Error(JSON.stringify(end));
    const all = 'c1 c2 c3 c4 c5 c6 c7 c8';
    expect(b.tried).toEqual([all, all, 'target', 'c1 c2 c3 c4', 'c1 c2 c3 c4 c5 c6', 'c1 c2 c3 c4 c5', 'c6', 'c6', 'target', 'c1 c2 c3 c4 c5 c7 c8']);
    expect(end.found).toMatchObject([{ culprit: 'c6', checks: ['format'], base: b.start, members: [{ id: 'c6', head: b.ready[5]?.head }] }]);
    expect(end.left).toMatchObject([{ id: 'c6', why: 'found' }]);
    expect(b.landed()).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c7', 'c8']);
    expect(isExact(end.landing)).toBe(true);
    // It isn't tried again until it has a new commit, or somebody asks.
    b.ready.splice(0, 8, ...b.ready.filter(({ id }) => id === 'c6'));
    expect(await run()).toMatchObject({ state: 'nothing', left: [{ id: 'c6', why: 'found' }] });
    const [before] = b.ready.splice(0, 1);
    git(path.join(b.dir, 'work'), 'fetch', '-q', b.bare, 'c6');
    await b.add('c6', { 'c6.txt': 'fine\n' }, { from: before?.head });
    expect(await run()).toMatchObject({ state: 'landed', found: [] });
  });

  it('Q05: two broken changes are both found', async () => {
    const b = await batches();
    await several(b, [2, 7]);
    const end = await (await b.app()).run();
    expect(end.found.map(({ culprit }) => culprit)).toEqual(['c2', 'c7']);
    expect(b.landed()).toEqual(['c1', 'c3', 'c4', 'c5', 'c6', 'c8']);
  });

  it('Q06: two that only fail together are kept together and nobody is blamed; neither lands, the others do', async () => {
    const b = await batches(true);
    await b.add('a');
    await b.add('saves', { 'saves-v2.txt': 'x\n' });
    await b.add('b');
    await b.add('reads', { 'reads-v1.txt': 'x\n' });
    const { run } = await b.app();
    const end = await run();
    expect(end).toMatchObject({ state: 'landed', found: [{ members: [{ id: 'saves' }, { id: 'reads' }] }] });
    expect(end.found[0]).not.toHaveProperty('culprit');
    expect(b.tried.filter((entry) => entry === 'saves' || entry === 'reads'), 'each passed twice alone').toHaveLength(4);
    expect(b.landed()).toEqual(['a', 'b']);
    // Also not one by one later, as long as both are as they were.
    b.ready.splice(0, 4, ...b.ready.filter(({ id }) => id === 'saves'));
    expect(await run()).toMatchObject({ state: 'nothing', left: [{ id: 'saves', why: 'found' }] });
    expect(await run({ size: 1 })).toMatchObject({ state: 'nothing' });
  });

  it.each([
    ['the whole passes the second time', 2, 'c1 c2 c3 c4'], ['the suspect passes the second time', 7, 'c3'], ['the target fails the second time', 8, 'target']
  ])('a check that comes and goes blames nobody, and nothing lands (%s)', async (_what, at, members) => {
    const b = await batches();
    await several(b, [3], 4);
    const { run } = await b.app({ test: async (candidate) => {
      const evidence = await b.test(candidate);
      if (b.tried.length !== at) return evidence;
      return evidence.map((entry) => ({ ...entry, ...(entry.result === 'passed' ? { result: 'failed' as const, tests: { ...entry.tests, failed: 1 } } : { result: 'passed' as const, tests: { ...entry.tests, failed: 0 } }) }));
    } });
    expect(await run()).toMatchObject({ state: 'unstable', checks: ['format'], found: [] });
    expect(b.tried).toHaveLength(at);
    expect(b.tried.at(-1)).toBe(members);
    expect(b.landed()).toEqual([]);
  });

  it('splits nothing when the target fails by itself, or when the checks could not run', async () => {
    const b = await batches();
    for (const id of ['a', 'b', 'c']) await b.add(id);
    const dead = await b.app({ test: async (candidate) => (await b.test(candidate)).map((entry) => ({ ...entry, result: 'error' as const })) });
    expect(await dead.run()).toMatchObject({ state: 'unavailable', found: [] });
    const gone = await b.app({ test: () => Promise.reject(new Error('The runner is gone.')) });
    expect(await gone.run()).toMatchObject({ state: 'unavailable', why: 'The runner is gone.' });
    // Evidence of another commit is no evidence.
    const other = await b.app({ test: async (candidate) => (await b.test(candidate)).map((entry) => ({ ...entry, binding: { ...entry.binding, head: b.start } })) });
    expect(await other.run()).toMatchObject({ state: 'unavailable' });
    b.tried.length = 0;
    await b.commit('develop', { 'develop.txt': 'broken\n' });
    expect(await (await b.app()).run()).toMatchObject({ state: 'target-fails', checks: ['format'], found: [] });
    expect(b.tried).toEqual(['a b c', 'a b c', 'target', 'target']);
    expect(b.landed()).toEqual(['develop: develop.txt']);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])('closed during run %i: the next start goes on, repeats only that run, and ends the same', async (at) => {
    const b = await batches();
    await several(b, [3], 4);
    const closed = Promise.withResolvers<undefined>();
    let runs = 0;
    const first = await b.app({ test: (candidate) => {
      if (++runs < at) return b.test(candidate);
      closed.resolve(undefined);
      return new Promise(() => undefined);
    } });
    void first.run();
    await closed.promise;
    const { run } = await b.app();
    const end = await run();
    expect(end).toMatchObject({ state: 'landed', found: [{ culprit: 'c3' }] });
    expect(b.tried).toHaveLength(9);
    expect(b.landed()).toEqual(['c1', 'c2', 'c4']);
  });

  it.each(['before', 'after'] as const)('closed right %s it landed: nothing lands twice', async (when) => {
    const b = await batches();
    for (const id of ['a', 'b']) await b.add(id);
    const closed = Promise.withResolvers<undefined>();
    const first = await b.app({ move: async (...args) => {
      if (when === 'after') await moveTarget(...args);
      closed.resolve(undefined);
      return new Promise(() => undefined);
    } });
    void first.run();
    await closed.promise;
    // It has landed already, so a hold comes too late for it, and is heard if not.
    if (when === 'after') b.held.set('a', 'You hold it.');
    const { run } = await b.app();
    expect(await run()).toMatchObject({ state: 'landed' });
    expect(b.tried).toEqual(['a b']);
    expect(b.landed()).toEqual(['a', 'b']);
    expect((await b.saved()).batches).toEqual([]);
  });

  it('the writer takes no batch whose record says something else than Git', async () => {
    const b = await batches();
    for (const id of ['a', 'b', 'c']) await b.add(id);
    let seen: Candidate | undefined;
    const { run } = await b.app({ test: (candidate) => { seen = candidate; return Promise.reject(new Error('later')); } });
    await run();
    if (!seen) throw new Error('not built');
    const candidate = seen;
    const runs = await b.test(candidate);
    const { writer } = await b.writer('other');
    const [one, two, three] = candidate.members;
    if (!one || !two || !three) throw new Error('not three');
    for (const members of [[three], [two, three], [one, three], [two, one, three], [one, { ...two, head: one.head, branch: one.branch }, three]]) {
      expect(await writer.land({ ...candidate, members }, b.workspace, runs)).toMatchObject({ state: 'refused', rebuild: true, why: expect.stringContaining('not the commit that was built') as string });
    }
    expect(b.landed()).toEqual([]);
    expect(await writer.land(candidate, b.workspace, runs)).toMatchObject({ state: 'landed' });
  });

  it('starts over when the scratch folder is gone', async () => {
    const b = await batches();
    await several(b, [6]);
    let runs = 0;
    const first = await b.app({ test: (candidate) => ++runs < 5 ? b.test(candidate) : Promise.reject(new Error('gone')) });
    expect(await first.run()).toMatchObject({ state: 'unavailable' });
    await fs.rm(b.workspace, { recursive: true, force: true });
    await fs.mkdir(b.workspace);
    expect(await (await b.app()).run()).toMatchObject({ state: 'landed', found: [{ culprit: 'c6' }] });
  });

  it('a hold while it is split takes that change out, and keeps what is known about the others', async () => {
    const b = await batches();
    await several(b, [6]);
    const { run } = await b.app({ test: async (candidate) => {
      const evidence = await b.test(candidate);
      if (b.tried.length === 4) b.held.set('c8', 'You hold it.');
      return evidence;
    } });
    const end = await run();
    expect(end).toMatchObject({ state: 'landed', found: [{ culprit: 'c6' }] });
    expect(end.left).toMatchObject([{ id: 'c8', why: 'held', detail: 'You hold it.' }, { id: 'c6', why: 'found' }]);
    expect(b.tried.filter((entry) => entry === 'c1 c2 c3 c4')).toHaveLength(1);
    expect(b.landed()).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c7']);
  });

  it('a hold in the moment it would land takes that change out, and the rest is checked again before it lands', async () => {
    const b = await batches();
    for (const id of ['a', 'b', 'c']) await b.add(id);
    let asked = 0;
    const move = vi.fn(moveTarget);
    // `b` is asked about when it is chosen, before the run, before landing, and then by the writer.
    const { run } = await b.app({ move, refuses: ({ id }) => id === 'b' && ++asked === 5 ? 'You withdrew it.' : undefined });
    const end = await run();
    expect(end).toMatchObject({ state: 'landed', left: [{ id: 'b', why: 'held', detail: 'You withdrew it.' }] });
    expect(b.tried).toEqual(['a b c', 'a c']);
    expect(move).toHaveBeenCalledTimes(1);
    expect(b.landed()).toEqual(['a', 'c']);
  });

  it('Stop all stops between two runs, lands nothing, and goes on from there later', async () => {
    const b = await batches();
    await several(b, [6]);
    const { run } = await b.app({ test: async (candidate) => {
      const evidence = await b.test(candidate);
      if (b.tried.length === 5) b.stop.why = 'You stopped all automation.';
      return evidence;
    } });
    expect(await run()).toMatchObject({ state: 'stopped', why: 'You stopped all automation.' });
    expect(await run()).toMatchObject({ state: 'stopped' });
    expect(b.tried).toHaveLength(5);
    delete b.stop.why;
    expect(await run()).toMatchObject({ state: 'landed' });
    expect(b.tried).toHaveLength(10);
  });

  it('Stop all in the moment it would land is heard too', async () => {
    const b = await batches();
    for (const id of ['a', 'b']) await b.add(id);
    let checked = 0;
    const { run } = await b.app({ stopped: () => b.tried.length && ++checked > 1 ? 'You stopped all automation.' : undefined });
    expect(await run()).toMatchObject({ state: 'refused', why: 'You stopped all automation.' });
    expect(b.landed()).toEqual([]);
  });

  it('a newer commit takes a change out, with what is built on it', async () => {
    const b = await batches();
    await b.add('a');
    const under = await b.add('b');
    await b.add('on-b', { 'on-b.txt': 'fine\n' }, { from: under.head, needs: ['b'] });
    const { run } = await b.app({ test: async (candidate) => {
      const evidence = await b.test(candidate);
      if (b.tried.length === 1) await b.commit('b', { 'b.txt': 'newer\n' });
      return evidence;
    } });
    expect(await run()).toMatchObject({ state: 'landed', left: [{ id: 'b', why: 'newer' }, { id: 'on-b', why: 'waits' }] });
    expect(b.tried).toEqual(['a b on-b', 'a']);
    expect(b.landed()).toEqual(['a']);
  });

  it('the target moves: the old pass counts for nothing, and the batch is built and checked again', async () => {
    const b = await batches();
    for (const id of ['a', 'b']) await b.add(id);
    const { run } = await b.app({ test: async (candidate) => {
      const evidence = await b.test(candidate);
      if (b.tried.length === 1) await b.commit('develop', { 'other.txt': 'b\n' });
      return evidence;
    } });
    expect(await run()).toMatchObject({ state: 'refused', rebuild: true });
    expect(await run()).toMatchObject({ state: 'landed' });
    expect(b.tried).toEqual(['a b', 'a b']);
    expect(b.landed()).toEqual(['develop: other.txt', 'a', 'b']);
  });

  it('blames the upper one of two that depend on each other, if the lower one is fine', async () => {
    const b = await batches();
    await b.add('other');
    const under = await b.add('under');
    await b.add('upper', { 'upper.txt': 'broken\n' }, { from: under.head, needs: ['under'] });
    expect(await (await b.app()).run()).toMatchObject({ state: 'landed', found: [{ culprit: 'upper', members: [{ id: 'under' }, { id: 'upper' }] }] });
    expect(b.tried, 'never without what it is built on').not.toContain('upper');
    expect(b.landed()).toEqual(['other', 'under']);
  });

  it('chooses what goes together: needs first, then the oldest, and nothing that overlaps or is sensitive', async () => {
    const b = await batches();
    await b.add('conflict', { 'other.txt': 'mine\n' }, { at: 2 });
    const base = await b.add('base', undefined, { at: 9 });
    await b.add('upper', undefined, { at: 1, from: base.head, needs: ['base'] });
    await b.add('overlaps', { 'base.txt': 'mine\n' }, { at: 10 });
    await b.add('sensitive', undefined, { at: 11, alone: true });
    await b.add('mac', undefined, { at: 12, kind: 'mac' });
    await b.add('orphan', undefined, { at: 0, needs: ['somewhere'] });
    await b.add('held', undefined, { at: 3 });
    b.held.set('held', 'You hold it.');
    await b.commit('develop', { 'other.txt': 'theirs\n' });
    const { run } = await b.app();
    const end = await run();
    expect(end.state).toBe('landed');
    expect(Object.fromEntries(end.left.map(({ id, why }) => [id, why]))).toEqual({ conflict: 'conflict', overlaps: 'waits', sensitive: 'waits', mac: 'waits', orphan: 'waits', held: 'held' });
    expect(b.landed()).toEqual(['develop: other.txt', 'base', 'upper']);
  });

  it('waits for others for a while, but not if it is full', async () => {
    const b = await batches();
    for (const id of ['a', 'b']) await b.add(id, undefined, { at: 900 });
    const { run } = await b.app();
    expect(await run({ waitMs: 500 })).toMatchObject({ state: 'waiting', until: 1400 });
    expect(await run({ waitMs: 500, size: 2 })).toMatchObject({ state: 'landed' });
  });

  it('stops splitting when it used up its runs, and says what is known', async () => {
    const b = await batches();
    await several(b, [6]);
    expect(await (await b.app()).run({ runs: 6 })).toMatchObject({ state: 'undecided', members: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], found: [] });
    expect(b.landed()).toEqual([]);
  });

  it('a size of 1, also if none is given, is S15: one change, one run, nothing repeated or saved here', async () => {
    const b = await batches();
    await b.add('a', { 'a.txt': 'broken\n' });
    await b.add('b');
    const { run } = await b.app();
    const { size: _size, ...plan }: BatchPlan = { target: 'develop', method: 'squash', checks: ['format'], author: { name: 'App', email: 'app@example.invalid' } };
    const { app } = await b.app();
    const end = await app.run(b.ready, b.workspace, plan);
    expect(end).toMatchObject({ state: 'refused', rebuild: false, why: expect.stringContaining('Not passed on') as string, found: [] });
    expect(b.tried).toEqual(['a']);
    b.ready.shift();
    await expect(run({ size: 1 }), 'the first app was replaced as the writer').resolves.toMatchObject({ state: 'refused', why: expect.stringContaining('Another writer') as string });
    const now = await b.app();
    expect(await now.run({ size: 1 })).toMatchObject({ state: 'landed' });
    expect(b.landed()).toEqual(['b']);
    expect(await b.saved()).not.toHaveProperty('batches');
  });

  it('asks again when somebody wants it, keeps its records in an older version, and lands nothing if they can’t be read', async () => {
    const b = await batches();
    await b.add('a', { 'a.txt': 'broken\n' });
    await b.add('b');
    const { store, app, run } = await b.app();
    expect(await run()).toMatchObject({ state: 'landed', found: [{ culprit: 'a' }] });
    await openWithAppBeforeS7(store.file);
    const later = await b.app();
    expect(later.app.findings('develop')).toEqual(app.findings('develop'));
    await later.app.again('a');
    expect(later.app.findings('develop')).toEqual([]);
    const state = JSON.parse(await fs.readFile(store.file, 'utf8')) as object;
    await fs.writeFile(store.file, JSON.stringify({ ...state, batches: [{ v: 2 }] }));
    await expect((await b.app()).run()).rejects.toThrow('can’t be read');
  });
});

describe('splitting', () => {
  /** Lets `decide` have its way with a batch that fails whenever `broken` says so. */
  function play(order: Member[], broken: (members: readonly string[]) => boolean): { end: Decision; runs: string[][] } {
    const tried: Array<{ members: string[]; runs: string[][] }> = [];
    const runs: string[][] = [];
    for (;;) {
      const end = decide(order, tried satisfies Tried[], 200);
      if (end.do !== 'run') return { end, runs };
      runs.push(end.members);
      expect(withNeeds(order, end.members), 'never without what it is built on').toEqual(end.members);
      let set = tried.find(({ members }) => members.join() === end.members.join());
      if (!set) tried.push(set = { members: end.members, runs: [] });
      set.runs.push(broken(end.members) ? ['check'] : []);
    }
  }
  const named = (n: number): Member[] => Array.from({ length: n }, (_, index) => ({ id: `c${index}` }));

  it('finds every single one, and every pair, in batches of up to eight', () => {
    for (let n = 1; n <= 8; n++) for (let a = 0; a < n; a++) for (let b = a; b < n; b++) {
      const pair = [...new Set([`c${a}`, `c${b}`])];
      const { end, runs } = play(named(n), (members) => pair.every((id) => members.includes(id)));
      expect(end).toEqual({ do: 'found', broken: { members: pair, checks: ['check'], ...(a === b ? { culprit: `c${a}` } : {}) } });
      // Whole twice, target twice, the suspect twice, and the rounds in between.
      if (a === b) expect(runs.length).toBeLessThanOrEqual(6 + Math.ceil(Math.log2(n)));
    }
  });

  it('whatever fails: what it names fails, and passes without any one of them', () => {
    // Every way four changes can fail in sets, as long as the target passes and the whole fails.
    const order: Member[] = [{ id: 'c0' }, { id: 'c1' }, { id: 'c2', needs: ['c0'] }, { id: 'c3' }];
    const bit = (members: readonly string[]) => order.reduce((sum, { id }, index) => sum + (members.includes(id) ? 1 << index : 0), 0);
    for (let failing = 0; failing < 1 << 14; failing++) {
      const broken = (members: readonly string[]) => bit(members) === 15 || bit(members) > 0 && Boolean(failing >> bit(members) - 1 & 1);
      const { end } = play(order, broken);
      if (end.do !== 'found') throw new Error(end.do);
      const { members, culprit } = end.broken;
      const without = members.map((id) => members.filter((other) => other !== id)).filter((rest) => withNeeds(order, rest).length === rest.length);
      if (!broken(members) || without.some(broken) || (culprit !== undefined) !== (without.length === 1) || culprit !== undefined && without[0]?.includes(culprit)) throw new Error(`${failing}: ${JSON.stringify(end)}`);
    }
  });

  it('blames nobody if it can’t be said how the others do alone', () => {
    const order = named(2);
    const tried: Tried[] = [{ members: ['c0', 'c1'], runs: [['x'], ['x']] }, { members: [], runs: [[], []] }, { members: ['c0'], runs: [[], []] }, { members: ['c1'], runs: [], impossible: true }];
    expect(decide(order, tried, 30)).toEqual({ do: 'found', broken: { members: ['c0', 'c1'], checks: ['x'] } });
  });
});
