import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../resources/skills/vcore/scripts/builders.mjs');
let root: string;
let state: string;
let brief: string;
const run = 'test-run';

function invoke(subcommand: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, subcommand, '--state', state, '--run', run, ...args], {
    encoding: 'utf8', timeout: 12_000, windowsHide: true
  });
}

function cli(subcommand: string, ...args: string[]) {
  const result = invoke(subcommand, ...args);
  expect(result.stderr, result.error?.message).toBe('');
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

function file(id: string) {
  return path.join(state, 'builders', run, `${id}.json`);
}

function read(id: string) {
  return JSON.parse(readFileSync(file(id), 'utf8'));
}

function start(id: string, code: string, estimate = '8') {
  const log = path.join(state, 'logs', `${id}.log`);
  expect(cli('start', '--id', id, '--slice', 'S2', '--worktree', root, '--branch', 'builder/test',
    '--base', 'main', '--harness', 'fake', '--model', 'test', '--thinking', 'low', '--estimate', estimate,
    '--brief', brief, '--log', log, '--', process.execPath, '-e', code)).toBe(file(id));
  return log;
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'builders process '));
  state = path.join(root, '.vocs-code', 'playbooks');
  brief = path.join(root, 'brief.txt');
  writeFileSync(brief, 'build this');
});

afterEach(() => {
  if (existsSync(path.join(state, 'builders', run))) {
    for (const id of ['done', 'dead', 'hang', 'next']) {
      if (existsSync(file(id))) invoke('stop', '--id', id);
    }
  }
  rmSync(root, { recursive: true, force: true });
});

it('starts detached, publishes the record before executing and sends the brief and both output streams', async () => {
  const log = start('done', `const fs = require('node:fs');
    const path = process.env.VOCS_BUILDER_STATUS;
    const input = fs.readFileSync(0, 'utf8');
    console.log(input); console.error('stderr marker');
    const record = JSON.parse(fs.readFileSync(path));
    fs.writeFileSync(path + '.tmp', JSON.stringify({...record, status: 'done', summary: input}));
    fs.renameSync(path + '.tmp', path);`);
  expect(read('done')).toMatchObject({ id: 'done', slice: 'S2', branch: 'builder/test', harness: 'fake',
    model: 'test', thinking: 'low', worktree: root, estimateMinutes: 8, log,
    pid: expect.any(Number), processStartTime: expect.any(String), startedAt: expect.any(String) });
  await expect.poll(() => read('done'), { timeout: 4000 }).toMatchObject({ status: 'done', summary: 'build this' });
  expect(readFileSync(log, 'utf8')).toMatch(/build this\r?\nstderr marker/);
});

function amend(id: string, fields: object) {
  writeFileSync(file(id), JSON.stringify({ ...read(id), ...fields }));
}

it('marks a builder that exits without final status failed', async () => {
  start('dead', 'process.exit(0)');
  await expect.poll(() => cli('status'), { timeout: 6000 }).toMatch(/dead\s+failed/);
  expect(read('dead')).toMatchObject({ endedAt: expect.any(String), summary: expect.stringContaining('exited') });
}, 10_000);

it.each(['quiet', 'estimate'])('stalls a live builder at the %s threshold', (reason) => {
  const log = start('hang', 'setInterval(() => {}, 1000)');
  const old = new Date(Date.now() - (reason === 'quiet' ? 15 : 17) * 60_000 - 5000);
  amend('hang', { startedAt: old.toISOString(), ...(reason === 'quiet' ? { logGrewAt: old.toISOString(), estimateMinutes: 30 } : {}) });
  utimesSync(log, old, old);
  expect(cli('status')).toMatch(/hang\s+stalled/);
  expect(read('hang').summary).toContain(reason === 'quiet' ? '15 minutes' : 'twice its estimate');
}, 10_000);

it('does not stop a reused PID and can still stop the original tree', () => {
  start('hang', 'setInterval(() => {}, 1000)');
  const { processStartTime } = read('hang');
  try {
    amend('hang', { processStartTime: 'different' });
    expect(invoke('stop', '--id', 'hang').stderr).toContain('start time differs');
    expect(read('hang').status).toBe('running');
  } finally {
    amend('hang', { processStartTime });
  }
  expect(cli('status')).toMatch(/hang\s+running/);
  expect(cli('stop', '--id', 'hang')).toContain('stopped');
  expect(read('hang').status).toBe('stopped');
}, 12_000);

it('watches the first transition, using the minimum estimate then clamping the poll interval', async () => {
  const trigger = path.join(root, 'finish');
  start('done', `const fs = require('node:fs'); const file = process.env.VOCS_BUILDER_STATUS;
    const poll = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return;
      clearInterval(poll); fs.writeFileSync(file + '.tmp', JSON.stringify({...JSON.parse(fs.readFileSync(file)),status:'done',summary:'finished'}));
      fs.renameSync(file + '.tmp', file);
    }, 10);`, '2');
  start('next', 'setInterval(() => {}, 1000)', '40');
  const watcher = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run]);
  let output = '';
  let errors = '';
  const exited = new Promise((resolve) => watcher.once('close', resolve));
  watcher.stderr.on('data', (chunk) => { errors += chunk; });
  watcher.stdout.on('data', (chunk) => { output += chunk; });
  try {
    await expect.poll(() => output, { timeout: 5000 }).toContain('1 min');
    watcher.kill();
    await exited;
    const quick = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run, '--interval-min', '0.002']);
    const done = new Promise((resolve) => quick.once('close', resolve));
    let quickOutput = '';
    quick.stdout.on('data', (chunk) => {
      quickOutput += chunk;
      if (quickOutput.includes('0.002 min') && !existsSync(trigger)) writeFileSync(trigger, '');
    });
    try {
      expect(await done).toBe(0);
      expect(quickOutput).toMatch(/done\s+done/);
      expect(quickOutput).not.toMatch(/next\s+running/);
      expect(read('next').status).toBe('running');
    } finally { quick.kill(); }
    expect(errors).toBe('');
  } finally { watcher.kill(); }
}, 15_000);

it('caps watch at twice the largest estimate even when the poll interval is much longer', () => {
  start('hang', 'setInterval(() => {}, 1000)', '0.03');
  expect(cli('watch', '--interval-min', '5')).toMatch(/hang\s+stalled/);
  const next = cli('watch');
  expect(next).toContain('Watch limit reached');
  expect(next).not.toMatch(/all settled|hang\s+stalled/);
}, 16_000);

it.each(['done', 'failed'])('reports stalled once and tracks the live builder until %s', async (outcome) => {
  const trigger = path.join(root, 'finish');
  start('hang', `const fs = require('node:fs'); const file = process.env.VOCS_BUILDER_STATUS;
    const poll = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return;
      clearInterval(poll);
      if (${outcome === 'done'}) {
        fs.writeFileSync(file + '.tmp', JSON.stringify({...JSON.parse(fs.readFileSync(file)),status:'done'}));
        fs.renameSync(file + '.tmp', file);
      }
    }, 10);`);
  amend('hang', { logGrewAt: new Date(Date.now() - 16 * 60_000).toISOString() });
  expect(cli('watch')).toMatch(/hang\s+stalled/);
  const watcher = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run, '--interval-min', '0.002']);
  const exited = new Promise((resolve) => watcher.once('close', resolve));
  let output = '';
  watcher.stdout.on('data', (chunk) => {
    output += chunk;
    if (output.includes('Polling every') && !existsSync(trigger)) writeFileSync(trigger, '');
  });
  try {
    expect(await exited).toBe(0);
    expect(output.match(new RegExp(`hang\\s+${outcome}`, 'g'))).toHaveLength(1);
    expect(output).not.toMatch(/hang\s+stalled|all settled/);
    expect(cli('watch')).toBe('all settled');
  } finally { watcher.kill(); }
}, 16_000);

it('stops a worktree child left behind after the supervisor exits', async () => {
  const program = path.join(root, 'orphan.cjs');
  const pidFile = path.join(root, 'orphan.pid');
  const unrelatedFile = path.join(root, 'unrelated.pid');
  writeFileSync(program, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1000);`);
  const log = start('dead', `const child = require('node:child_process').spawn(process.execPath, [${JSON.stringify(program)}],
    {stdio:'ignore', detached: process.platform === 'win32', windowsHide: true});
    child.on('error', console.error);
    const fs = require('node:fs');
    const outside = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      {stdio:'ignore', cwd: require('node:path').dirname(process.cwd()), detached: process.platform === 'win32', windowsHide: true});
    outside.unref();
    fs.writeFileSync(${JSON.stringify(unrelatedFile)}, String(outside.pid));
    const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)})) clearInterval(wait); }, 20);
    child.unref();`);
  const children = () => [pidFile, unrelatedFile].map((file) => existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0);
  const alive = (pid: number) => {
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
    if (process.platform === 'win32') return true;
    const stat = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
    return stat.status === 0 && !stat.stdout.trim().startsWith('Z');
  };
  try {
    await expect.poll(() => children().every((pid) => pid > 1), { timeout: 4000 }).toBe(true);
    expect(readFileSync(log, 'utf8')).toBe('');
    const [pid, unrelated] = children();
    await expect.poll(() => cli('status'), { timeout: 6000 }).toMatch(/dead\s+failed/);
    expect(alive(pid)).toBe(true);
    expect(alive(unrelated)).toBe(true);
    expect(cli('stop', '--id', 'dead')).toContain('stopped');
    await expect.poll(() => alive(pid), { timeout: 3500 }).toBe(false);
    expect(alive(unrelated)).toBe(true);
  } finally {
    for (const child of children()) if (child > 1 && alive(child)) process.kill(child, 'SIGKILL');
  }
}, 18_000);

it.each([['--help'], ['cleanup', '--help']])('prints usage without requiring state or run: %s', (...args) => {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });
  expect(result.stdout).toContain('Usage:');
  expect(result.stdout).toContain('sweep');
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});
