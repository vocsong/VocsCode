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
 * PID identifies the detached tree's supervisor (and POSIX process group), not the harness.
 * The watcher may add watchReportedStatus; preserve that field as well.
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
class Keep extends Error {}
const usage = `Usage: node builders.mjs <command> --state <state folder> --run <run id> [options]
  start --id <id> --slice <slice> --worktree <abs> --branch <branch> [--base <ref>]
        --harness <h> --model <m> --thinking <t> --estimate <minutes> --brief <abs> --log <abs> -- <command...>
  status
  watch [--interval-min auto|N]
  stop --id <id>
  cleanup [--slice <slice>] [--prune-days 14] [--dry-run]
  sweep [--prune-days 14] [--dry-run]`;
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
  return update(record, { status, endedAt: status === 'stalled' ? null : iso(), summary });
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
    const end = record.status === 'stalled' ? Date.now() : Date.parse(record.endedAt) || Date.now();
    const elapsed = Math.max(0, end - Date.parse(record.startedAt)) / minute;
    console.log(`${record.id}\t${record.status}\t${elapsed.toFixed(1)}/${record.estimateMinutes}\t${record.branch}\t${record.log}`);
  }
}

const pendingStatus = ({ status }) => status === 'running' || status === 'stalled';

function reportTransitions(snapshot) {
  const changed = snapshot.filter((record) => record.status !== 'running' && record.status !== record.watchReportedStatus);
  if (!changed.length) return false;
  for (const record of changed) update(record, { watchReportedStatus: record.status });
  table(changed);
  return true;
}

async function watch(input) {
  let snapshot = records(input.dir);
  let pending = snapshot.filter(pendingStatus);
  const deadline = Date.now() + 2 * Math.max(0, ...pending.map((record) => record.estimateMinutes)) * minute;
  for (;;) {
    snapshot = refreshAll(snapshot);
    const removed = pending.filter((record) => !snapshot.some((other) => other.id === record.id));
    if (removed.length) console.log(`Status removed: ${removed.map((record) => record.id).join(', ')}`);
    if (reportTransitions(snapshot) || removed.length) return;
    // refresh turns a stalled record with a dead supervisor into a terminal failure.
    pending = snapshot.filter(pendingStatus);
    if (!pending.length) return console.log('all settled');
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const limited = pending.map((record) => record.status === 'running' ?
        settle(record, 'stalled', 'Watch limit reached (twice the largest estimate)') : record);
      if (!reportTransitions(limited)) console.log('Watch limit reached; stalled builders still pending');
      return;
    }
    const interval = typeof input['interval-min'] === 'number' ? input['interval-min'] :
      Math.max(1, Math.min(5, Math.min(...pending.map((record) => record.estimateMinutes)) / 4));
    console.log(`Polling every ${interval} min`);
    await sleep(Math.min(remaining, interval * minute, 2 ** 31 - 1));
    snapshot = records(input.dir);
  }
}

function commandInTree(command, worktree) {
  const normalize = (value) => windows ? value.replaceAll('\\', '/').toLowerCase() : value;
  const needle = normalize(path.resolve(worktree));
  const text = normalize(command ?? '');
  if (needle === normalize(path.parse(worktree).root)) return false;
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + needle.length)) {
    const before = text[index - 1];
    const after = text[index + needle.length];
    if ((!before || /[\s"'=]/.test(before)) && (!after || /[\s"'/]/.test(after))) return true;
  }
  return false;
}

function cwdInTree(pid, worktree) {
  let cwd;
  if (process.platform === 'linux') {
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); }
    catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      return false;
    }
  } else {
    const result = exec('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
    cwd = result.status === 0 && result.stdout.split('\n').find((line) => line.startsWith('n'))?.slice(1);
  }
  if (!cwd || path.resolve(worktree) === path.parse(worktree).root) return false;
  const relative = path.relative(worktree, cwd);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function orphanCandidates(record) {
  if (windows) {
    const start = /^windows:(\d+)$/.exec(record.processStartTime);
    if (!start) return [];
    const result = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CreationDate } | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId; ticks=[string]$_.CreationDate.ToUniversalTime().Ticks; command=$_.CommandLine} | ConvertTo-Json -Compress }`]);
    if (result.status !== 0) throw new Error('Windows orphan process query failed');
    // WMI cannot read cwd. Once the parent chain is broken, require a worktree path in
    // the command line and a creation time later than the recorded supervisor.
    return result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
      .filter(({ pid, ticks, command }) => pid !== process.pid && BigInt(ticks) >= BigInt(start[1]) && commandInTree(command, record.worktree))
      .map(({ pid, ticks }) => ({ pid, identity: `windows:${ticks}` }));
  }
  if (process.platform === 'linux' && !record.processStartTime.startsWith(`linux:${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:`)) return [];
  if (process.platform !== 'linux' && !record.processStartTime.startsWith('posix:')) return [];
  try { process.kill(-record.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return []; throw error; }
  const result = exec('ps', ['-e', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=']);
  if (result.status !== 0) throw new Error('POSIX orphan process query failed');
  const candidates = [];
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match || Number(match[2]) !== record.pid || /^[ZX]/.test(match[3])) continue;
    const pid = Number(match[1]);
    const identity = processIdentity(pid);
    if (!identity) continue;
    const command = cwdInTree(pid, record.worktree) ? null : exec('ps', ['-ww', '-p', String(pid), '-o', 'args=']);
    if (!command || (command.status === 0 && commandInTree(command.stdout, record.worktree))) {
      candidates.push({ pid, identity });
    }
  }
  return candidates;
}

function stopOrphans(record, dryRun, sharedTree) {
  const candidates = orphanCandidates(record);
  if (candidates.length && windows && sharedTree) throw new Keep('worktree shared with another builder; cannot safely identify orphans');
  if (candidates.length && processIdentity(record.pid)) throw new Error('Supervisor PID was reused; orphans were not stopped');
  let stopped = false;
  for (const { pid, identity } of candidates) {
    if (processIdentity(pid) !== identity) continue;
    try { if (!dryRun) process.kill(pid, 'SIGKILL'); stopped = true; }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  return stopped;
}

function stopTree(record, dryRun, sharedTree = false) {
  const identity = processIdentity(record.pid);
  if (!identity) return stopOrphans(record, dryRun, sharedTree);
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
        if (dir !== root) throw new Keep(`contains nested .git at ${file}`);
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
  const result = git(cwd, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`);
  if (result.status === 1 && !result.stderr.trim()) return '';
  if (result.status !== 0) throw new Error(result.stderr?.trim() || result.error?.message || `cannot resolve ${ref}`);
  return result.stdout.trim();
}

function ancestor(main, tip, base) {
  const result = git(main, 'merge-base', '--is-ancestor', tip, base);
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error(result.stderr?.trim() || result.error?.message || 'git merge-base failed');
}

function ghList(main, args) {
  // A JS stand-in is executable through Node on Windows too (no shell or .cmd wrapper).
  const fake = process.env.VOCS_BUILDERS_GH_SCRIPT;
  if (fake && !exists(fake)) throw new Keep('gh unavailable');
  if (!fake && !gitChecked(main, 'remote', '-v').split('\n').some((line) => /\s(?:https?:\/\/|ssh:\/\/|[^\s@]+@[^\s:]+:)/.test(line))) {
    throw new Keep('no network remote for gh');
  }
  const result = fake ? exec(process.execPath, [path.resolve(fake), ...args], main) : exec('gh', args, main);
  if (result.error?.code === 'ENOENT') throw new Keep('gh unavailable');
  if (result.status !== 0) throw new Keep('gh query failed');
  let list;
  try { list = JSON.parse(result.stdout); }
  catch (error) { throw new Keep(`gh returned invalid JSON (${error.name})`); }
  if (!Array.isArray(list)) throw new Keep('gh returned an invalid PR list');
  return list;
}

function mergedHeads(main, branch, cache) {
  if (!cache.has(branch)) {
    try {
      const prs = ghList(main, ['pr', 'list', '--head', branch, '--state', 'merged', '--json', 'headRefOid,mergedAt']);
      if (prs.some((pr) => typeof pr?.headRefOid !== 'string')) {
        throw new Keep('gh returned invalid merged PR data');
      }
      cache.set(branch, new Set(prs.map((pr) => pr.headRefOid)));
    } catch (error) {
      if (!(error instanceof Keep)) throw error;
      console.log(`${branch}: ${error.message}; using ancestry only for merge detection`);
      cache.set(branch, new Set());
    }
  }
  return cache.get(branch);
}

function landed(main, record, cache) {
  if (typeof record.branch !== 'string' || typeof record.base !== 'string' ||
      git(main, 'check-ref-format', `refs/heads/${record.branch}`).status !== 0) throw new Error('invalid branch or base');
  const ref = `refs/heads/${record.branch}`;
  const tip = commitAt(main, ref);
  const base = commitAt(main, record.base);
  if (!tip) throw new Keep('local branch not found');
  if ([ref, record.branch].includes(record.base)) throw new Keep('branch is the base');
  if ((base && ancestor(main, tip, base)) || mergedHeads(main, record.branch, cache).has(tip)) {
    return { tip, merged: true, pushed: false };
  }
  const upstream = gitChecked(main, 'for-each-ref', '--format=%(upstream)', ref) || `refs/remotes/origin/${record.branch}`;
  const remote = upstream.startsWith('refs/remotes/') && commitAt(main, upstream);
  return { tip, merged: false, pushed: !!remote && ancestor(main, tip, remote) };
}

function removeTree(main, record, dryRun, cache) {
  const { worktree, branch } = record;
  const stat = exists(worktree);
  if (!stat) return false;
  if (!stat.isDirectory() || !exists(path.join(worktree, '.git'))?.isFile()) throw new Keep('not a linked Git worktree');
  const common = (cwd) => fs.realpathSync(gitChecked(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (!samePath(common(main), common(worktree)) || !samePath(fs.realpathSync(worktree), fs.realpathSync(gitChecked(worktree, 'rev-parse', '--show-toplevel')))) {
    throw new Keep('not a worktree of this repository');
  }
  const registered = gitChecked(main, 'worktree', 'list', '--porcelain', '-z').split('\0')
    .some((field) => field.startsWith('worktree ') && samePath(field.slice(9), worktree));
  if (!registered) throw new Keep('not a registered Git worktree');
  if (gitChecked(worktree, 'rev-parse', '--symbolic-full-name', 'HEAD') !== `refs/heads/${branch}`) throw new Keep('checked-out branch differs');
  if (gitChecked(worktree, 'status', '--porcelain', '--untracked-files=all')) throw new Keep('dirty');
  const links = inspectTree(worktree);
  const { merged, pushed, tip } = landed(main, record, cache);
  if (!merged && !pushed) throw new Keep('not merged and has unpushed commits or no remote-tracking ref');
  if (!dryRun) {
    if (commitAt(main, `refs/heads/${branch}`) !== tip) throw new Error('branch moved during cleanup');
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

function removeBranch(main, record, dryRun, cache, removedTrees) {
  const { branch } = record;
  const { merged, tip } = landed(main, record, cache);
  if (!merged) throw new Keep('not merged');
  // Never assume a failed query means no PRs.
  const open = ghList(main, ['pr', 'list', '--state', 'open', '--base', branch, '--limit', '1', '--json', 'number']);
  if (open.length) throw new Keep('open PR targets branch');
  const checkouts = gitChecked(main, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
  const checkedOut = checkouts.some((checkout) => {
    const [location, ...fields] = checkout.split('\0');
    return fields.includes(`branch refs/heads/${branch}`) &&
      !(dryRun && removedTrees.some((tree) => samePath(tree, location.slice('worktree '.length))));
  });
  if (checkedOut) throw new Keep('branch is still checked out');
  if (!dryRun) {
    if (commitAt(main, `refs/heads/${branch}`) !== tip) throw new Error('branch moved during cleanup');
    // Git refuses even -D for a checked-out branch. Ancestry was checked against the base above,
    // not the branch's upstream (which is what git branch -d would use).
    gitChecked(main, 'branch', '-D', '--', branch);
  }
  return true;
}

function runHistory(state) {
  const history = new Map();
  const file = path.join(state, 'runs.jsonl');
  const stat = exists(file);
  if (!stat) return history;
  if (!stat.isFile()) throw new Error('runs.jsonl is not a regular file');
  const endOutcomes = new Set(['merged', 'held', 'done', 'escalated', 'abandoned']);
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const { run, outcome, ts } = JSON.parse(line);
      if (!validId(run)) continue;
      if (outcome === 'started') history.set(run, { start: Date.parse(ts) || undefined, ended: false });
      else if (endOutcomes.has(outcome) && history.has(run)) history.get(run).ended = true;
    } catch (error) { console.error(`Skipping invalid run record: ${error.name}`); }
  }
  return history;
}

async function cleanup(input) {
  const dry = input['dry-run'];
  const cutoff = Date.now() - (input['prune-days'] ?? 14) * 86_400_000;
  const keep = (kind, item, reason) => console.log(`Kept ${kind} ${item}: ${reason}`);
  const remove = (kind, item) => console.log(`${dry ? 'Would remove' : 'Removed'} ${kind} ${item}`);
  let failed = false;
  const issue = (kind, item, error) => {
    if (!(error instanceof Keep)) failed = true;
    keep(kind, item, error.message);
  };
  const main = path.resolve(input.state, '..', '..');
  const sweep = input.action === 'sweep';
  const history = sweep ? runHistory(input.state) : new Map();
  const cache = new Map();
  const runs = [];
  for (const entry of currentDir(input.runs)) {
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    const dir = path.join(input.runs, entry.name);
    try {
      const errors = [];
      const items = records(dir, (message) => errors.push(message));
      const { mtimeMs, birthtimeMs } = fs.statSync(dir);
      const times = items.map((item) => Date.parse(item.startedAt));
      runs.push({ id: entry.name, dir, items, errors, start: history.get(entry.name)?.start ?? (times.length ? Math.min(...times) : birthtimeMs),
        age: Math.max(mtimeMs, ...times, ...items.map((item) => fs.statSync(item.file).mtimeMs)) });
    } catch (error) { issue('run', entry.name, error); }
  }
  const current = runs.find((run) => run.id === input.run);
  const selected = sweep ? runs.filter((run) => {
    if (run === current || run.start >= (current?.start ?? history.get(input.run)?.start ?? Date.now())) return false;
    const lifecycle = history.get(run.id);
    if (lifecycle?.ended) return true;
    try {
      if (lifecycle || run.items.some((record) => pendingStatus(record) && processIdentity(record.pid) === record.processStartTime)) {
        keep('run', run.id, 'run has no recorded end and is active or has a live builder');
        return false;
      }
      return true;
    } catch (error) { issue('run', run.id, error); return false; }
  }) : current ? [current] : [];
  for (const run of selected) {
    for (const message of run.errors) issue('status', message, new Error('unreadable record'));
  }
  const items = selected.flatMap((run) => run.items).filter((record) => !input.slice || record.slice === input.slice);
  const others = runs.flatMap((run) => run.items).filter((record) => !items.includes(record));
  const blocked = [];
  for (const record of items) {
    try {
      const killed = stopTree(record, dry, others.some((other) => samePath(record.worktree, other.worktree)));
      if (killed && !dry && !windows) {
        for (let i = 0; i < 10 && processIdentity(record.pid) === record.processStartTime; i++) await sleep(20);
        if (processIdentity(record.pid) === record.processStartTime) throw new Error('process did not exit');
      }
      if (killed) console.log(`${dry ? 'Would stop' : 'Stopped'} ${record.id} (PID ${record.pid})`);
      if (!dry && ['running', 'stalled'].includes(record.status)) settle(record, 'stopped', 'Stopped by cleanup');
    } catch (error) { blocked.push(record); issue('process', record.id, error); }
  }
  const retained = [];
  const removedTrees = [];
  for (const record of items.filter((item, index) => !items.slice(0, index).some((other) => samePath(item.worktree, other.worktree)))) {
    try {
      if (!exists(record.worktree)) continue;
      if ([...blocked, ...others].some((other) => samePath(record.worktree, other.worktree))) throw new Keep('still referenced by another builder or process was not stopped');
      if (removeTree(main, record, dry, cache)) {
        removedTrees.push(record.worktree);
        remove('worktree', record.worktree);
      }
    } catch (error) { retained.push(record); issue('worktree', record.worktree, error); }
  }
  const keptBranches = new Set();
  for (const record of items.filter((item, index) => !items.slice(0, index).some((other) => item.branch === other.branch))) {
    try {
      if (typeof record.branch !== 'string') throw new Error('invalid branch');
      if (!commitAt(main, `refs/heads/${record.branch}`)) continue;
      if ([...retained, ...blocked, ...others].some((other) => record.branch === other.branch)) throw new Keep('still referenced by a kept worktree or another builder');
      if (removeBranch(main, record, dry, cache, removedTrees)) remove('branch', record.branch);
    } catch (error) { keptBranches.add(record.branch); issue('branch', record.branch, error); }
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
    } catch (error) { issue('log', record.log, error); }
  }
  if (!input.slice) for (const run of selected) {
    try {
      if (run.errors.length || run.age >= cutoff || run.items.some((record) => blocked.includes(record))) throw new Keep('not expired or contains unresolved process/status records');
      if (run.items.some((record) => keptBranches.has(record.branch) || retained.some((other) => samePath(record.worktree, other.worktree)))) {
        throw new Keep('still has a kept worktree or branch');
      }
      if (currentDir(run.dir).some((entry) => !run.items.some((record) => path.basename(record.file) === entry.name))) throw new Keep('contains unrecognized files');
      if (!dry) {
        for (const record of run.items) fs.unlinkSync(record.file);
        fs.rmdirSync(run.dir);
      }
      remove('run', run.dir);
    } catch (error) { issue('run', run.dir, error); }
  }
  if (!selected.length) console.log('No builder runs to clean up');
  if (failed) process.exitCode = 1;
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
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--help' || (args[1] === '--help' && args.length === 2)) console.log(usage);
    else await main(parse(args));
  } catch (error) {
    console.error(`builders: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
