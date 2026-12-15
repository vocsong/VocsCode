/** Discard never deletes when Git cannot say whether a file is tracked. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const runs = vi.hoisted(() => ({ lsFiles: { code: 1 as number | null, stdout: '', stderr: '', timedOut: false, truncated: false } }));
let root = '';

vi.mock('../src/main/git/exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/git/exec')>();
  return {
    ...actual,
    gitRoot: async () => root,
    git: async (_cwd: string, args: string[]) => (args.includes('ls-files') ? { ...runs.lsFiles } : { code: 0, stdout: '', stderr: '' }),
  };
});

const { gitRevertFile } = await import('../src/main/git/working-tree');

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-revert-uncertain-')));
  await fs.writeFile(path.join(root, 'kept.txt'), 'tracked content\n');
});

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it.each([
  ['a timeout', { code: null, stdout: '', stderr: '', timedOut: true, truncated: false }],
  ['a truncated answer', { code: 0, stdout: '', stderr: '', timedOut: false, truncated: true }],
  ['another git failure', { code: 128, stdout: '', stderr: 'fatal: index file corrupt', timedOut: false, truncated: false }],
])('keeps the file after %s from the tracked check', async (_label, lsFiles) => {
  runs.lsFiles = lsFiles;
  expect(await gitRevertFile(root, 'kept.txt')).toMatchObject({ ok: false, error: expect.stringContaining('git could not check kept.txt') });
  expect(await fs.readFile(path.join(root, 'kept.txt'), 'utf8')).toBe('tracked content\n');
});

it('removes the file only when Git answers "not tracked"', async () => {
  runs.lsFiles = { code: 1, stdout: '', stderr: "error: pathspec 'kept.txt' did not match", timedOut: false, truncated: false };
  expect(await gitRevertFile(root, 'kept.txt')).toEqual({ ok: true });
  await expect(fs.stat(path.join(root, 'kept.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});
