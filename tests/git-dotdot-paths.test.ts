/** A file whose first path segment starts with `..` is inside the repository, so Git actions work on it. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { gitDiff, gitRevertFile } from '../src/main/git';

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-dotdot-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  await fs.mkdir(path.join(repo, '..foo'));
  await fs.writeFile(path.join(repo, '..foo', 'a.txt'), 'before\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Base');
  await fs.writeFile(path.join(repo, '..foo', 'a.txt'), 'after\n');
});

afterEach(async () => { await fs.rm(repo, { recursive: true, force: true }); });

it('shows the diff of a file under a ..name folder', async () => {
  const { diff } = await gitDiff(repo, '..foo/a.txt');
  expect(diff).toContain('+after');
});

it('discards changes to a file under a ..name folder', async () => {
  expect(await gitRevertFile(repo, '..foo/a.txt')).toEqual({ ok: true });
  expect(await fs.readFile(path.join(repo, '..foo', 'a.txt'), 'utf8')).toBe('before\n');
});

it('still refuses a path that leaves the repository', async () => {
  expect(await gitDiff(repo, '../outside.txt')).toEqual({ diff: 'Path outside workspace' });
  expect(await gitRevertFile(repo, '../outside.txt')).toEqual({ ok: false, error: 'Path outside workspace' });
});
