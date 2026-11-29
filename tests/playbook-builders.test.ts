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
  expect(cli('watch')).toBe('all settled');
}, 12_000);
