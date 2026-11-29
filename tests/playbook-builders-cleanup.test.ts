import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../resources/skills/vcore/scripts/builders.mjs');
let root: string;
let repo: string;
let state: string;
const run = 'current';
const old = new Date(Date.now() - 20 * 86_400_000);

function execute(command: string, args: string[], cwd = repo) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return result.stdout;
}
const git = (...args: string[]) => execute('git', args);
const cleanup = (action: string, ...args: string[]) => execute(process.execPath, [script, action, '--state', state, '--run', run, ...args]);

function record(id: string, worktree: string, runId = run, date = new Date()) {
  const dir = path.join(state, 'builders', runId);
  const log = path.join(state, 'logs', `${id}.log`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(log, 'log');
  const file = path.join(dir, `${id}.json`);
  writeFileSync(file, JSON.stringify({ id, slice: id, worktree, branch: `builder/${id}`, base: 'main',
    status: 'done', pid: 2_000_000_000, processStartTime: 'exited', startedAt: date.toISOString(), estimateMinutes: 5, log }));
  utimesSync(file, date, date);
  utimesSync(log, date, date);
  utimesSync(dir, date, date);
  return { dir, log };
}

function tree(id: string, tracked = true) {
  const dir = path.join(root, id);
  git('worktree', 'add', '-b', `builder/${id}`, dir, 'main');
  if (tracked) record(id, dir);
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'builder cleanup '));
  repo = path.join(root, 'repo');
  mkdirSync(repo);
  state = path.join(repo, '.vocs-code', 'playbooks');
  git('init', '-b', 'main');
  git('config', 'user.email', 'builder@example.test');
  git('config', 'user.name', 'Builder Test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.vocs-code/\n');
  git('add', '.gitignore');
  git('commit', '-m', 'base');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('removes only safe run worktrees, without following ignored links or removing nested repositories', () => {
  const merged = tree('merged');
  const dirty = tree('dirty');
  const unpushed = tree('unpushed');
  const pushed = tree('pushed');
  const nested = tree('nested');
  const unrelated = tree('unrelated', false);
  const target = path.join(root, 'target');
  mkdirSync(target);
  writeFileSync(path.join(target, 'keep'), 'keep');
  mkdirSync(path.join(merged, 'node_modules'));
  writeFileSync(path.join(merged, 'node_modules', 'ignored'), 'ignored');
  symlinkSync(target, path.join(merged, 'node_modules', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(path.join(nested, 'node_modules', 'dependency', '.git'), { recursive: true });
  writeFileSync(path.join(dirty, 'dirty.txt'), 'never delete');
  for (const dir of [unpushed, pushed]) execute('git', ['commit', '--allow-empty', '-m', 'new commit'], dir);
  git('update-ref', 'refs/remotes/origin/builder/pushed', execute('git', ['rev-parse', 'HEAD'], pushed).trim());

  expect(cleanup('cleanup', '--dry-run')).toMatch(/Would remove worktree.*merged/);
  expect(existsSync(path.join(merged, 'node_modules', 'link'))).toBe(true);
  const output = cleanup('cleanup');
  expect(output).toMatch(/Removed worktree.*merged/);
  expect(output).toMatch(/Removed worktree.*pushed/);
  expect(output).toMatch(/Kept worktree.*dirty.*dirty/);
  expect(output).toMatch(/Kept worktree.*unpushed.*unpushed/);
  expect(output).toMatch(/Kept worktree.*nested.*nested \.git/);
  expect(output).toMatch(/Kept branch builder\/merged/);
  expect([merged, pushed, dirty, unpushed, nested, unrelated].map(existsSync)).toEqual([false, false, true, true, true, true]);
  expect(readFileSync(path.join(target, 'keep'), 'utf8')).toBe('keep');
});

it('sweeps older runs only and prunes only expired records and their logs', () => {
  const stale = record('stale', path.join(root, 'gone'), 'old-run', old);
  const recent = record('recent', path.join(root, 'gone'), 'recent-run', new Date(Date.now() - 1000));
  const active = record('active', path.join(root, 'gone'));
  const newer = record('newer', path.join(root, 'gone'), 'newer-run', new Date(Date.now() + 60_000));
  const unrelatedLog = path.join(state, 'logs', 'unrelated.log');
  writeFileSync(unrelatedLog, 'unrelated');
  utimesSync(unrelatedLog, old, old);
  cleanup('sweep', '--dry-run');
  expect(existsSync(stale.log)).toBe(true);
  expect(cleanup('sweep')).toMatch(/Removed run.*old-run/);
  expect([stale.dir, stale.log, recent.dir, recent.log, active.dir, active.log, newer.dir, newer.log, unrelatedLog].map(existsSync))
    .toEqual([false, false, true, true, true, true, true, true, true]);
});
