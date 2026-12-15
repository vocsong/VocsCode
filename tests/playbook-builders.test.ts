import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const script = path.resolve(__dirname, '../node_modules/vstack/skills/vcore/scripts/builders.mjs');
let root: string;
let leadCwd: string;
let state: string;
let brief: string;
let cliNodeArgs: string[];
const run = 'test-run';

function invoke(subcommand: string, ...args: string[]) {
  return spawnSync(process.execPath, [...cliNodeArgs, script, subcommand, '--state', state, '--run', run, ...args], {
    cwd: leadCwd, encoding: 'utf8', timeout: 12_000, windowsHide: true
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

function exitFile(id: string) {
  return path.join(state, 'builders', run, `${id}.exit`);
}

function start(id: string, code: string, estimate = '8') {
  const log = path.join(state, 'logs', `${id}.log`);
  expect(cli('start', '--id', id, '--slice', 'S2', '--worktree', root, '--branch', 'builder/test',
    '--base', 'main', '--harness', 'fake', '--model', 'test', '--thinking', 'low', '--estimate', estimate,
    '--brief', brief, '--log', log, '--', process.execPath, '-e', code)).toBe(file(id));
  return log;
}

beforeEach(() => {
  cliNodeArgs = [];
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'builders process ')));
  leadCwd = path.join(root, 'lead');
  mkdirSync(leadCwd);
  state = path.join(root, '.vocs-code', 'playbooks');
  brief = path.join(root, 'brief.txt');
  writeFileSync(brief, 'build this');
});

afterEach(() => {
  cliNodeArgs = [];
  vi.unstubAllEnvs();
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
  const record = read('done');
  expect(record).toMatchObject({ id: 'done', slice: 'S2', branch: 'builder/test', harness: 'fake',
    model: 'test', thinking: 'low', worktree: root, estimateMinutes: 8, log,
    pid: expect.any(Number), processStartTime: expect.any(String), startedAt: expect.any(String),
    processStartedAt: expect.any(Number) });
  expect(Number.isFinite(record.processStartedAt)).toBe(true);
  // Linux boot time and POSIX ps have only second precision.
  expect(Math.abs(record.processStartedAt - Date.parse(record.startedAt))).toBeLessThan(2000);
  await expect.poll(() => read('done'), { timeout: 4000 }).toMatchObject({ status: 'done', summary: 'build this' });
  expect(readFileSync(log, 'utf8')).toMatch(/build this\r?\nstderr marker/);
});

it('records the POSIX supervisor creation time as epoch milliseconds and preserves it on settle and watch', () => {
  vi.stubEnv('TZ', 'America/New_York');
  const localStart = 'Tue Dec  1 12:34:56 2026';
  const processStartedAt = Date.UTC(2026, 11, 1, 17, 34, 56);
  // Supply a local-time ps row at launch and an empty process table at status time.
  const preload = path.join(root, 'ps-fixture.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'ps') return spawnSync(command, args, options);
      return { status: 0, stderr: '', stdout: args[0] === '-p'
        ? args[1] + ' 1 S ' + ${JSON.stringify(localStart)} + '\\n' : '' };
    };
    require('node:module').syncBuiltinESMExports();
  `);
  cliNodeArgs = ['--require', preload];
  start('dead', '');
  expect(read('dead')).toHaveProperty('processStartedAt', processStartedAt);
  expect(read('dead')).toHaveProperty('processStartTime', `posix:${localStart}`);
  expect(cli('status')).toMatch(/dead\s+failed/);
  expect(read('dead')).toHaveProperty('processStartedAt', processStartedAt);
  expect(cli('watch')).toBe('all settled');
  expect(read('dead')).toMatchObject({ watchReportedStatus: 'failed', processStartedAt });
});

it('converts Windows UTC DateTime ticks to exact epoch milliseconds', () => {
  // One tick before an exact millisecond boundary, above Number's safe integer range.
  const ticks = '639317432961239999';
  const preload = path.join(root, 'windows-clock-fixture.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'powershell.exe') return spawnSync(command, args, options);
      const pid = /ProcessId=(\\d+)/.exec(args.at(-1))?.[1];
      return { status: 0, stderr: '', stdout: pid ? pid + ' 1 ${ticks}\\r\\n' : '' };
    };
    require('node:module').syncBuiltinESMExports();
  `);
  cliNodeArgs = ['--require', preload];
  start('dead', '');
  expect(read('dead')).toMatchObject({ processStartTime: `windows:${ticks}`, processStartedAt: 1796146496123 });
});

it.each([
  { label: 'converts boot seconds and process ticks to exact epoch milliseconds', clockStatus: 0,
    bootLine: 'btime 1796146000\n', epoch: 1796146049380 },
  { label: 'omits the epoch when getconf fails despite numeric stdout', clockStatus: 1,
    bootLine: 'btime 1796146000\n', epoch: undefined },
  { label: 'omits the epoch when /proc/stat lacks btime', clockStatus: 0,
    bootLine: '', epoch: undefined }
])('Linux $label', ({ clockStatus, bootLine, epoch }) => {
  const preload = path.join(root, 'linux-clock-fixture.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const fs = require('node:fs');
    const readFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (file === '/proc/sys/kernel/random/boot_id') return 'fixture-boot\\n';
      if (file === '/proc/stat') return 'cpu  1 2 3 4\\n' + ${JSON.stringify(bootLine)} + 'processes 42\\n';
      const pid = /^\\/proc\\/(\\d+)\\/stat$/.exec(file)?.[1];
      // starttime is field 22: 17 fields follow ppid before it.
      if (pid) return pid + ' (fixture worker) S 1' + ' 0'.repeat(17) + ' 12345 0\\n';
      return readFileSync(file, ...rest);
    };
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'getconf' || args.join(' ') !== 'CLK_TCK') return spawnSync(command, args, options);
      return { status: ${clockStatus}, stderr: '', stdout: '250\\n' };
    };
    require('node:module').syncBuiltinESMExports();
  `);
  cliNodeArgs = ['--require', preload];
  start('dead', '');
  const record = read('dead');
  expect(record).toHaveProperty('processStartTime', 'linux:fixture-boot:12345');
  if (epoch === undefined) expect(record).not.toHaveProperty('processStartedAt');
  else expect(record).toHaveProperty('processStartedAt', epoch);
});

function amend(id: string, fields: object) {
  writeFileSync(file(id), JSON.stringify({ ...read(id), ...fields }));
}

it.each([
  { label: 'valid', env: 's_control_Lead-42', session: 's_control_Lead-42' },
  { label: 'unset', env: undefined, session: undefined },
  { label: 'invalid', env: 'bad/session', session: undefined },
  { label: '200-character', env: 'a' + '_'.repeat(199), session: 'a' + '_'.repeat(199) },
  { label: '201-character', env: 'a' + '_'.repeat(200), session: undefined },
  { label: 'leading underscore', env: '_lead', session: undefined }
])('records Lead attribution with a $label session id and preserves it on settle', async ({ env, session }) => {
  vi.stubEnv('VOCS_CODE_SESSION_ID', env);
  // A failing harness (exit 1 after plain output), so the record settles failed.
  const log = start('dead', `console.log(process.env.VOCS_CODE_SESSION_ID ?? 'no Lead session'); process.exitCode = 1;`);
  function expectAttribution() {
    const record = read('dead');
    if (session === undefined) expect(record).not.toHaveProperty('leadSession');
    else expect(record).toHaveProperty('leadSession', session);
    expect(record).toHaveProperty('leadCwd', leadCwd);
  }
  expectAttribution();
  await expect.poll(() => cli('status'), { timeout: 6000 }).toMatch(/dead\s+failed/);
  expect(read('dead')).toMatchObject({ endedAt: expect.any(String), summary: expect.stringContaining('exited') });
  expect(readFileSync(log, 'utf8').trim()).toBe('no Lead session');
  expect(cli('watch')).toBe('all settled');
  expect(read('dead')).toHaveProperty('watchReportedStatus', 'failed');
  expectAttribution();
}, 10_000);

const piTurn = (message: object) => ({ type: 'turn_end', message: { role: 'assistant', ...message }, toolResults: [] });
const piText = (text: string) => piTurn({ content: [{ type: 'text', text }], stopReason: 'stop' });

it.each([
  { label: 'a Pi final message', exit: 0, error: false, status: 'unreported', has: 'Committed abc1234; focused tests passed.', lacks: 'Reading the brief',
    output: [piText('Reading the brief.'), { type: 'message_end', message: { role: 'toolResult', content: [{ type: 'text', text: 'ok' }] } },
      piText('Committed abc1234; focused tests passed.'),
      { type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Committed abc1234; focused tests passed.' }], stopReason: 'stop' }], willRetry: false },
      { type: 'agent_settled' }] },
  { label: 'a Pi provider error after earlier text', exit: 0, error: true, status: 'failed', has: 'Codex error: The usage limit has been reached', lacks: 'Reading the brief',
    output: [piText('Reading the brief.'), piTurn({ content: [], stopReason: 'error', errorMessage: 'Codex error: The usage limit has been reached' }),
      { type: 'agent_settled' }] },
  { label: 'a Claude result', exit: 0, error: false, status: 'unreported', has: 'All checks green on 1a2b3c4.', lacks: 'init',
    output: [{ type: 'system', subtype: 'init', session_id: 's1' }, { type: 'result', subtype: 'success', is_error: false, result: 'All checks green on 1a2b3c4.' }] },
  { label: 'a Claude error result', exit: 0, error: true, status: 'failed', has: "You've hit your 5-hour limit", lacks: 'init',
    output: [{ type: 'system', subtype: 'init', session_id: 's1' }, { type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit" }] },
  { label: 'a Codex message followed by stderr noise', exit: 0, error: false, status: 'unreported', has: 'Committed def5678; no push.', lacks: 'rmcp',
    output: [{ type: 'thread.started', thread_id: 't1' }, { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Committed def5678; no push.' } },
      { type: 'turn.completed', usage: {} }, '2026-12-05T15:48:16Z ERROR rmcp::transport::worker: worker quit with fatal'] },
  { label: 'a Codex turn failure', exit: 1, error: true, status: 'failed', has: 'stream disconnected', lacks: 'thread',
    output: [{ type: 'thread.started', thread_id: 't1' }, { type: 'turn.failed', error: { message: 'stream disconnected before completion' } }] },
  { label: 'Pi progress text before a tool call', exit: 0, error: false, status: 'failed', has: "I'll run the tests now", lacks: '',
    output: [piTurn({ content: [{ type: 'text', text: "I'll run the tests now" }], stopReason: 'toolUse' })] },
  { label: 'a Claude error result that only lists errors', exit: 0, error: true, status: 'failed', has: 'provider unavailable', lacks: 'Running checks',
    output: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Running checks' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['provider unavailable'] }] },
  { label: 'Claude progress with no result', exit: 0, error: false, status: 'failed', has: 'Running checks', lacks: '',
    output: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Running checks' }] } }] },
  { label: 'a Codex message whose turn never completed', exit: 0, error: false, status: 'failed', has: 'Running the tests next.', lacks: '',
    output: [{ type: 'thread.started', thread_id: 't1' }, { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Running the tests next.' } }] },
  { label: 'plain text', exit: 0, error: false, status: 'failed', has: '- **Done** — Committed 9abcdef; no push.', lacks: '',
    output: ['Working on S1', '- **Done** — Committed 9abcdef; no push.'] },
  { label: 'a plain-text provider refusal', exit: 0, error: false, status: 'failed', has: 'Codex error: This content was flagged', lacks: '',
    output: ['Codex error: This content was flagged for possible cybersecurity risk.'] },
  { label: 'a non-zero exit', exit: 3, error: false, status: 'failed', has: 'exited with code 3', lacks: '', output: ['boom: tests failed'] },
  { label: 'a Codex reply from an earlier turn', exit: 0, error: false, status: 'failed', has: 'Last output: Earlier reply.', lacks: '',
    output: [{ type: 'thread.started', thread_id: 't1' }, { type: 'turn.started' }, { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Earlier reply.' } },
      { type: 'turn.completed', usage: {} }, { type: 'turn.started' }, { type: 'turn.completed', usage: {} }] },
  { label: 'a Pi reply before a textless truncated turn', exit: 0, error: false, status: 'failed', has: 'Last output: Earlier reply.', lacks: '',
    output: [piText('Earlier reply.'), piTurn({ content: [], stopReason: 'length' })] },
  { label: 'a diagnostic between JSON bookkeeping events', exit: 1, error: false, status: 'failed', has: 'Last output: provider unavailable', lacks: '',
    output: [{ type: 'thread.started', thread_id: 't1' }, 'provider unavailable', { type: 'turn.completed', usage: {} }] },
  { label: 'no output', exit: 0, error: false, status: 'failed', has: 'without writing a final status or a final message', lacks: '', output: [] }
])('settles a builder that exits without a final status from its exit code and $label', async ({ exit, error, status, has, lacks, output }) => {
  const lines = output.map((line) => typeof line === 'string' ? line : JSON.stringify(line));
  start('dead', `for (const line of ${JSON.stringify(lines)}) console.log(line); process.exitCode = ${exit};`);
  await expect.poll(() => cli('status'), { timeout: 8000 }).toMatch(/dead\s+(unreported|failed)/);
  const record = read('dead');
  expect(record).toMatchObject({ status, endedAt: expect.any(String),
    exit: { code: exit, signal: null, at: expect.any(String), error, final: status === 'unreported' || error } });
  // The facts are copied into the record; the supervisor's own file stays until prune.
  expect(record.exit).not.toHaveProperty('harness');
  expect(existsSync(exitFile('dead'))).toBe(true);
  expect(record.summary).toMatch(exit === 0 ? /^Builder exited 0 (without writing a final status|after finishing its last turn but wrote no final status)/ :
    new RegExp(`^Builder exited with code ${exit} without writing a final status`));
  expect(record.summary).toContain(has);
  if (lacks) expect(record.summary).not.toContain(lacks);
  expect(record.summary).not.toMatch(/\n/);
}, 12_000);

it('keeps a final status the builder wrote itself and records no exit over it', async () => {
  start('done', `const fs = require('node:fs'); const file = process.env.VOCS_BUILDER_STATUS;
    fs.writeFileSync(file + '.tmp', JSON.stringify({...JSON.parse(fs.readFileSync(file)), status: 'failed', summary: 'BLOCKED: missing fixture'}));
    fs.renameSync(file + '.tmp', file); console.log('Committed abc1234'); process.exitCode = 0;`);
  await expect.poll(() => cli('status'), { timeout: 8000 }).toMatch(/done\s+failed/);
  // Let the supervisor finish its exit handler before checking it left the record alone.
  const { pid } = read('done');
  await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 4000 }).toBe(false);
  expect(read('done')).toMatchObject({ status: 'failed', summary: 'BLOCKED: missing fixture' });
  expect(read('done')).not.toHaveProperty('exit');
  expect(existsSync(exitFile('done'))).toBe(false);
}, 12_000);

it('never reads a final message out of the middle of a JSON line longer than the log tail it reads', async () => {
  start('dead', `console.log(JSON.stringify({ type: 'item.completed',
    item: { type: 'command_execution', aggregated_output: 'x'.repeat(9 * 1024 * 1024) } }));`);
  await expect.poll(() => cli('status'), { timeout: 10_000 }).toMatch(/dead\s+(unreported|failed)/);
  expect(read('dead')).toMatchObject({ status: 'failed', exit: { code: 0, message: '', final: false } });
  expect(read('dead').summary).toContain('without writing a final status or a final message');
}, 20_000);

it('keeps a whole final line that starts exactly where the 8 MiB log tail begins', async () => {
  // prefix line, then the final event and stderr padding filling exactly the last 8 MiB.
  start('dead', `const final = ${JSON.stringify(JSON.stringify(piText('Committed abc1234.')))};
    let pad = 8 * 1024 * 1024 - Buffer.byteLength(final) - 1;
    const parts = ['prefix line\\n', final, '\\n'];
    while (pad >= 1024) { parts.push('p'.repeat(1023) + '\\n'); pad -= 1024; }
    if (pad > 0) parts.push('p'.repeat(pad - 1) + '\\n');
    process.stdout.write(parts.join(''));`);
  await expect.poll(() => cli('status'), { timeout: 10_000 }).toMatch(/dead\s+(unreported|failed)/);
  expect(statSync(path.join(state, 'logs', 'dead.log')).size).toBe(12 + 8 * 1024 * 1024);
  expect(read('dead')).toMatchObject({ status: 'unreported', exit: { code: 0, message: 'Committed abc1234.', final: true } });
}, 20_000);

it('settles a stalled builder from its exit once it finishes', async () => {
  const trigger = path.join(root, 'finish');
  start('hang', `const fs = require('node:fs'); const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return;
    clearInterval(wait); console.log(${JSON.stringify(JSON.stringify(piText('Committed abc1234.')))}); }, 20);`);
  expect(cli('status')).toMatch(/hang\s+running/);
  amend('hang', { logGrewAt: new Date(Date.now() - 16 * 60_000).toISOString() });
  expect(cli('status')).toMatch(/hang\s+stalled/);
  writeFileSync(trigger, '');
  await expect.poll(() => cli('status'), { timeout: 8000 }).toMatch(/hang\s+unreported/);
  expect(read('hang')).toMatchObject({ status: 'unreported', exit: { code: 0, final: true } });
}, 20_000);

it('keeps exit facts that a status write racing the exit would have overwritten in the record', async () => {
  const trigger = path.join(root, 'finish');
  start('hang', `const fs = require('node:fs'); const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return;
    clearInterval(wait); console.log(${JSON.stringify(JSON.stringify(piText('Committed abc1234.')))}); }, 20);`);
  const stale = readFileSync(file('hang'), 'utf8');
  writeFileSync(trigger, '');
  const { pid } = read('hang');
  await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8000 }).toBe(false);
  // A lead write prepared from a copy read before the exit lands after it (the race in review).
  writeFileSync(file('hang'), JSON.stringify({ ...JSON.parse(stale), status: 'stalled', summary: 'Ran for more than twice its estimate' }));
  expect(cli('status')).toMatch(/hang\s+unreported/);
  expect(read('hang')).toMatchObject({ status: 'unreported', exit: { code: 0, final: true, message: 'Committed abc1234.' } });
  // The same stale write landing after settlement reverts the record; the kept exit file settles it again.
  writeFileSync(file('hang'), JSON.stringify({ ...JSON.parse(stale), status: 'stalled', summary: 'Ran for more than twice its estimate' }));
  expect(cli('status')).toMatch(/hang\s+unreported/);
  expect(read('hang')).toMatchObject({ status: 'unreported', exit: { code: 0, final: true, message: 'Committed abc1234.' } });
}, 20_000);

// Windows keeps the exited harness's PID as the orphan's parent; POSIX reparents it, which no
// record can follow (a builder's own done status never checked descendants either).
it.runIf(process.platform === 'win32').each(['status', 'stop'])('finds an orphan the harness left behind when no poll saw it (%s first)', async (first) => {
  const pidFile = path.join(root, 'orphan.pid');
  start('dead', `const { spawn } = require('node:child_process'); const fs = require('node:fs');
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true });
    orphan.unref(); fs.writeFileSync(${JSON.stringify(pidFile)}, String(orphan.pid));
    setTimeout(() => console.log(${JSON.stringify(JSON.stringify(piText('Committed abc1234.')))}), 2500);`);
  let orphan = 0;
  try {
    await expect.poll(() => existsSync(pidFile), { timeout: 4000 }).toBe(true);
    orphan = Number(readFileSync(pidFile, 'utf8'));
    const { pid } = read('dead');
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8000 }).toBe(false);
    if (first === 'status') {
      expect(cli('status')).toMatch(/dead\s+failed/);
      expect(read('dead').summary).toMatch(/Last message: Committed abc1234\.; 1 descendant process\(es\) still running/);
    }
    expect(cli('stop', '--id', 'dead')).toContain('stopped');
    await expect.poll(() => { try { process.kill(orphan, 0); return true; } catch { return false; } }, { timeout: 4000 }).toBe(false);
  } finally {
    if (orphan > 1) {
      try { process.kill(orphan, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}, 25_000);

it('recovers when the supervisor cannot write the exit: the next status read still settles the record', async () => {
  // Fail only the supervisor's write of its exit file, as a full disk would.
  const preload = path.join(root, 'enospc-status.cjs');
  writeFileSync(preload, `
    if (process.argv.includes('_supervise')) {
      const fs = require('node:fs');
      const renameSync = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (String(to).endsWith('.exit')) {
          throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
        }
        return renameSync(from, to);
      };
      require('node:module').syncBuiltinESMExports();
    }
  `);
  vi.stubEnv('NODE_OPTIONS', `--require "${preload.replace(/\\/g, '/')}"`);
  const log = start('dead', `console.log(${JSON.stringify(JSON.stringify(piText('Committed abc1234.')))});`);
  const { pid } = read('dead');
  await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8000 }).toBe(false);
  expect(readFileSync(log, 'utf8')).toContain('Builder exit not recorded: ENOSPC');
  expect(existsSync(exitFile('dead'))).toBe(false);
  expect(read('dead')).not.toHaveProperty('exit');
  vi.unstubAllEnvs();
  expect(cli('status')).toMatch(/dead\s+failed/);
  expect(read('dead')).toMatchObject({ status: 'failed', summary: 'Process exited without a final status' });
  expect(cli('watch')).toBe('all settled');
}, 20_000);

// The start event each harness's JSON stream prints first, and its closing events (shapes from
// real runs).
const sessions = {
  pi: { line: { type: 'session', version: 3, id: '01a246ef-27e8-725d-91da-49bca7c9bdb1', timestamp: '2026-12-05T16:00:08.168Z', cwd: '/w' },
    id: '01a246ef-27e8-725d-91da-49bca7c9bdb1', final: [piText('Committed abc1234; checks passed.')] },
  claude: { line: { type: 'system', subtype: 'init', cwd: '/w', session_id: 'cd82fddc-4722-44bb-abd8-1cdd49ccdaad', tools: ['Read'] },
    id: 'cd82fddc-4722-44bb-abd8-1cdd49ccdaad',
    final: [{ type: 'result', subtype: 'success', is_error: false, result: 'Committed abc1234; checks passed.', session_id: 'cd82fddc-4722-44bb-abd8-1cdd49ccdaad' }] },
  codex: { line: { type: 'thread.started', thread_id: '01a246e4-45dd-76b0-9232-eb3908cf3563' }, id: '01a246e4-45dd-76b0-9232-eb3908cf3563',
    final: [{ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Committed abc1234; checks passed.' } },
      { type: 'turn.completed', usage: {} }] }
};

const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

it.each(Object.entries(sessions))('prints the first %s provider resume ID from the log of a builder that wrote its own status', async (_, { line, id, final }) => {
  // Codex prints stderr noise into the same log before its first event; a later event never wins.
  const other = '11111111-2222-4333-8444-555555555555';
  const later = { ...line, id: other, session_id: other, thread_id: other };
  const lines = ['2026-12-05T15:48:16Z WARN codex_core: starting', line, later, ...final]
    .map((event) => typeof event === 'string' ? event : JSON.stringify(event));
  start('done', `for (const line of ${JSON.stringify(lines)}) console.log(line);
    const fs = require('node:fs'); const file = process.env.VOCS_BUILDER_STATUS;
    fs.writeFileSync(file + '.tmp', JSON.stringify({...JSON.parse(fs.readFileSync(file)), status: 'done', summary: 'Committed abc1234'}));
    fs.renameSync(file + '.tmp', file);`);
  const { pid } = read('done');
  await expect.poll(() => gone(pid), { timeout: 8000 }).toBe(true);
  const before = readFileSync(file('done'), 'utf8');
  expect(cli('resume-id', '--id', 'done')).toBe(id);
  // Read-only: the record a builder owns while it runs is never rewritten for this.
  expect(readFileSync(file('done'), 'utf8')).toBe(before);
}, 12_000);

const reply = piText('Committed abc1234.');

it.each([
  { label: 'no start event', lines: ['Working on S1', reply] },
  { label: 'an id with shell syntax, even before a valid one', lines: [{ type: 'session', id: 'abc; rm -rf /' }, sessions.pi.line, reply] },
  { label: 'a first start event without an id', lines: [{ type: 'session' }, sessions.pi.line, reply] },
  { label: 'a flag-like id', lines: [{ type: 'thread.started', thread_id: '--last' }, reply] },
  { label: 'a session file path', lines: [{ type: 'session', id: 'fixture.jsonl' }, reply] },
  { label: 'a non-UUID name', lines: [{ type: 'system', subtype: 'init', session_id: 'a'.repeat(36) }, reply] },
  { label: 'a non-string id', lines: [{ type: 'session', id: 42 }, reply] },
  { label: 'a Pi conversation with nothing recorded', lines: [sessions.pi.line, { type: 'message_start', message: { role: 'assistant', content: [] } }] },
  { label: 'a Claude conversation with nothing recorded', lines: [sessions.claude.line, { type: 'user', message: { role: 'user', content: 'brief' } }] },
  { label: 'a Codex thread with nothing recorded', lines: [sessions.codex.line, { type: 'turn.started' }, { type: 'item.started', item: { id: 'item_0', type: 'command_execution' } }] }
])('prints no provider resume ID from $label', async ({ lines }) => {
  const output = lines.map((line) => typeof line === 'string' ? line : JSON.stringify(line));
  start('dead', `for (const line of ${JSON.stringify(output)}) console.log(line);`);
  const { pid } = read('dead');
  await expect.poll(() => gone(pid), { timeout: 8000 }).toBe(true);
  const result = invoke('resume-id', '--id', 'dead');
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('no provider resume ID');
}, 12_000);

// A builder stopped mid-turn is the main thing re-dispatch resumes: each harness has saved the
// conversation once it recorded part of it (an assistant message, a result, or a completed item or turn), finished turn or not.
it.each([
  { label: 'Pi', lines: [sessions.pi.line, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }], stopReason: 'toolUse' } }], id: sessions.pi.id },
  { label: 'Claude', lines: [sessions.claude.line, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Running checks' }] } }], id: sessions.claude.id },
  { label: 'Codex', lines: [sessions.codex.line, { type: 'turn.started' }, { type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'npm test' } }], id: sessions.codex.id }
])('prints the $label provider resume ID of an attempt stopped mid-turn', async ({ lines, id }) => {
  start('dead', `for (const line of ${JSON.stringify(lines.map((line) => JSON.stringify(line)))}) console.log(line);`);
  const { pid } = read('dead');
  await expect.poll(() => gone(pid), { timeout: 8000 }).toBe(true);
  expect(cli('resume-id', '--id', 'dead')).toBe(id);
}, 12_000);

it('accepts a reply event written with spaces around its type', async () => {
  const lines = [JSON.stringify(sessions.pi.line), '{"type": "message_end", "message": {"role": "assistant"}}'];
  start('dead', `for (const line of ${JSON.stringify(lines)}) console.log(line);`);
  const { pid } = read('dead');
  await expect.poll(() => gone(pid), { timeout: 8000 }).toBe(true);
  expect(cli('resume-id', '--id', 'dead')).toBe(sessions.pi.id);
}, 12_000);

it('finds an early reply even when a later log line is longer than any tail read', async () => {
  // Pi repeats the whole run, tool output included, in one agent_end line that can pass 8 MiB.
  const huge = `{"type":"agent_end","messages":[{"role":"toolResult","content":[{"type":"text","text":"\${'x'.repeat(9 * 1024 * 1024)}"}]}]}`;
  start('dead', `process.stdout.write(${JSON.stringify(JSON.stringify(sessions.pi.line))} + '\\n' + ${JSON.stringify(JSON.stringify(reply))} + '\\n');
    process.stdout.write(\`${huge}\` + '\\n');`);
  const { pid } = read('dead');
  await expect.poll(() => gone(pid), { timeout: 10_000 }).toBe(true);
  expect(statSync(path.join(state, 'logs', 'dead.log')).size).toBeGreaterThan(9 * 1024 * 1024);
  expect(cli('resume-id', '--id', 'dead')).toBe(sessions.pi.id);
}, 20_000);

it('never reads a provider resume ID from a line the 512 KiB head read stops inside', async () => {
  // The cut lands right after a valid-looking event whose full line ("...}x") is not JSON.
  const fake = JSON.stringify({ type: 'session', id: '22222222-3333-4444-8555-666666666666' });
  start('dead', `const pad = 'p'.repeat(512 * 1024 - ${fake.length} - 1) + '\\n';
    process.stdout.write(pad + ${JSON.stringify(fake)} + 'x\\n' + ${JSON.stringify(JSON.stringify(sessions.pi.line))} + '\\n' +
      ${JSON.stringify(JSON.stringify(reply))} + '\\n');`);
  const { pid } = read('dead');
  await expect.poll(() => gone(pid), { timeout: 8000 }).toBe(true);
  const result = invoke('resume-id', '--id', 'dead');
  expect(result.stdout).not.toContain('22222222-3333-4444-8555-666666666666');
  expect(result.status).toBe(1);
}, 12_000);

it('requires a builder id for resume-id', () => {
  const result = invoke('resume-id');
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Missing --id');
});

it('counts a new live descendant as activity for a silent log, but still stalls once processes stop changing', async () => {
  const trigger = path.join(root, 'spawn');
  const pidFile = path.join(root, 'worker.pid');
  const log = start('hang', `const { spawn } = require('node:child_process'); const fs = require('node:fs');
    const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return; clearInterval(wait);
      const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid)); setInterval(() => {}, 1000); }, 20);`, '60');
  // First poll records the harness itself; from here on the process tree is the baseline.
  expect(cli('status')).toMatch(/hang\s+running/);
  const quiet = new Date(Date.now() - 16 * 60_000);
  amend('hang', { logGrewAt: quiet.toISOString() });
  utimesSync(log, quiet, quiet);
  writeFileSync(trigger, '');
  await expect.poll(() => existsSync(pidFile), { timeout: 4000 }).toBe(true);
  expect(cli('status')).toMatch(/hang\s+running/);
  expect(readFileSync(log, 'utf8')).toBe('');
  expect(Date.parse(read('hang').logGrewAt)).toBeGreaterThan(quiet.getTime() + 15 * 60_000);
  expect(read('hang').children).toContainEqual({ pid: Number(readFileSync(pidFile, 'utf8')), startTime: expect.any(String) });

  amend('hang', { logGrewAt: quiet.toISOString() });
  expect(cli('status')).toMatch(/hang\s+stalled/);
  expect(read('hang').summary).toContain('15 minutes');
}, 15_000);

it.each(['quiet', 'estimate'])('stalls a live builder at the %s threshold', (reason) => {
  const log = start('hang', 'setInterval(() => {}, 1000)');
  // Record the harness process first, so the stall check sees no new descendants.
  expect(cli('status')).toMatch(/hang\s+running/);
  const old = new Date(Date.now() - (reason === 'quiet' ? 15 : 17) * 60_000 - 5000);
  amend('hang', { startedAt: old.toISOString(), ...(reason === 'quiet' ? { logGrewAt: old.toISOString(), estimateMinutes: 30 } : {}) });
  utimesSync(log, old, old);
  expect(cli('status')).toMatch(/hang\s+stalled/);
  expect(read('hang').summary).toContain(reason === 'quiet' ? '15 minutes' : 'twice its estimate');
  expect(read('hang').watchReportedStatus).toBe('stalled');
}, 10_000);

it('does not stop a reused PID and can still stop the original tree using a legacy record', () => {
  start('hang', 'setInterval(() => {}, 1000)');
  amend('hang', { leadSession: undefined, leadCwd: undefined, processStartedAt: undefined });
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
  // The supervisor may see its harness die first; the lead's stop still decides the outcome.
  expect(read('hang')).toMatchObject({ status: 'stopped', summary: 'Stopped by lead' });
  expect(cli('watch')).toBe('all settled');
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
      expect(read('next').children).toEqual(expect.arrayContaining([{ pid: expect.any(Number), startTime: expect.any(String) }]));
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
  // Record the harness process first, so the stall check sees no new descendants.
  expect(cli('status')).toMatch(/hang\s+running/);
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

it.each(['stop', 'cleanup'])('%s stops only recorded children with matching start times after the supervisor exits', async (action) => {
  const trigger = path.join(root, 'finish');
  const pidFile = path.join(root, 'children.json');
  start('dead', `const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const children = [0, 1].map(() => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
        {stdio:'ignore', detached:true, windowsHide:true});
      child.unref();
      return child.pid;
    });
    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify(children));
    const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(trigger)})) clearInterval(wait); }, 20);`);
  // No actual worktree to remove: this test exercises only the process records.
  if (action === 'cleanup') {
    const init = spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8', windowsHide: true });
    expect(init.status, init.stderr).toBe(0);
  }
  amend('dead', { worktree: path.join(root, 'no-worktree') });
  let children: number[] = [];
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
    await expect.poll(() => existsSync(pidFile), { timeout: 4000 }).toBe(true);
    children = JSON.parse(readFileSync(pidFile, 'utf8'));
    const [matching, reused] = children;
    expect(matching).toBeGreaterThan(1);
    expect(reused).toBeGreaterThan(1);
    expect(cli('status')).toMatch(/dead\s+running/);
    expect(read('dead').children).toEqual(expect.arrayContaining(children.map((pid) => ({ pid, startTime: expect.any(String) }))));
    writeFileSync(trigger, '');
    await expect.poll(() => cli('status'), { timeout: 8000 }).toMatch(/dead\s+failed/);
    // The dead supervisor left live descendants behind: the record says so rather than looking finished.
    expect(read('dead').summary).toMatch(/2 descendant process\(es\) still running/);
    amend('dead', { children: read('dead').children.map((child: { pid: number; startTime: string }) =>
      child.pid === reused ? { ...child, startTime: `${child.startTime}-old` } : child) });
    expect(alive(matching)).toBe(true);
    expect(alive(reused)).toBe(true);
    const result = action === 'stop' ? invoke(action, '--id', 'dead') : invoke(action);
    expect(result.status, result.error?.message ?? (result.stderr || result.stdout)).toBe(0);
    expect(result.stdout).toMatch(/Stopped dead|dead: stopped/);
    await expect.poll(() => alive(matching), { timeout: 3500 }).toBe(false);
    expect(alive(reused)).toBe(true);
  } finally {
    writeFileSync(trigger, '');
    for (const child of children) if (child > 1 && alive(child)) process.kill(child, 'SIGKILL');
  }
}, 30_000);

it('stop kills descendants spawned since the last poll, deepest first, so nothing in the tree survives', async () => {
  const trigger = path.join(root, 'spawn');
  const pidFile = path.join(root, 'tree.json');
  // Harness → child → grandchild; neither descendant exists at the last poll. Detached, so they
  // outlive their parents (Node otherwise ties non-detached Windows children to the parent's job).
  start('hang', `const { spawn } = require('node:child_process'); const fs = require('node:fs');
    const grandchild = "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore', detached:true, windowsHide:true}).pid";
    const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return; clearInterval(wait);
      const child = spawn(process.execPath, ['-e', 'console.log(' + grandchild + '); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true });
      child.stdout.once('data', (data) => fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([child.pid, Number(String(data).trim())])));
      setInterval(() => {}, 1000); }, 20);`, '60');
  const alive = (pid: number) => {
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
    if (process.platform === 'win32') return true;
    const stat = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
    return stat.status === 0 && !stat.stdout.trim().startsWith('Z');
  };
  let tree: number[] = [];
  try {
    expect(cli('status')).toMatch(/hang\s+running/);
    const recorded = read('hang').children.map((child: { pid: number }) => child.pid);
    writeFileSync(trigger, '');
    await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0, { timeout: 5000 }).toBe(true);
    tree = JSON.parse(readFileSync(pidFile, 'utf8'));
    expect(tree.every((pid) => pid > 1 && !recorded.includes(pid) && alive(pid))).toBe(true);
    const supervisor = read('hang').pid;
    expect(cli('stop', '--id', 'hang')).toContain('stopped');
    for (const pid of [supervisor, ...recorded, ...tree]) expect(alive(pid), `PID ${pid} survived`).toBe(false);
  } finally {
    for (const pid of tree) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
  }
}, 20_000);

it.each([['--help'], ['cleanup', '--help']])('prints usage without requiring state or run: %s', (...args) => {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });
  expect(result.stdout).toContain('Usage:');
  expect(result.stdout).toContain('sweep');
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});
