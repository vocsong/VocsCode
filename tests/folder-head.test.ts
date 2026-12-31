import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const runs = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/main/runtime', async (original) => {
  const actual = await original<typeof import('../src/main/runtime')>();
  return { ...actual, runCapture: (...args: Parameters<typeof actual.runCapture>) => { runs.count++; return actual.runCapture(...args); } };
});
import { gitFolderBranch } from '../src/main/git';

let base = '';
let repo = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const commit = () => git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
/** The answer, and how many times Git was started for it. */
const read = async (cwd = repo) => { const before = runs.count; return [await gitFolderBranch(cwd), runs.count - before] as const; };

beforeEach(() => {
  base = mkdtempSync(path.join(realpathSync(tmpdir()), 'folder-head-'));
  repo = path.join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
});
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

it('starts Git once for a checkout, then only when HEAD changes', async () => {
  // Also before the first commit.
  expect(await read()).toEqual([{ branch: 'main' }, 1]);
  for (let i = 0; i < 10; i++) expect(await read()).toEqual([{ branch: 'main' }, 0]);
  commit();
  expect(await read()).toEqual([{ branch: 'main' }, 0]);
  git(repo, 'switch', '-q', '-c', 'feature/CaseSensitive');
  expect(await read()).toEqual([{ branch: 'feature/CaseSensitive' }, 1]);
  git(repo, 'checkout', '-q', '--detach');
  const short = git(repo, 'rev-parse', '--short', 'HEAD');
  expect(await read()).toEqual([{ branch: short, detached: true }, 2]);
  expect(await read()).toEqual([{ branch: short, detached: true }, 0]);
  commit();
  expect((await read())[0]).toEqual({ branch: git(repo, 'rev-parse', '--short', 'HEAD'), detached: true });
});

it('follows a worktree to its own HEAD, and a subfolder to its repository', async () => {
  commit();
  const tree = path.join(base, 'tree');
  git(repo, 'worktree', 'add', '-q', '-b', 'task', tree);
  const sub = path.join(tree, 'a', 'b');
  mkdirSync(sub, { recursive: true });
  for (const cwd of [tree, sub]) {
    expect(await read(cwd)).toEqual([{ branch: 'task' }, 1]);
    expect(await read(cwd)).toEqual([{ branch: 'task' }, 0]);
  }
  expect((await read())[0]).toEqual({ branch: 'main' });
  git(tree, 'switch', '-q', '-c', 'next');
  for (const cwd of [tree, sub]) expect((await read(cwd))[0]).toEqual({ branch: 'next' });
});

it('starts no Git in a folder without a repository, and sees one made there', async () => {
  const plain = path.join(base, 'plain');
  mkdirSync(plain);
  expect(await read(plain)).toEqual([{}, 0]);
  git(plain, 'init', '-q', '-b', 'fresh');
  expect((await read(plain))[0]).toEqual({ branch: 'fresh' });
  rmSync(path.join(plain, '.git'), { recursive: true, force: true });
  expect(await read(plain)).toEqual([{}, 0]);
});

it('asks Git each time when the file does not say: reftable, bare and damaged repositories', async () => {
  const table = path.join(base, 'table');
  mkdirSync(table);
  git(table, 'init', '-q', '-b', 'one', '--ref-format=reftable');
  expect(await read(table)).toEqual([{ branch: 'one' }, 1]);
  git(table, 'symbolic-ref', 'HEAD', 'refs/heads/two');
  expect(await read(table)).toEqual([{ branch: 'two' }, 1]);

  const bare = path.join(base, 'bare.git');
  mkdirSync(bare);
  git(bare, 'init', '-q', '--bare', '-b', 'trunk');
  for (let i = 0; i < 2; i++) expect(await read(bare)).toEqual([{ branch: 'trunk' }, 1]);

  const broken = path.join(base, 'broken');
  mkdirSync(broken);
  writeFileSync(path.join(broken, '.git'), 'not a gitdir line');
  for (let i = 0; i < 2; i++) expect(await read(broken)).toEqual([{}, 2]);
});
