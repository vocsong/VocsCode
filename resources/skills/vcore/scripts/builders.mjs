#!/usr/bin/env node
/**
 * Builder lifecycle for the playbooks (Node 20+). Each record is
 * <state>/builders/<run>/<id>.json:
 * {"id":"b1","slice":"S1","harness":"pi","model":"model","thinking":"medium",
 *  "worktree":"/abs/tree","branch":"builder/s1","base":"origin/develop",
 *  "pid":123,"processStartTime":"opaque OS token","startedAt":"ISO timestamp",
 *  "estimateMinutes":8,"status":"running","log":"/abs/log","endedAt":null,"summary":"",
 *  "logBytes":0,"logGrewAt":"ISO timestamp"}
 * Status is running | done | failed | stalled | stopped. The command receives
 * VOCS_BUILDER_STATUS (absolute path). On completion, read the latest JSON and
 * atomically replace it, preserving other fields, setting status to done or failed,
 * endedAt to an ISO timestamp, and summary to a one-line string. Do this before exiting.
 * PID identifies the detached tree's supervisor, not the harness executable.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const minute = 60_000;
const script = fileURLToPath(import.meta.url);
const statuses = new Set(['running', 'done', 'failed', 'stalled', 'stopped']);
const iso = (time = Date.now()) => new Date(time).toISOString();
const idPattern = /^[a-z0-9][a-z0-9._-]*$/i;
const validId = (id) => typeof id === 'string' && idPattern.test(id) && !id.endsWith('.') &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id);

class UsageError extends Error {}
function parse([action, ...args]) {
  const options = {
    start: 'id slice worktree branch base harness model thinking estimate brief log',
    status: '', watch: 'interval-min', stop: 'id', cleanup: 'prune-days dry-run slice', sweep: 'prune-days dry-run',
  };
  if (!Object.hasOwn(options, action)) throw new UsageError('Expected start, status, watch, stop, cleanup or sweep.');
  const allowed = new Set(`state run ${options[action]}`.trim().split(' '));
  const input = { action };
  while (args.length && args[0] !== '--') {
    const flag = args.shift();
    const key = flag.slice(2);
    if (!flag.startsWith('--') || !allowed.has(key) || Object.hasOwn(input, key)) throw new UsageError(`Unexpected ${flag}`);
    input[key] = key === 'dry-run' ? true : args.shift();
    if (!input[key] || String(input[key]).startsWith('--')) throw new UsageError(`Missing value for ${flag}`);
  }
  const required = ['state', 'run', ...(action === 'start' ? options.start.split(' ').filter((key) => key !== 'base') : action === 'stop' ? ['id'] : [])];
  for (const key of required) if (!input[key]) throw new UsageError(`Missing --${key}`);
  for (const key of ['run', 'id']) if (input[key] && !validId(input[key])) throw new UsageError(`Invalid --${key}`);
  if (action === 'start' ? args.length < 2 : args.length > 0) throw new UsageError('Only start takes a command after --, and it is required.');
  input.command = args.slice(1);
  for (const key of ['worktree', 'brief', 'log']) if (input[key] && !path.isAbsolute(input[key])) throw new UsageError(`--${key} must be absolute`);
  for (const key of ['estimate', 'prune-days', 'interval-min']) {
    if (!input[key] || (key === 'interval-min' && input[key] === 'auto')) continue;
    const value = Number(input[key]);
    if (!Number.isFinite(value) || value < 0 || (value === 0 && key !== 'prune-days') || value > 1e8) throw new UsageError(`Invalid --${key}`);
    input[key] = value;
  }
  input.state = path.resolve(input.state);
  input.runs = path.join(input.state, 'builders');
  input.dir = path.join(input.runs, input.run);
  return input;
}

function exec(command, args, cwd) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 8000,
    env: { ...process.env, LC_ALL: 'C', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' } });
}

function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('invalid PID');
  if (windows) {
    const result = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($p){$p.CreationDate.ToUniversalTime().Ticks}`]);
    if (result.status !== 0) throw new Error('Windows process query failed');
    const ticks = result.stdout.trim();
    return ticks ? `windows:${ticks}` : null;
  }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (['Z', 'X'].includes(fields[0])) return null;
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return `linux:${boot}:${fields[19]}`;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
  }
  const result = exec('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart=']);
  if (result.status === 1 && !result.stderr.trim()) return null;
  if (result.status !== 0) throw new Error('ps process query failed');
  const match = result.stdout.trim().match(/^(\S+)\s+(.+)$/);
  if (!match) throw new Error('invalid ps response');
  return match[1].startsWith('Z') ? null : `posix:${match[2]}`;
}

function atomicWrite(file, record) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readRecord(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error('not a regular status file');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.id !== path.basename(file, '.json') || !statuses.has(record.status) || !path.isAbsolute(record.worktree) ||
      !path.isAbsolute(record.log) || !Number.isFinite(Date.parse(record.startedAt)) ||
      !Number.isFinite(record.estimateMinutes) || record.estimateMinutes <= 0 || typeof record.processStartTime !== 'string') {
    throw new Error('invalid builder record');
  }
  return { ...record, file };
}

function currentDir(dir) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('not a real directory');
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function records(dir, onError = (message) => console.error(message)) {
  const result = [];
  for (const entry of currentDir(dir)) {
    if (!entry.name.endsWith('.json')) continue;
    const file = path.join(dir, entry.name);
    try { result.push(readRecord(file)); } catch (error) { onError(`${file}: ${error.message}`); }
  }
  return result;
}

function update(record, fields) {
  const { file } = record;
  const { file: _, ...latest } = readRecord(file);
  if (latest.status !== record.status || latest.pid !== record.pid || latest.processStartTime !== record.processStartTime) return { ...latest, file };
  const next = { ...latest, ...fields };
  atomicWrite(file, next);
  return { ...next, file };
}

const git = (cwd, ...args) => exec('git', args, cwd);
const gitText = (cwd, ...args) => {
  const result = git(cwd, ...args);
  return result.status === 0 ? result.stdout.trim() : '';
};

async function start(input) {
  const { id, slice, harness, model, thinking, worktree, branch, brief, log, estimate, command } = input;
  const main = path.resolve(input.state, '..', '..');
  const base = input.base ?? gitText(main, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  if (!base) throw new Error('Cannot infer base; pass --base <ref>.');
  if (path.relative(brief, log) === '') throw new Error('Brief and log must be different files.');
  fs.mkdirSync(input.dir, { recursive: true });
  currentDir(input.runs);
  currentDir(input.dir);
  const file = path.join(input.dir, `${id}.json`);
  // Fresh ids make follow-up attempts separately observable and prevent overlapping launches of one id.
  const reservation = fs.openSync(file, 'wx');
  fs.closeSync(reservation);
  let child;
  let stdin;
  let output;
  try {
    stdin = fs.openSync(brief, 'r');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    output = fs.openSync(log, 'a');
    const startedAt = iso();
    child = spawn(process.execPath, [script, '_supervise'], { cwd: worktree, detached: true, windowsHide: true,
      stdio: [stdin, output, output, 'ipc'], env: { ...process.env, VOCS_BUILDER_STATUS: file } });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const processStartTime = processIdentity(child.pid);
    if (!processStartTime) throw new Error('Builder supervisor exited before launch.');
    atomicWrite(file, { id, slice, harness, model, thinking, worktree, branch, base, pid: child.pid,
      processStartTime, startedAt, estimateMinutes: estimate, status: 'running', log, endedAt: null,
      summary: '', logBytes: fs.fstatSync(output).size, logGrewAt: startedAt });
    await new Promise((resolve, reject) => child.send(command, (error) => error ? reject(error) : resolve()));
    child.disconnect();
    child.unref();
    console.log(file);
  } catch (error) {
    if (child?.connected) child.disconnect();
    child?.unref();
    fs.rmSync(file, { force: true });
    throw error;
  } finally {
    if (stdin !== undefined) fs.closeSync(stdin);
    if (output !== undefined) fs.closeSync(output);
  }
}

function supervise() {
  // No shell interpolation: on Windows use an executable or node + a CLI's JS entry, not a .cmd shim.
  process.once('message', ([command, ...args]) => {
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: true });
    child.once('error', (error) => { console.error(`Builder launch failed: ${error.message}`); process.exitCode = 1; });
    child.once('exit', (code) => { process.exitCode = code ?? 1; });
  });
  process.once('disconnect', () => process.removeAllListeners('message'));
}

function settle(record, status, summary) {
  return update(record, { status, endedAt: iso(), summary });
}

function refresh(record) {
  if (!['running', 'stalled'].includes(record.status)) return record;
  if (processIdentity(record.pid) !== record.processStartTime) return settle(record, 'failed', 'Process exited without a final status');
  if (record.status === 'stalled') return readRecord(record.file);
  const now = Date.now();
  const started = Date.parse(record.startedAt);
  let lastGrowth = Date.parse(record.logGrewAt) || started;
  const log = fs.statSync(record.log, { throwIfNoEntry: false });
  const bytes = log?.size ?? 0;
  if (bytes > (record.logBytes ?? 0)) lastGrowth = Math.max(lastGrowth, Math.min(now, log.mtimeMs));
  if (now - started > 2 * record.estimateMinutes * minute) return settle(record, 'stalled', 'Ran for more than twice its estimate');
  if (now - lastGrowth >= 15 * minute) return settle(record, 'stalled', 'Log has not grown for 15 minutes');
  if (bytes !== record.logBytes) return update(record, { logBytes: bytes, logGrewAt: iso(lastGrowth) });
  return readRecord(record.file);
}

function refreshAll(items) {
  return items.map((record) => {
    try { return refresh(record); }
    catch (error) { console.error(`${record.id}: cannot refresh: ${error.message}`); return record; }
  });
}

function table(items) {
  console.log('ID\tSTATE\tELAPSED/ESTIMATE (min)\tBRANCH\tLOG');
  for (const record of items) {
    const end = Date.parse(record.endedAt) || Date.now();
    const elapsed = Math.max(0, end - Date.parse(record.startedAt)) / minute;
    console.log(`${record.id}\t${record.status}\t${elapsed.toFixed(1)}/${record.estimateMinutes}\t${record.branch}\t${record.log}`);
  }
}

async function watch(input) {
  let snapshot = records(input.dir);
  let pending = snapshot.filter((record) => record.status === 'running');
  if (!pending.length) return console.log('all settled');
  const deadline = Date.now() + 2 * Math.max(...pending.map((record) => record.estimateMinutes)) * minute;
  for (;;) {
    const runningBefore = new Map(pending.map((record) => [record.id, record]));
    snapshot = refreshAll(snapshot);
    const changed = snapshot.filter((record) => runningBefore.has(record.id) && record.status !== 'running');
    const removed = [...runningBefore.keys()].filter((id) => !snapshot.some((record) => record.id === id));
    if (removed.length) console.log(`Status removed: ${removed.join(', ')}`);
    if (changed.length) return table(changed);
    if (removed.length) return;
    pending = snapshot.filter((record) => record.status === 'running');
    const remaining = deadline - Date.now();
    if (remaining <= 0) return table(pending.map((record) => settle(record, 'stalled', 'Watch limit reached (twice the largest estimate)')));
    const interval = typeof input['interval-min'] === 'number' ? input['interval-min'] :
      Math.max(1, Math.min(5, Math.min(...pending.map((record) => record.estimateMinutes)) / 4));
    console.log(`Polling every ${interval} min`);
    await sleep(Math.min(remaining, interval * minute, 2 ** 31 - 1));
    snapshot = records(input.dir);
  }
}

function stopTree(record, dryRun) {
  const identity = processIdentity(record.pid);
  if (!identity) return false;
  if (identity !== record.processStartTime) throw new Error('PID start time differs; process was not stopped');
  if (dryRun) return true;
  if (windows) {
    const result = exec('taskkill.exe', ['/PID', String(record.pid), '/T', '/F']);
    if (result.status !== 0 && processIdentity(record.pid) === identity) throw new Error('taskkill failed');
  } else {
    try { process.kill(-record.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH' || processIdentity(record.pid) === identity) throw error; }
  }
  return true;
}

function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function samePath(a, b) {
  return path.relative(a, b) === '';
}

function inspectTree(root) {
  const links = [];
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop();
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if ((windows ? name.toLowerCase() : name) === '.git') {
        if (dir !== root) throw new Error(`contains nested .git at ${file}`);
        continue;
      }
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) links.push(file);
      else if (stat.isDirectory()) dirs.push(file);
    }
  }
  return links;
}

function gitChecked(cwd, ...args) {
  const result = git(cwd, ...args);
  if (result.status !== 0) throw new Error(result.stderr.trim() || result.error?.message || `git ${args[0]} failed`);
  return result.stdout.trim();
}

function commitAt(cwd, ref) {
  return gitText(cwd, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
}

function landed(main, record) {
  if (typeof record.branch !== 'string' || typeof record.base !== 'string' ||
      git(main, 'check-ref-format', `refs/heads/${record.branch}`).status !== 0) throw new Error('invalid branch or base');
  const ref = `refs/heads/${record.branch}`;
  const tip = commitAt(main, ref);
  const base = commitAt(main, record.base);
  if (!tip) throw new Error('local branch not found');
  if (base === tip || (base && git(main, 'merge-base', '--is-ancestor', tip, base).status === 0)) {
    if ([ref, record.branch].includes(record.base)) throw new Error('branch is the base');
    return { tip, merged: true, pushed: false };
  }
  const upstream = gitText(main, 'for-each-ref', '--format=%(upstream)', ref) || `refs/remotes/origin/${record.branch}`;
  const remote = upstream.startsWith('refs/remotes/') && commitAt(main, upstream);
  const pushed = remote && git(main, 'merge-base', '--is-ancestor', tip, remote).status === 0;
  return { tip, merged: false, pushed };
}

function removeTree(main, record, dryRun) {
  const { worktree, branch } = record;
  const stat = exists(worktree);
  if (!stat) return false;
  if (!stat.isDirectory() || !exists(path.join(worktree, '.git'))?.isFile()) throw new Error('not a linked Git worktree');
  const common = (cwd) => fs.realpathSync(gitChecked(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (!samePath(common(main), common(worktree)) || !samePath(fs.realpathSync(worktree), fs.realpathSync(gitChecked(worktree, 'rev-parse', '--show-toplevel')))) {
    throw new Error('not a worktree of this repository');
  }
  const registered = gitChecked(main, 'worktree', 'list', '--porcelain', '-z').split('\0')
    .some((field) => field.startsWith('worktree ') && samePath(field.slice(9), worktree));
  if (!registered) throw new Error('not a registered Git worktree');
  if (gitChecked(worktree, 'symbolic-ref', 'HEAD') !== `refs/heads/${branch}`) throw new Error('checked-out branch differs');
  if (gitChecked(worktree, 'status', '--porcelain', '--untracked-files=all')) throw new Error('dirty');
  const links = inspectTree(worktree);
  const { merged, pushed } = landed(main, record);
  if (!merged && !pushed) throw new Error('not merged and has unpushed commits or no remote-tracking ref');
  if (!dryRun) {
    // Unlink without traversal, including in ignored folders. Git sees the removal of any
    // tracked links as edits; only bypass Git's cleanliness guard for those exact deletions.
    const relative = links.map((link) => path.relative(worktree, link).split(path.sep).join('/'));
    const tracked = new Set(gitChecked(worktree, 'ls-files', '-z').split('\0'));
    const expected = new Set(relative.filter((link) => tracked.has(link)).map((link) => ` D ${link}`));
    for (const link of links) fs.unlinkSync(link);
    if (expected.size) {
      const status = git(worktree, 'status', '--porcelain', '-z', '--untracked-files=all');
      const entries = status.stdout.split('\0').filter(Boolean);
      if (status.status !== 0 || entries.length !== expected.size || entries.some((entry) => !expected.has(entry))) {
        throw new Error('worktree changed while unlinking');
      }
    }
    gitChecked(main, 'worktree', 'remove', ...(expected.size ? ['--force'] : []), '--', worktree);
  }
  return true;
}

function removeBranch(main, record, dryRun) {
  const { branch } = record;
  if (!commitAt(main, `refs/heads/${branch}`)) return false;
  const { merged, tip } = landed(main, record);
  if (!merged) throw new Error('not merged into base');
  // Only ask GitHub when there is a network remote. Never assume a failed query means no PRs.
  const remotes = gitChecked(main, 'remote', '-v');
  if (!remotes.split('\n').some((line) => /\s(?:https?:\/\/|ssh:\/\/|[^\s@]+@[^\s:]+:)/.test(line))) {
    throw new Error('no network remote for gh to verify open PRs');
  }
  const prs = exec('gh', ['pr', 'list', '--state', 'open', '--base', branch, '--limit', '1', '--json', 'number'], main);
  if (prs.error?.code === 'ENOENT') throw new Error('gh unavailable; cannot check open PRs');
  if (prs.status !== 0) throw new Error('gh could not check open PRs');
  const open = JSON.parse(prs.stdout);
  if (!Array.isArray(open) || open.length) throw new Error('open PR targets branch or gh returned an invalid response');
  if (!dryRun) {
    if (commitAt(main, `refs/heads/${branch}`) !== tip) throw new Error('branch moved during cleanup');
    // Git refuses even -D for a checked-out branch. Ancestry was checked against the base above,
    // not the branch's upstream (which is what git branch -d would use).
    gitChecked(main, 'branch', '-D', '--', branch);
  }
  return true;
}

function runStarts(state) {
  const starts = new Map();
  const file = path.join(state, 'runs.jsonl');
  if (exists(file)?.isFile()) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      try {
        const { run, outcome, ts } = JSON.parse(line);
        if (outcome === 'started' && Number.isFinite(Date.parse(ts))) starts.set(run, Date.parse(ts));
      } catch (error) {
        if (line.trim()) console.error(`Skipping invalid run record: ${error.name}`);
      }
    }
  }
  return starts;
}

async function cleanup(input) {
  const dry = input['dry-run'];
  const cutoff = Date.now() - (input['prune-days'] ?? 14) * 86_400_000;
  const keep = (kind, item, reason) => console.log(`Kept ${kind} ${item}: ${reason}`);
  const remove = (kind, item) => console.log(`${dry ? 'Would remove' : 'Removed'} ${kind} ${item}`);
  const main = path.resolve(input.state, '..', '..');
  const starts = runStarts(input.state);
  const runs = [];
  for (const entry of currentDir(input.runs)) {
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    const dir = path.join(input.runs, entry.name);
    try {
      let invalid = false;
      const items = records(dir, (message) => { invalid = true; keep('status', message, 'unreadable record'); });
      const { mtimeMs, birthtimeMs } = fs.statSync(dir);
      const times = items.map((item) => Date.parse(item.startedAt));
      runs.push({ id: entry.name, dir, items, invalid, start: starts.get(entry.name) ?? (times.length ? Math.min(...times) : birthtimeMs),
        age: Math.max(mtimeMs, ...times, ...items.map((item) => fs.statSync(item.file).mtimeMs)) });
    } catch (error) { keep('run', entry.name, error.message); }
  }
  const current = runs.find((run) => run.id === input.run);
  const selected = input.action === 'sweep' ? runs.filter((run) => run !== current && run.start < (current?.start ?? starts.get(input.run) ?? Date.now())) :
    current ? [current] : [];
  const items = selected.flatMap((run) => run.items).filter((record) => !input.slice || record.slice === input.slice);
  const others = runs.flatMap((run) => run.items).filter((record) => !items.includes(record));
  const blocked = [];
  for (const record of items) {
    try {
      const killed = stopTree(record, dry);
      if (killed && !dry && !windows) {
        for (let i = 0; i < 10 && processIdentity(record.pid) === record.processStartTime; i++) await sleep(20);
        if (processIdentity(record.pid) === record.processStartTime) throw new Error('process did not exit');
      }
      if (killed) console.log(`${dry ? 'Would stop' : 'Stopped'} ${record.id} (PID ${record.pid})`);
      if (!dry && ['running', 'stalled'].includes(record.status)) settle(record, 'stopped', 'Stopped by cleanup');
    } catch (error) { blocked.push(record); keep('process', record.id, error.message); }
  }
  const retained = [];
  for (const record of items.filter((item, index) => !items.slice(0, index).some((other) => samePath(item.worktree, other.worktree)))) {
    try {
      if ([...blocked, ...others].some((other) => samePath(record.worktree, other.worktree))) throw new Error('still referenced by another builder or process was not stopped');
      if (removeTree(main, record, dry)) remove('worktree', record.worktree);
    } catch (error) { retained.push(record); keep('worktree', record.worktree, error.message); }
  }
  for (const record of items.filter((item, index) => !items.slice(0, index).some((other) => item.branch === other.branch))) {
    try {
      if ([...retained, ...blocked, ...others].some((other) => record.branch === other.branch)) throw new Error('still referenced by a kept worktree or another builder');
      if (removeBranch(main, record, dry)) remove('branch', record.branch);
    } catch (error) { keep('branch', record.branch, error.message); }
  }
  for (const record of items) {
    try {
      const stat = exists(record.log);
      if (!stat) continue;
      if (!stat.isFile() || stat.mtimeMs >= cutoff || [...blocked, ...others].some((other) => samePath(other.log, record.log))) {
        keep('log', record.log, 'not expired, not a regular file, or still in use');
      } else {
        if (!dry) fs.unlinkSync(record.log);
        remove('log', record.log);
      }
    } catch (error) { keep('log', record.log, error.message); }
  }
  if (input.slice) return;
  for (const run of selected) {
    try {
      if (run.invalid || run.age >= cutoff || run.items.some((record) => blocked.includes(record))) throw new Error('not expired or contains unresolved process/status records');
      if (currentDir(run.dir).some((entry) => !run.items.some((record) => path.basename(record.file) === entry.name))) throw new Error('contains unrecognized files');
      if (!dry) {
        for (const record of run.items) fs.unlinkSync(record.file);
        fs.rmdirSync(run.dir);
      }
      remove('run', run.dir);
    } catch (error) { keep('run', run.dir, error.message); }
  }
  if (!selected.length) console.log('No builder runs to clean up');
}

async function main(input) {
  if (input.action === 'start') return start(input);
  currentDir(input.runs);
  if (input.action === 'watch') return watch(input);
  if (input.action === 'status') return table(refreshAll(records(input.dir)));
  if (input.action === 'stop') {
    currentDir(input.dir);
    const record = readRecord(path.join(input.dir, `${input.id}.json`));
    stopTree(record, false);
    if (!['done', 'failed', 'stopped'].includes(record.status)) settle(record, 'stopped', 'Stopped by lead');
    return console.log(`${record.id}: stopped (or already exited)`);
  }
  return cleanup(input);
}

if (process.argv[2] === '_supervise' && process.send) supervise();
else {
  let input;
  try { input = parse(process.argv.slice(2)); await main(input); }
  catch (error) {
    console.error(`builders: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : ['cleanup', 'sweep'].includes(input?.action) ? 0 : 1;
  }
}
