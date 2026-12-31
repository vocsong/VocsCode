/** Whether a review survives a moved target branch (N06, N07), in real repositories. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const { runCapture } = vi.hoisted(() => ({ runCapture: vi.fn() }));
import type * as Runtime from '../src/main/runtime';
let github = false;
vi.mock('../src/main/runtime', async (original) => {
  const real = await original<typeof Runtime>();
  return { ...real, which: (name: string) => (github && name === 'gh' ? 'gh' : real.which(name)), runCapture: (cmd: string, ...rest: [string[]]) => (github && cmd === 'gh' ? runCapture(cmd, ...rest) : real.runCapture(cmd, ...rest)) };
});

import { gitRetest, gitTestedBase, gitTestedChecks } from '../src/main/git';
import { checkBase, draftRule, movedBefore, runsOnEdit } from '../src/main/review/base';
import { describeChange } from '../src/main/review/snapshot';
import { git } from './support/bots';

const dirs: string[] = [];
afterEach(async () => { github = false; runCapture.mockReset(); for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

type Files = Record<string, string | null>;
const START: Files = {
  'package.json': '{"name":"app","dependencies":{"zod":"4"}}', 'AGENTS.md': 'Keep sums right.\n', 'src/add.ts': "import { z } from 'zod';\nimport { log } from './log';\nexport const add = (a: number, b: number) => a - b;\n",
  'src/log.ts': 'export const log = 1;\n', 'src/near.ts': 'export const near = 1;\n', 'lib/uses.ts': "export { add } from '../src/add.js';\n", 'other/far.ts': 'export const far = 1;\n', 'docs/a.md': 'a\n'
};
/** A reviewed commit on `job`, and `main` where it was then. */
async function reviewed(change: Files = { 'src/add.ts': START['src/add.ts']!.replace('a - b', 'a + b') }, start: Files = {}) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-base-'));
  dirs.push(repo);
  const commit = async (files: Files) => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(repo, name);
      if (text === null) await fs.rm(file);
      else { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'Change');
    return git(repo, 'rev-parse', 'HEAD');
  };
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  const sha = await commit({ ...START, ...start });
  git(repo, 'checkout', '-qb', 'job');
  const head = await commit(change);
  const candidate = { head, mergeBase: sha, target: { name: 'main', sha }, shown: true, brief: 1, ...await describeChange(repo, sha, head, sha) };
  /** Others merge this. */
  const move = async (files: Files) => { git(repo, 'checkout', '-q', 'main'); return commit(files); };
  const look = (base: string, over: { head?: string; brief?: number } = {}) => checkBase(repo, candidate, { head, brief: 1, base, ...over });
  return { repo, head, sha, candidate, commit, move, look };
}
const BOTH = ['standards', 'spec'];

it('N06: survives a move in files without a connection, with the reason', async () => {
  const { move, look, sha } = await reviewed();
  expect(await look(sha)).toMatchObject({ redo: [] });
  expect(await look(await move({ 'other/far.ts': 'export const far = 2;\n', 'docs/b.md': 'b\n', 'src/note.md': 'n\n' }))).toEqual({ files: [], redo: [], reason: 'no shared files' });
});

it.each<[string, Files, string[], string, { change?: Files; start?: Files }?]>([
  ['the same file, elsewhere in it', { 'src/add.ts': `${START['src/add.ts']!}\n\n\n\nexport const more = 1;\n` }, BOTH, 'both changed src/add.ts', { change: { 'src/add.ts': `// First\n${START['src/add.ts']!}` } }],
  ['the file renamed there', { 'src/add.ts': null, 'src/sum.ts': START['src/add.ts']! }, BOTH, 'both changed src/add.ts'],
  ['a file the change renamed', { 'src/near.ts': 'export const near = 2;\n' }, BOTH, 'both changed src/near.ts', { change: { 'src/near.ts': null, 'src/close.ts': START['src/near.ts']! } }],
  ['a file the change imports', { 'src/log.ts': 'export const log = 2;\n' }, BOTH, 'connected with'],
  ['a file that imports the change', { 'lib/uses.ts': "export { add as sum } from '../src/add.js';\n" }, BOTH, 'connected with'],
  ['a file that imported the change until then', { 'lib/uses.ts': 'export {};\n' }, BOTH, 'connected with'],
  ['a neighbour, where imports are worked out at run time', { 'src/near.ts': 'export const near = 2;\n' }, BOTH, 'connected with', { change: { 'src/load.ts': 'export const load = (name: string) => import(name);\n' } }],
  ['a neighbour, where an import has a name of its own', { 'src/near.ts': 'export const near = 2;\n' }, BOTH, 'connected with', { change: { 'src/alias.ts': "import '@/near';\n" } }],
  ['a neighbour in a language it can’t read', { 'src/b.py': 'x = 2\n' }, BOTH, 'connected with', { change: { 'src/a.py': 'import b\n' }, start: { 'src/b.py': 'x = 1\n' } }],
  ['a rule document only', { 'AGENTS.md': 'Keep sums wrong.\n' }, ['standards'], 'rules changed']
])('N07: is done again after a move in %s', async (_what, there, redo, reason, { change, start } = {}) => {
  const { move, look } = await reviewed(change, start);
  const found = await look(await move(there));
  expect(found).toMatchObject({ redo, reason: expect.stringContaining(reason) as string });
  expect(found.newer ?? false).toBe(false);
});

it('N07: is done again on a conflict, a rewritten target, other criteria and whatever Git can’t tell', async () => {
  const { repo, sha, commit, move, look } = await reviewed();
  expect(await look(sha, { brief: 2 })).toMatchObject({ redo: ['spec'] });
  expect(await look('f'.repeat(40))).toMatchObject({ redo: BOTH, reason: expect.stringContaining('can’t tell') as string });
  expect(await look(await move({ 'src/add.ts': START['src/add.ts']!.replace('a - b', 'b - a') }))).toMatchObject({ redo: BOTH, conflict: true });
  git(repo, 'checkout', '-q', '--orphan', 'anew');
  await commit({ 'x.md': 'x' });
  git(repo, 'branch', '-qf', 'main', 'anew');
  expect((await look(git(repo, 'rev-parse', 'main'))).redo).toEqual(BOTH);
});

it('goes by what the reviewer was shown when the target had moved before the review', async () => {
  const { repo, candidate, head, sha, move } = await reviewed();
  await move({ 'src/log.ts': 'export const log = 2;\n' });
  const base = await move({ 'other/far.ts': 'export const far = 2;\n' });
  expect(await movedBefore(repo, candidate, base)).toEqual(['src/log.ts']);
  expect(await movedBefore(repo, candidate, sha)).toEqual([]);
  const late = { ...candidate, target: { name: 'main', sha: base } };
  expect(await checkBase(repo, late, { head, base, brief: 1 })).toMatchObject({ redo: [] });
  expect(await checkBase(repo, { ...late, shown: false }, { head, base, brief: 1 })).toMatchObject({ redo: BOTH, files: ['src/log.ts'] });
});

it('rule 1: counts for a head that only took the target in, not for one with anything else in it', async () => {
  const { repo, head, move, commit, look } = await reviewed();
  const base = await move({ 'other/far.ts': 'export const far = 2;\n' });
  git(repo, 'checkout', '-q', 'job');
  git(repo, 'merge', '-q', '--no-edit', 'main');
  expect(await look(base, { head: git(repo, 'rev-parse', 'HEAD') })).toMatchObject({ redo: [], reason: expect.stringContaining('without changes by hand') as string });
  await commit({ 'other/far.ts': 'export const far = 3;\n' });
  expect(await look(base, { head: git(repo, 'rev-parse', 'HEAD') })).toMatchObject({ redo: BOTH });
  git(repo, 'checkout', '-q', '-B', 'job', head);
  git(repo, 'rebase', '-q', 'main');
  expect(await look(base, { head: git(repo, 'rev-parse', 'HEAD') })).toMatchObject({ redo: [] });
  // More work on the old base is no question of the target.
  git(repo, 'checkout', '-q', '-B', 'job', head);
  expect(await look(base, { head: await commit({ 'src/more.ts': 'export {};\n' }) })).toMatchObject({ redo: BOTH, newer: true });
});

it('N11: finds the draft rule and the trigger of a project in its target branch', async () => {
  const { repo, move } = await reviewed();
  const ci = (types: string) => `name: CI\non:\n  pull_request:\n    # Edits need a fresh result.\n    ${types}\n  push:\n    branches: [main]\njobs: {}\n`;
  const plain = await move({ '.github/workflows/ci.yml': ci('branches: [main]') });
  expect([await draftRule(repo, plain), await runsOnEdit(repo, plain, 'CI')]).toEqual([undefined, false]);
  const strict = await move({ '.github/workflows/ci.yml': ci('types: [opened, synchronize, edited]'), 'AGENTS.md': 'Test it. Keep the PR a draft while required proof is missing. Then merge.\n' });
  expect(await draftRule(repo, strict)).toEqual({ file: 'AGENTS.md', says: 'Keep the PR a draft while required proof is missing.' });
  expect([await runsOnEdit(repo, strict, 'CI'), await runsOnEdit(repo, strict, 'Other')]).toEqual([true, false]);
  expect(await runsOnEdit(repo, await move({ '.github/workflows/ci.yml': ci('types:\n      - opened\n      - edited') }), 'CI')).toBe(true);
  expect(await runsOnEdit(repo, await move({ '.github/workflows/ci.yml': ci('types:\n      - opened\n    # edited is off') }), 'CI')).toBe(false);
});

// ---- what GitHub says ---------------------------------------------------------------------------

const url = 'https://github.com/acme/desktop/pull/7';
const [HEAD, BASE, MERGE] = ['a', 'b', 'c'].map((letter) => letter.repeat(40)) as [string, string, string];
let run = 100;
/** The CLI as it answers for one run. `log` is what its checkout printed. */
function answers(over: { others?: string[]; event?: string; sha?: string; parents?: string[]; log?: string; body?: string; head?: string } = {}) {
  github = true;
  const id = ++run;
  const link = `https://github.com/acme/desktop/actions/runs/${id}/job/2`;
  const sent: { args: string[]; input?: string }[] = [];
  runCapture.mockImplementation(async (_cmd: string, args: string[], options: { input?: string }) => {
    const target = args.find((arg) => arg.startsWith('repos/')) ?? '';
    const said = (value: unknown) => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
    if (args.includes('PATCH')) { sent.push({ args, ...(options.input ? { input: options.input } : {}) }); return said({}); }
    if (args[1] === 'checks') return said([{ name: 'test', workflow: 'CI', state: 'SUCCESS', link }]);
    const printed = (sha: string) => `x [command]/usr/bin/git log -1 --format=%H\nx ${sha}\n`;
    if (over.others && target.endsWith('/logs')) { const at = Number(/jobs\/(\d+)/.exec(target)![1]) - 3; return said(at < 0 ? 'Sums up.\n' : printed(over.others[at]!)); }
    if (target.endsWith('/logs')) return said(over.log ?? `2026-12-31T02:33:20.28Z [command]/usr/bin/git log -1 --format=%H\n2026-12-31T02:33:20.29Z ${MERGE}\n2026-12-31T02:33:21.00Z log -1 --format=%H\n2026-12-31T02:33:21.00Z ${'d'.repeat(40)}\n`);
    if (target.includes('/jobs')) return said({ jobs: [2, ...(over.others ?? []).map((_, at) => at + 3)].map((id) => ({ id, conclusion: 'success' })) });
    if (target.includes('/actions/runs/')) return said({ event: over.event ?? 'pull_request', head_sha: over.sha ?? HEAD });
    if (target.includes('/git/commits/')) return target.endsWith(MERGE) ? said({ parents: (over.parents ?? [BASE, HEAD]).map((sha) => ({ sha })) }) : { code: 1, stdout: '', stderr: '' };
    return said({ state: 'open', body: over.body ?? 'What it does.', head: { sha: over.head ?? HEAD }, base: { ref: 'develop' } });
  });
  return { link, sent };
}

it('N08: takes a target as tested only from the parents of the commit the run checked out', async () => {
  answers();
  expect(await gitTestedChecks(url, HEAD)).toEqual([{ name: 'test', workflow: 'CI', base: BASE }]);
  for (const over of [{ event: 'workflow_dispatch' }, { sha: BASE }, { parents: [BASE, 'e'.repeat(40)] }, { parents: [HEAD] }, { parents: [HEAD, BASE] }, { log: 'Nothing was checked out.\n' }]) {
    const { link } = answers(over);
    expect(await gitTestedBase(link, HEAD), JSON.stringify(over)).toBeUndefined();
  }
  // One that sums up others goes by all of them.
  expect(await gitTestedBase(answers({ others: [MERGE, MERGE] }).link, HEAD)).toBe(BASE);
  expect(await gitTestedBase(answers({ others: [MERGE, HEAD] }).link, HEAD)).toBeUndefined();
  expect(await gitTestedBase('https://example.com/acme/desktop/actions/runs/1', HEAD)).toBeUndefined();
});

it('writes the tip into the description once, keeps the rest, and leaves a changed pull request alone', async () => {
  const mark = `<!-- Vocs Code: tested together with develop at ${MERGE} -->`;
  const { sent } = answers({ body: `What it does.\n\n${mark}` });
  expect(await gitRetest(url, HEAD, { name: 'develop', sha: BASE })).toMatchObject({ ok: true });
  expect(sent.map(({ input }) => JSON.parse(input!) as unknown)).toEqual([{ body: `What it does.\n\n${mark.replace(MERGE, BASE)}` }]);
  const back = answers();
  expect(await gitRetest(url, HEAD, { name: 'develop', sha: BASE }, () => false)).toMatchObject({ ok: false });
  expect(back.sent).toEqual([]);
  const other = answers({ head: BASE });
  expect(await gitRetest(url, HEAD, { name: 'develop', sha: BASE })).toMatchObject({ ok: false });
  expect(other.sent).toEqual([]);
});
