import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../resources/skills/vcore/scripts/builders.mjs');
const isWin = process.platform === 'win32';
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
function invoke(action: string, args: string[] = [], ghScript?: string) {
  return spawnSync(process.execPath, [script, action, '--state', state, '--run', run, ...args], {
    cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 20_000,
    env: { ...process.env, VOCS_BUILDERS_GH_SCRIPT: ghScript ?? path.join(root, 'missing-gh.cjs') }
  });
}
function cleanup(action: string, ...args: string[]) {
  const result = invoke(action, args);
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return result.stdout;
}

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

it.each(['stop', 'cleanup'])('%s leaves an unrelated process that mentions the worktree alone', async (action) => {
  const dir = tree('unrelated-process');
  const { dir: runDir } = record('unrelated-process', dir);
  const file = path.join(runDir, 'unrelated-process.json');
  if (process.platform === 'win32') {
    // A missing supervisor with a genuine creation token older than the unrelated process.
    const ticks = execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}').CreationDate.ToUniversalTime().Ticks`]).trim();
    expect(ticks).toMatch(/^\d+$/);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), processStartTime: `windows:${ticks}` }));
  }
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)', dir], { cwd: repo, windowsHide: true });
  const exited = new Promise((resolve) => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    const result = invoke(action, action === 'stop' ? ['--id', 'unrelated-process'] : []);
    expect(result.status, result.stderr).toBe(0);
    expect(() => process.kill(child.pid ?? 0, 0)).not.toThrow();
    expect(existsSync(dir)).toBe(action === 'stop');
  } finally {
    child.kill();
    await exited;
  }
}, 20_000);

it.runIf(isWin)('cleanup reports the actual outcome of a Windows file lock and retries after release', async () => {
  const dir = tree('locked');
  const unrelated = path.join(root, 'unrecorded');
  mkdirSync(unrelated);
  writeFileSync(path.join(unrelated, 'keep'), 'unrelated');
  const statusFile = path.join(state, 'builders', run, 'locked.json');
  const readStatus = () => JSON.parse(readFileSync(statusFile, 'utf8'));
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:BUILDER_TEST_LOCK, 'Open', 'Read', 'Read');
     Write-Output ready; Start-Sleep -Seconds 30; $f.Dispose()`], {
    cwd: repo, windowsHide: true, env: { ...process.env, BUILDER_TEST_LOCK: path.join(dir, '.gitignore') },
  });
  const exited = new Promise((resolve) => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Lock holder exited: ${code}`)));
    });
    const output = cleanup('cleanup');
    const registered = git('worktree', 'list', '--porcelain', '-z').split('\0')
      .some((field) => field.startsWith('worktree ') && path.relative(dir, field.slice(9)) === '');
    if (registered) {
      expect(output).toMatch(/Kept worktree.*locked.*files in use; not removed/);
      expect(readStatus()).not.toHaveProperty('leftover');
    } else {
      expect(output).toContain(`partially removed (files in use): ${dir} — remaining files will be retried`);
      expect(readStatus()).toHaveProperty('leftover', dir);
    }
    expect(() => process.kill(child.pid ?? 0, 0)).not.toThrow();
    expect(existsSync(path.join(dir, '.gitignore'))).toBe(true);
    expect(git('branch', '--list', 'builder/locked')).toContain('builder/locked');
  } finally {
    child.kill();
    await exited;
  }
  expect(cleanup('cleanup')).toContain(`Removed worktree ${dir}`);
  expect(existsSync(dir)).toBe(false);
  expect(readStatus()).not.toHaveProperty('leftover');
  expect(readFileSync(path.join(unrelated, 'keep'), 'utf8')).toBe('unrelated');
}, 25_000);

it('sweep retries a recorded leftover without following junctions or deleting an unrecorded folder', () => {
  const leftover = path.join(root, 'leftover');
  const unrelated = path.join(root, 'unrelated');
  mkdirSync(leftover);
  mkdirSync(unrelated);
  writeFileSync(path.join(unrelated, 'keep'), 'unrelated');
  symlinkSync(unrelated, path.join(leftover, 'link'), isWin ? 'junction' : 'dir');
  const { dir } = record('leftover', leftover, 'old-run', old);
  const file = path.join(dir, 'leftover.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), leftover, leftoverContainer: realpathSync(root) }));

  expect(cleanup('sweep', '--dry-run')).toContain(`Would remove worktree ${leftover}`);
  expect(existsSync(path.join(leftover, 'link'))).toBe(true);
  expect(cleanup('sweep')).toContain(`Removed worktree ${leftover}`);
  expect(existsSync(leftover)).toBe(false);
  expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('leftover');
  expect(readFileSync(path.join(unrelated, 'keep'), 'utf8')).toBe('unrelated');
});

it.each([
  ['nested .git', 'contains nested .git'],
  ['root .git', 'contains .git'],
  ['registered', 'leftover is a registered worktree'],
  ['wrong container', 'leftover is outside its original worktree container'],
  ['unrecorded path', 'leftover does not match the recorded worktree'],
])('keeps an unsafe leftover: %s', (scenario, reason) => {
  const dir = scenario === 'registered' ? tree('leftover') : path.join(root, 'leftover');
  mkdirSync(dir, { recursive: true });
  const unrelated = path.join(root, 'unrelated');
  mkdirSync(unrelated);
  writeFileSync(path.join(unrelated, 'keep'), 'unrelated');
  if (scenario === 'nested .git') mkdirSync(path.join(dir, 'node_modules', 'nested', '.git'), { recursive: true });
  if (scenario === 'root .git') writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere');
  writeFileSync(path.join(dir, 'keep'), 'leftover');
  const { dir: runDir } = record('leftover', dir);
  const file = path.join(runDir, 'leftover.json');
  const leftover = scenario === 'unrecorded path' ? unrelated : dir;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), leftover,
    leftoverContainer: realpathSync(scenario === 'wrong container' ? repo : root) }));

  expect(cleanup('cleanup')).toContain(`Kept worktree ${dir}: ${reason}`);
  expect(readFileSync(path.join(dir, 'keep'), 'utf8')).toBe('leftover');
  expect(readFileSync(path.join(unrelated, 'keep'), 'utf8')).toBe('unrelated');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveProperty('leftover', leftover);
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

it.each(['match', 'wrong-base', 'fork', 'later-commit', 'missing', 'failure'])('checks squash merge evidence with gh: %s', (scenario) => {
  const dir = tree('squash');
  writeFileSync(path.join(dir, 'feature.txt'), 'feature');
  execute('git', ['add', 'feature.txt'], dir);
  execute('git', ['commit', '-m', 'feature branch'], dir);
  const head = execute('git', ['rev-parse', 'HEAD'], dir).trim();
  git('merge', '--squash', 'builder/squash');
  git('commit', '-m', 'squash PR');
  git('remote', 'add', 'origin', 'https://example.invalid/owner/project.git');
  if (scenario === 'later-commit') execute('git', ['commit', '--allow-empty', '-m', 'local follow-up'], dir);
  const fake = path.join(root, 'fake-gh.cjs');
  const calls = path.join(root, 'calls.jsonl');
  if (scenario !== 'missing') writeFileSync(fake, `const args = process.argv.slice(2);
    require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
    if (${scenario === 'failure'}) process.exit(1);
    if (args.includes('merged')) console.log(JSON.stringify([{ headRefOid: ${JSON.stringify(head)}, mergedAt: '2026-11-30T00:00:00Z',
      baseRefName: ${JSON.stringify(scenario === 'wrong-base' ? 'release' : 'main')}, headRepositoryOwner: { login: 'owner' },
      isCrossRepository: ${scenario === 'fork'} }]));
    else if (args.includes('open')) console.log('[]');
    else process.exit(2);`);
  const result = invoke('cleanup', [], fake);
  expect(result.status, result.stderr).toBe(0);
  const removed = scenario === 'match';
  expect(result.stdout).toMatch(new RegExp(`${removed ? 'Removed' : 'Kept'} worktree.*squash`));
  expect(result.stdout).toContain(`${removed ? 'Removed' : 'Kept'} branch builder/squash`);
  expect(existsSync(dir)).toBe(!removed);
  expect(git('branch', '--list', 'builder/squash').trim() !== '').toBe(!removed);
  if (scenario === 'missing' || scenario === 'failure') expect(result.stdout).toContain('ancestry only');
  if (scenario !== 'missing') {
    const queries = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(queries).toContainEqual(['pr', 'list', '--head', 'builder/squash', '--state', 'merged', '--json',
      'headRefOid,mergedAt,baseRefName,headRepositoryOwner,isCrossRepository']);
    if (removed) expect(queries).toContainEqual(expect.arrayContaining(['--state', 'open', '--base', 'builder/squash']));
  }
});

it.each(['active', 'unknown'])('sweep leaves a live builder in a %s run alone, and cleans it after that run ends', (scenario) => {
  const dir = tree('running', false);
  const brief = path.join(root, 'brief.txt');
  const log = path.join(state, 'logs', 'running.log');
  writeFileSync(brief, 'test');
  const runA = 'run-a';
  const start = { run: runA, ts: old.toISOString(), outcome: 'started' };
  const logFile = path.join(state, 'runs.jsonl');
  const currentStart = { run, ts: new Date().toISOString(), outcome: 'started' };
  const args = ['--state', state, '--run', runA];
  const file = execute(process.execPath, [script, 'start', ...args, '--id', 'running', '--slice', 'S2',
    '--base', 'main', '--worktree', dir, '--branch', 'builder/running', '--brief', brief, '--log', log,
    '--harness', 'fake', '--model', 'm', '--thinking', 'low', '--estimate', '8', '--', process.execPath,
    '-e', 'setInterval(() => {}, 1000)']).trim();
  try {
    // The current run's start is in the future of the unrecorded run's builder start.
    currentStart.ts = new Date(Date.now() + 1000).toISOString();
    writeFileSync(logFile, [...(scenario === 'active' ? [start] : []), currentStart].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const before = readFileSync(file, 'utf8');
    expect(cleanup('sweep', '--prune-days', '0')).not.toContain('Stopped running');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(existsSync(dir)).toBe(true);
    expect(execute(process.execPath, [script, 'status', ...args])).toMatch(/running\s+running/);
    writeFileSync(logFile, [start, currentStart, { ...start, ts: new Date().toISOString(), outcome: 'done' }]
      .map((row) => JSON.stringify(row)).join('\n') + '\n');
    expect(cleanup('sweep')).toContain('Stopped running');
    expect(existsSync(dir)).toBe(false);
  } finally {
    if (existsSync(file)) spawnSync(process.execPath, [script, 'stop', ...args, '--id', 'running'], { windowsHide: true });
  }
}, 25_000);

it('preserves expired run records for both a kept worktree and a kept branch', () => {
  for (const id of ['dirty', 'branch-only']) {
    const dir = tree(id, false);
    const { dir: runDir } = record(id, dir, `${id}-run`, old);
    if (id === 'dirty') writeFileSync(path.join(dir, 'untracked'), 'keep');
    else git('worktree', 'remove', dir);
    expect(cleanup('sweep', '--prune-days', '0')).toMatch(/Kept run/);
    expect(existsSync(path.join(runDir, `${id}.json`))).toBe(true);
  }
});

it.each(['cleanup', 'sweep'])('%s exits 1 for a fatal command error', (action) => {
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'builders'), 'not a directory');
  const result = invoke(action);
  expect(result.stderr).toContain('not a real directory');
  expect(result.status).toBe(1);
});

it('exits 1 for item errors but still processes other items', () => {
  const good = tree('good');
  const bad = record('bad', path.join(root, 'gone'));
  writeFileSync(path.join(bad.dir, 'bad.json'), '{');
  const result = invoke('cleanup');
  expect(result.stdout).toContain('unreadable record');
  expect(existsSync(good)).toBe(false);
  expect(result.status).toBe(1);
});
