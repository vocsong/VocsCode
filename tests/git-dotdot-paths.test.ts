/**
 * Git diff and discard through the registered handlers: a file whose first path segment starts
 * with `..` is inside the repository, while a symlink or junction that leaves it is refused before
 * any read or delete.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandlerRegistry, type HandlerDeps } from '../src/main/handlers';
import { isOutsideWorkspace } from '../src/main/harness/permissions';

let scratch: string;
let repo: string;
let outside: string;
let sessionCwd: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });

const openPath = vi.fn(async () => undefined);
function registry() {
  return createHandlerRegistry({
    desktop: { openPath },
    sessions: { get: (id: string) => (id === 's1' ? { id: 's1', cwd: sessionCwd, config: { projectRoot: repo } } : undefined), list: () => [] },
    settings: { get: () => ({ folders: [] }) },
    log: () => undefined,
  } as unknown as HandlerDeps);
}
const diff = (file: string) => registry().invoke('git:diff', { sessionId: 's1', path: file });
const revert = (file: string) => registry().invoke('git:revert', { sessionId: 's1', path: file });
const open = (file: string) => registry().invoke('app:openPath', { sessionId: 's1', path: file });
const openInEditor = (file: string) => registry().invoke('app:openInEditor', { sessionId: 's1', path: file });

beforeEach(async () => {
  scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-dotdot-')));
  repo = path.join(scratch, 'repo');
  outside = path.join(scratch, 'outside');
  await fs.mkdir(repo);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'victim.txt'), 'keep me\n');
  sessionCwd = repo;
  openPath.mockClear();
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

afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

describe('in-repository ..name paths', () => {
  it('shows the diff of a tracked file under a ..name folder', async () => {
    expect(await diff('..foo/a.txt')).toMatchObject({ diff: expect.stringContaining('+after') });
  });

  it('discards changes to a tracked file under a ..name folder', async () => {
    expect(await revert('..foo/a.txt')).toEqual({ ok: true });
    expect(await fs.readFile(path.join(repo, '..foo', 'a.txt'), 'utf8')).toBe('before\n');
  });

  it('restores, not deletes, a tracked file when the session works in a subfolder', async () => {
    await fs.mkdir(path.join(repo, 'sub'));
    sessionCwd = path.join(repo, 'sub');
    expect(await revert('..foo/a.txt')).toEqual({ ok: true });
    expect(await fs.readFile(path.join(repo, '..foo', 'a.txt'), 'utf8')).toBe('before\n');
  });

  it('opens a file under a ..name folder', async () => {
    await open('..foo/a.txt');
    expect(openPath).toHaveBeenCalledExactlyOnceWith(path.join(repo, '..foo', 'a.txt'));
  });

  it('treats a name with glob characters as that file only', async () => {
    await fs.mkdir(path.join(repo, 'src'));
    await fs.writeFile(path.join(repo, 'src', 'a1.txt'), 'tracked\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Add a1');
    await fs.writeFile(path.join(repo, 'src', 'a1.txt'), 'edited\n');
    await fs.writeFile(path.join(repo, 'src', 'a[1].txt'), 'untracked\n');
    expect(await diff('src/a[1].txt')).toMatchObject({ diff: expect.stringContaining('+untracked') });
    expect(await revert('src/a[1].txt')).toEqual({ ok: true });
    await expect(fs.stat(path.join(repo, 'src', 'a[1].txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(repo, 'src', 'a1.txt'), 'utf8')).toBe('edited\n');
  });

  it('discards an untracked link without following it', async () => {
    await fs.symlink(path.join(repo, 'gone'), path.join(repo, 'dangling'), 'junction');
    expect(await revert('dangling')).toEqual({ ok: true });
    await expect(fs.lstat(path.join(repo, 'dangling'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('discards an untracked file named by its absolute path', async () => {
    await fs.writeFile(path.join(repo, '..foo', 'abs.txt'), 'x\n');
    expect(await revert(path.join(repo, '..foo', 'abs.txt'))).toEqual({ ok: true });
    await expect(fs.stat(path.join(repo, '..foo', 'abs.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('shows and discards an untracked file under a ..name folder', async () => {
    await fs.writeFile(path.join(repo, '..foo', 'new.txt'), 'fresh\n');
    expect(await diff('..foo/new.txt')).toMatchObject({ diff: expect.stringContaining('+fresh') });
    expect(await revert('..foo/new.txt')).toEqual({ ok: true });
    await expect(fs.stat(path.join(repo, '..foo', 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('paths that leave the repository', () => {
  it('refuses a lexical escape before Git runs', async () => {
    expect(await diff('../outside/victim.txt')).toEqual({ diff: 'Path outside workspace' });
    expect(await revert('../outside/victim.txt')).toEqual({ ok: false, error: 'Path outside workspace' });
  });

  it.each(['..link', 'link'])('never reads or deletes through a %s junction to outside the repository', async (name) => {
    await fs.symlink(outside, path.join(repo, name), 'junction');
    expect(await diff(`${name}/victim.txt`)).toEqual({ diff: 'Path outside workspace' });
    expect(await revert(`${name}/victim.txt`)).toEqual({ ok: false, error: 'Path outside workspace' });
    await open(`${name}/victim.txt`);
    expect(openPath).not.toHaveBeenCalled();
    expect(await openInEditor(`${name}/victim.txt`)).toEqual({ ok: false, error: 'Path is outside the session workspace' });
    expect(await fs.readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep me\n');
  });
});

describe('isOutsideWorkspace', () => {
  it('treats a child whose name starts with .. as inside, on both path flavours', () => {
    for (const [p, cwd] of [[path.posix, '/proj'], [path.win32, 'C:\\proj']] as const) {
      expect(isOutsideWorkspace(cwd, '..foo/a.txt', p)).toBe(false);
      expect(isOutsideWorkspace(cwd, '..', p)).toBe(true);
      expect(isOutsideWorkspace(cwd, '../x', p)).toBe(true);
      expect(isOutsideWorkspace(cwd, '.', p)).toBe(false);
    }
  });
});
