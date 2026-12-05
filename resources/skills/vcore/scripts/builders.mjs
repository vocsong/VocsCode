#!/usr/bin/env node
/**
 * Builder lifecycle for the playbooks (Node 20+). Each record is
 * <state>/builders/<run>/<id>.json:
 * {"id":"b1","slice":"S1","harness":"pi","model":"model","thinking":"medium",
 *  "worktree":"/abs/tree","branch":"builder/s1","base":"origin/develop",
 *  "leadSession":"s_lead","leadCwd":"/abs/lead",
 *  "pid":123,"processStartTime":"opaque OS token","processStartedAt":1796146496000,"startedAt":"ISO timestamp",
 *  "estimateMinutes":8,"status":"running","log":"/abs/log","endedAt":null,"summary":"",
 *  "logBytes":0,"logGrewAt":"ISO timestamp","children":[{"pid":456,"startTime":"opaque OS token"}]}
 * logGrewAt is the last observed activity: log growth or a new descendant process.
 * Status is running | done | failed | stalled | stopped | unreported. The command receives
 * VOCS_BUILDER_STATUS (absolute path). On completion, read the latest JSON and
 * atomically replace it, preserving other fields, setting status to done or failed,
 * endedAt to an ISO timestamp, and summary to a one-line string. Do this before exiting.
 * PID identifies the detached tree's supervisor, not the harness. Polling saves
 * descendant identities in children; preserve them, watchReportedStatus, and the
 * optional leadSession, leadCwd and processStartedAt fields when present.
 * Cleanup may record leftover (the worktree path) when Git unregisters a
 * worktree but leaves files behind. This field is for reporting only.
 * When the harness exits while the record is still running or stalled, the supervisor writes
 * <id>.exit (it alone writes that file): {code, signal, at, message, error, final, harness} with the
 * harness's last message (one line), whether it was a provider or turn error, whether it closed a
 * finished turn of a JSON event stream, and the harness identity (so orphans it left on Windows,
 * which keep its PID as parent, are still found by status, stop and cleanup). The next status read
 * settles the record from it and copies the facts into exit: unreported for exit 0 after a
 * finished final turn with no live descendants (only the builder can say done), otherwise failed.
 * The file stays until prune removes it with its record.
 * resume-id --id <id> prints that attempt's provider resume ID from its JSON log (Pi session, Claude
 * system init, Codex thread.started) so the lead can resume it; it reads the log and writes nothing.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const minute = 60_000;
const script = fileURLToPath(import.meta.url);
const statuses = new Set(['running', 'done', 'failed', 'stalled', 'stopped', 'unreported']);
const iso = (time = Date.now()) => new Date(time).toISOString();
const idPattern = /^[a-z0-9][a-z0-9._-]*$/i;
const sessionIdEnv = 'VOCS_CODE_SESSION_ID';
const validLeadSession = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id);
const validId = (id) => typeof id === 'string' && idPattern.test(id) && !id.endsWith('.') &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id);

class UsageError extends Error {}
class Keep extends Error {}
class PartialRemoval extends Keep {
  constructor(worktree) {
    super(`partially removed (files in use): ${worktree} — delete the remaining files by hand`);
  }
}
const usage = `Usage: node builders.mjs <command> --state <state folder> --run <run id> [options]
  start --id <id> --slice <slice> --worktree <abs> --branch <branch> [--base <ref>]
        --harness <h> --model <m> --thinking <t> --estimate <minutes> --brief <abs> --log <abs> -- <command...>
  status
  watch [--interval-min auto|N]
  stop --id <id>
  resume-id --id <id>
  cleanup [--slice <slice>] [--prune-days 14] [--dry-run]
  sweep [--prune-days 14] [--dry-run]`;
function parse([action, ...args]) {
  const options = {
    start: 'id slice worktree branch base harness model thinking estimate brief log',
    status: '', watch: 'interval-min', stop: 'id', 'resume-id': 'id', cleanup: 'prune-days dry-run slice', sweep: 'prune-days dry-run',
  };
  if (!Object.hasOwn(options, action)) throw new UsageError('Expected start, status, watch, stop, resume-id, cleanup or sweep.');
  const allowed = new Set(`state run ${options[action]}`.trim().split(' '));
  const input = { action };
  while (args.length && args[0] !== '--') {
    const flag = args.shift();
    const key = flag.slice(2);
    if (!flag.startsWith('--') || !allowed.has(key) || Object.hasOwn(input, key)) throw new UsageError(`Unexpected ${flag}`);
    input[key] = key === 'dry-run' ? true : args.shift();
    if (!input[key] || String(input[key]).startsWith('--')) throw new UsageError(`Missing value for ${flag}`);
  }
  const required = ['state', 'run', ...(action === 'start' ? options.start.split(' ').filter((key) => key !== 'base') :
    ['stop', 'resume-id'].includes(action) ? ['id'] : [])];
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

function exec(command, args, cwd, timeout = 8000) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, timeout,
    env: { ...process.env, LC_ALL: 'C', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' } });
}

const validPid = (pid) => Number.isSafeInteger(pid) && pid > 1;
const bootId = () => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();

function linuxProcess(pid, boot) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!/^[ZX]/.test(fields[0])) return {
      pid, parent: Number(fields[1]), started: BigInt(fields[19]), startTime: `linux:${boot}:${fields[19]}`,
    };
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
  }
  return null;
}

function processSnapshot(pid, timeout) {
  if (windows) {
    const filter = pid === undefined ? '' : ` -Filter 'ProcessId=${pid}'`;
    const result = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process${filter} | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToUniversalTime().Ticks } }`], undefined, timeout);
    if (result.status !== 0) {
      const detail = result.error?.code ?? `exit ${result.status ?? result.signal ?? 'unknown'}`;
      const stderr = result.stderr?.trim().slice(0, 500);
      throw new Error(`Windows process query failed (${detail})${stderr ? `: ${stderr}` : ''}`);
    }
    return result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, parent, ticks] = line.trim().split(/\s+/);
      return { pid: Number(pid), parent: Number(parent), started: BigInt(ticks), startTime: `windows:${ticks}` };
    });
  }
  if (process.platform === 'linux') {
    const boot = bootId();
    const pids = pid === undefined ? fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number) : [pid];
    return pids.filter(validPid).map((id) => linuxProcess(id, boot)).filter(Boolean);
  }
  const result = exec('ps', [...(pid === undefined ? ['-e'] : ['-p', String(pid)]),
    '-o', 'pid=', '-o', 'ppid=', '-o', 'stat=', '-o', 'lstart='], undefined, timeout);
  if (pid !== undefined && result.status === 1 && !result.stderr.trim()) return [];
  if (result.status !== 0) throw new Error('ps process query failed');
  return result.stdout.split('\n').filter((line) => line.trim()).flatMap((line) => {
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line.trim());
    if (!match) throw new Error('invalid ps response');
    const [, pid, parent, stat, start] = match;
    return /^[ZX]/.test(stat) ? [] : [{ pid: Number(pid), parent: Number(parent), started: Date.parse(start), startTime: `posix:${start}` }];
  });
}

function snapshotProcess(pid) {
  if (!validPid(pid)) throw new Error('invalid PID');
  return processSnapshot(pid)[0];
}

// Keep the raw clock values for process identity and ordering, but publish epoch milliseconds.
function processEpochMs(process) {
  if (windows) return Number((process.started - 621355968000000000n) / 10_000n);
  if (typeof process.started === 'number') return process.started;
  try {
    const boot = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1];
    const clock = exec('getconf', ['CLK_TCK'], undefined, 1000);
    if (clock.status !== 0) return undefined;
    const ticksPerSecond = clock.stdout?.trim();
    if (boot && /^\d+$/.test(ticksPerSecond ?? '') && BigInt(ticksPerSecond) > 0n) {
      return Number(BigInt(boot) * 1000n + process.started * 1000n / BigInt(ticksPerSecond));
    }
  } catch {
    // The epoch is optional; the exact boot/tick token is still available.
  }
  return undefined;
}

function processIdentity(pid) {
  return snapshotProcess(pid)?.startTime ?? null;
}

function descendants(snapshot, supervisor, skip = new Set()) {
  const byParent = new Map();
  for (const child of snapshot) {
    if (!validPid(child.pid)) continue;
    if (!byParent.has(child.parent)) byParent.set(child.parent, []);
    byParent.get(child.parent).push(child);
  }
  const seen = new Set([supervisor.pid]);
  const pending = [supervisor];
  const children = [];
  while (pending.length) {
    const parent = pending.pop();
    for (const child of byParent.get(parent.pid) ?? []) {
      // Windows keeps the old parent PID even after it exits and the PID is reused.
      if (seen.has(child.pid) || skip.has(child.pid) || !(child.started >= parent.started)) continue;
      seen.add(child.pid);
      pending.push(child);
      children.push(child);
    }
  }
  return children;
}

// The comparable start value behind an identity token, or undefined if it can't be compared here.
function startedOf(token) {
  const ticks = /^windows:(\d+)$/.exec(token);
  if (ticks) return BigInt(ticks[1]);
  const linux = /^linux:([^:]+):(\d+)$/.exec(token);
  if (linux) {
    try { return linux[1] === bootId() ? BigInt(linux[2]) : undefined; } catch { return undefined; }
  }
  const posix = token.startsWith('posix:') ? Date.parse(token.slice(6)) : NaN;
  return Number.isFinite(posix) ? posix : undefined;
}

// Live processes in the trees under the given identities, deepest first. An identity whose PID now
// belongs to a different process is never stopped or walked through. One that has exited still
// anchors descendants Windows reports under its old PID (they started after it).
function liveTree(snapshot, roots) {
  const live = new Map(snapshot.map((entry) => [entry.pid, entry]));
  const reused = new Set(roots.filter(({ pid, startTime }) => live.has(pid) && live.get(pid).startTime !== startTime)
    .map(({ pid }) => pid));
  const found = new Map();
  for (const { pid, startTime } of roots) {
    if (reused.has(pid)) continue;
    const current = live.get(pid);
    if (current) found.set(pid, current);
    const anchor = current ?? { pid, started: startedOf(startTime) };
    if (anchor.started === undefined) continue;
    for (const child of descendants(snapshot, anchor, reused)) found.set(child.pid, child);
  }
  const depth = (entry) => {
    let level = 0;
    for (let parent = found.get(entry.parent); parent && level < found.size; parent = found.get(parent.parent)) level++;
    return level;
  };
  return [...found.values()].map((entry) => [depth(entry), entry]).sort(([a], [b]) => b - a)
    .map(([, { pid, startTime }]) => ({ pid, startTime }));
}

const recordedChildren = (record) => Array.isArray(record.children) ? record.children.filter((child) =>
  validPid(child?.pid) && typeof child.startTime === 'string' && child.startTime.length) : [];

function mergeChildren(record, observed) {
  const children = new Map(recordedChildren(record).map((child) => [child.pid, child]));
  for (const child of observed) children.set(child.pid, child);
  return [...children.values()];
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
      (record.leadSession !== undefined && !validLeadSession(record.leadSession)) ||
      (record.leadCwd !== undefined && (typeof record.leadCwd !== 'string' || !path.isAbsolute(record.leadCwd))) ||
      (record.processStartedAt !== undefined && !Number.isFinite(record.processStartedAt)) ||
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
  if (fields.children) next.children = mergeChildren(latest, fields.children);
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
  const leadCwd = process.cwd();
  const leadSession = process.env[sessionIdEnv];
  const main = path.resolve(input.state, '..', '..');
  const base = input.base ?? gitText(main, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  if (!base) throw new Error('Cannot infer base; pass --base <ref>.');
  if (samePath(brief, log)) throw new Error('Brief and log must be different files.');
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
    const env = { ...process.env, VOCS_BUILDER_STATUS: file };
    // The session id attributes the launch; neither the supervisor nor the Builder should act as the Lead.
    for (const key of Object.keys(env)) {
      if ((windows ? key.toUpperCase() : key) === sessionIdEnv) delete env[key];
    }
    child = spawn(process.execPath, [script, '_supervise'], { cwd: worktree, detached: true, windowsHide: true,
      stdio: [stdin, output, output, 'ipc'], env });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const supervisor = snapshotProcess(child.pid);
    if (!supervisor?.startTime) throw new Error('Builder supervisor exited before launch.');
    const processStartedAt = processEpochMs(supervisor);
    atomicWrite(file, { id, slice, harness, model, thinking, worktree, branch, base,
      ...(validLeadSession(leadSession) ? { leadSession } : {}), leadCwd, pid: child.pid,
      processStartTime: supervisor.startTime,
      ...(Number.isFinite(processStartedAt) ? { processStartedAt } : {}),
      startedAt, estimateMinutes: estimate, status: 'running', log, endedAt: null,
      summary: '', logBytes: fs.fstatSync(output).size, logGrewAt: startedAt, children: [] });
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
    const started = harnessStartBound();
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: true });
    let finished = false;
    let harness;
    const finish = (code, signal, launchError) => {
      if (finished) return;
      finished = true;
      process.exitCode = code ?? 1;
      recordExit(code, signal, launchError, harness);
    };
    // Identify the harness while it lives, but write it only with the exit: a live builder may be
    // rewriting its own status file.
    child.once('spawn', () => { if (started && validPid(child.pid)) harness = { pid: child.pid, startTime: started }; });
    child.once('error', (error) => {
      console.error(`Builder launch failed: ${error.message}`);
      finish(null, null, `Builder launch failed: ${error.message}`);
    });
    child.once('exit', (code, signal) => finish(code, signal));
  });
  process.once('disconnect', () => process.removeAllListeners('message'));
}

// Exit facts live in <id>.exit, which only the supervisor writes, so no status, stop or builder
// write can overwrite them. A status read copies them into the record when it settles.
const exitFile = (file) => file.replace(/\.json$/i, '.exit');

// Every identity a builder's process tree hangs from: the supervisor, recorded descendants and the
// harness from the exit file (Windows orphans keep its PID as their parent).
function processRoots(record, exit = readExit(record.file)) {
  const harness = exit?.harness;
  return [{ pid: record.pid, startTime: record.processStartTime }, ...recordedChildren(record),
    ...(validPid(harness?.pid) && typeof harness.startTime === 'string' ? [{ pid: harness.pid, startTime: harness.startTime }] : [])];
}

function readExit(file) {
  let exit;
  try {
    exit = JSON.parse(fs.readFileSync(exitFile(file), 'utf8'));
  } catch {
    return undefined; // No exit facts (or unreadable ones): settle as before, without them.
  }
  const valid = exit && typeof exit === 'object' && (exit.code === null || Number.isSafeInteger(exit.code)) &&
    (exit.signal === null || typeof exit.signal === 'string') && typeof exit.message === 'string';
  return valid ? exit : undefined;
}

// Windows keeps an exited harness's PID as its orphans' parent, so recording the harness lets a
// status read find processes it left behind even when no poll saw them (POSIX reparents them, so
// it records nothing there). The clock read just before spawn is at or before the real creation
// time, so everything the harness started still compares as later, and it needs no process query
// that would keep the supervisor alive in the worktree.
function harnessStartBound() {
  return windows ? `windows:${BigInt(Date.now()) * 10_000n + 621355968000000000n}` : undefined;
}

// Facts only: the record stays pending, so a concurrent stop or cleanup still decides the outcome.
function recordExit(code, signal, launchError, harness) {
  const file = process.env.VOCS_BUILDER_STATUS;
  if (!file) return;
  try {
    const record = readRecord(file);
    if (!pendingStatus(record)) return; // The builder wrote its own final status.
    const last = launchError ? { message: oneLine(launchError), error: true, final: true } : finalMessage(record.log);
    atomicWrite(exitFile(file), { code, signal, at: iso(), ...last, ...(harness ? { harness } : {}) });
  } catch (error) {
    console.error(`Builder exit not recorded: ${error.message}`);
  }
}

const messageLimit = 300;
const oneLine = (text) => {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > messageLimit ? `${flat.slice(0, messageLimit - 1)}…` : flat;
};
const tailLine = (text) => {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > messageLimit ? `…${flat.slice(1 - messageLimit)}` : flat;
};

// What a harness said last, from one event of its JSON stream (Pi, Claude or Codex), or null.
// final: the event closes a finished turn — Pi stopReason stop, a Claude result, or a Codex agent
// message whose turn completed. Errors are final too. { marker: true } is newer assistant activity
// without text (tool calls, a new or truncated turn): any earlier text is not the last word.
function eventMessage(event, turnCompleted) {
  const text = (content) => Array.isArray(content) ? content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim() : '';
  const assistant = (message) => {
    if (message?.role !== 'assistant') return null;
    if (['error', 'aborted'].includes(message.stopReason) || (typeof message.errorMessage === 'string' && message.errorMessage)) {
      return { text: message.errorMessage || `Turn ${message.stopReason}`, error: true, final: true };
    }
    const body = text(message.content);
    // Claude assistant messages carry no stopReason: they are progress, and the result event decides.
    return body ? { text: body, error: false, final: message.stopReason === 'stop' } : { marker: true };
  };
  switch (event?.type) {
    case 'result': { // Claude stream-json; subtype can say success while is_error is true.
      const error = event.is_error === true || /^error/.test(event.subtype ?? '');
      const errors = Array.isArray(event.errors) ? event.errors.filter((item) => typeof item === 'string' && item).join('; ') : '';
      const body = typeof event.result === 'string' && event.result.trim() ? event.result : errors || (error ? `Claude ${event.subtype ?? 'error'}` : '');
      return body ? { text: body, error, final: true } : null;
    }
    case 'item.completed': // Codex exec --json
      return event.item?.type === 'agent_message' && typeof event.item.text === 'string' && event.item.text.trim() ?
        { text: event.item.text, error: false, final: turnCompleted } : null;
    case 'turn.failed':
      return { text: event.error?.message || 'Turn failed', error: true, final: true };
    case 'error':
      return typeof event.message === 'string' && event.message ? { text: event.message, error: true, final: true } : null;
    case 'agent_end': { // Pi repeats the whole run here; only its last assistant message counts.
      const last = Array.isArray(event.messages) ? [...event.messages].reverse().find((message) => message?.role === 'assistant') : undefined;
      return last ? assistant(last) : null;
    }
    default: // Pi message_end and turn_end, Claude assistant messages
      return assistant(event?.message);
  }
}

const finalTailBytes = 8 * 1024 * 1024;

// A log's last 8 MiB as whole lines, or undefined when it can't be read. One byte before the tail
// shows whether its first line is whole; a line the read began inside is never returned.
function logTail(log) {
  try {
    const fd = fs.openSync(log, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - finalTailBytes - 1);
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString('utf8');
      if (start === 0) return text;
      const cut = text.indexOf('\n');
      return cut < 0 ? '' : text.slice(cut + 1);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined; // No log to read: callers report it as having no output.
  }
}

// The latest JSON message decides, over stderr noise after it. Only the latest turn counts: a
// message from before a newer turn started, or before newer textless activity, is not final.
// Output with no message event (plain text included) can't show a clean finish; its most recent
// plain lines are reported as not final.
function finalMessage(log) {
  const text = logTail(log);
  if (text === undefined) return { message: '', error: false, final: false };
  const lines = text.split(/\r?\n/);
  const plain = [];
  let turn; // Codex: whether the latest turn completed.
  let older = false; // Past the start of the latest turn or newer textless activity.
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line) continue;
    if (!line.startsWith('{')) {
      if (plain.join(' ').length < messageLimit) plain.unshift(line);
      continue;
    }
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'turn.completed') { turn ??= 'completed'; continue; }
    if (event?.type === 'turn.started') { turn ??= 'open'; older = true; continue; }
    const found = eventMessage(event, turn === 'completed');
    if (!found) continue;
    if (found.marker) { older = true; continue; }
    return { message: oneLine(found.text), error: found.error, final: found.final && !older };
  }
  return { message: tailLine(plain.join('\n')), error: false, final: false };
}

function exitOutcome(exit) {
  if (!exit) return { status: 'failed', summary: 'Process exited without a final status' };
  const { message } = exit;
  if (exit.code === null && !exit.signal) return { status: 'failed', summary: `Builder could not start${message ? `: ${message}` : ''}` };
  const how = exit.signal ? `was stopped by ${exit.signal}` : exit.code === 0 ? 'exited 0' : `exited with code ${exit.code}`;
  if (!message) return { status: 'failed', summary: `Builder ${how} without writing a final status or a final message` };
  if (exit.error === true) return { status: 'failed', summary: `Builder ${how} without writing a final status. Error: ${message}` };
  const finished = exit.final === true;
  // Finished, but only the builder can say done: the lead reads the message and verifies.
  if (finished && exit.code === 0 && !exit.signal) {
    return { status: 'unreported', summary: `Builder exited 0 after finishing its last turn but wrote no final status. Last message: ${message}` };
  }
  return { status: 'failed', summary: finished ? `Builder ${how} without writing a final status. Last message: ${message}` :
    `Builder ${how} without writing a final status or finishing its last turn. Last output: ${message}` };
}

function settle(record, status, summary, reported = false, fields = {}) {
  return update(record, { ...fields, status, endedAt: status === 'stalled' ? null : iso(), summary,
    ...(reported ? { watchReportedStatus: status } : {}) });
}

function refresh(record, snapshot) {
  const supervisor = snapshot.find(({ pid }) => pid === record.pid);
  if (supervisor?.startTime !== record.processStartTime) {
    // The builder may have written its own status just before it ended, after this record was read.
    const latest = readRecord(record.file);
    if (latest.status !== record.status || latest.pid !== record.pid || latest.processStartTime !== record.processStartTime) return latest;
    record = latest;
    // The exit file stays until prune, so a stale write that later reverts the record to pending
    // is settled again from the same facts.
    const exit = readExit(record.file);
    const { harness: _, ...facts } = exit ?? {};
    // Flag survivors instead of killing them from a status read; stop and cleanup stop them.
    const left = liveTree(snapshot, processRoots(record, exit));
    const { status, summary } = exitOutcome(exit);
    return settle(record, left.length ? 'failed' : status, left.length ? `${summary}; ${left.length} descendant ` +
      'process(es) still running — stop or clean up this builder' : summary,
    false, { ...(exit ? { exit: facts } : {}), ...(left.length ? { children: left } : {}) });
  }
  const known = new Map(recordedChildren(record).map(({ pid, startTime }) => [pid, startTime]));
  const children = descendants(snapshot, supervisor).filter(({ pid, startTime }) => known.get(pid) !== startTime)
    .map(({ pid, startTime }) => ({ pid, startTime }));
  if (children.length) {
    const scanned = record;
    record = update(record, { children });
    if (record.status !== scanned.status || record.pid !== scanned.pid || record.processStartTime !== scanned.processStartTime) return record;
  }
  if (record.status === 'stalled') return readRecord(record.file);
  const now = Date.now();
  const started = Date.parse(record.startedAt);
  let lastGrowth = Date.parse(record.logGrewAt) || started;
  const log = fs.statSync(record.log, { throwIfNoEntry: false });
  const bytes = log?.size ?? 0;
  if (bytes > (record.logBytes ?? 0)) lastGrowth = Math.max(lastGrowth, Math.min(now, log.mtimeMs));
  // A harness that writes its log only at exit still starts tests and builds as it works.
  if (children.length) lastGrowth = now;
  if (now - started > 2 * record.estimateMinutes * minute) return settle(record, 'stalled', 'Ran for more than twice its estimate');
  if (now - lastGrowth >= 15 * minute) return settle(record, 'stalled', 'No log growth or new process for 15 minutes');
  if (bytes !== record.logBytes || children.length) return update(record, { logBytes: bytes, logGrewAt: iso(lastGrowth) });
  return readRecord(record.file);
}

function refreshAll(items) {
  let snapshot;
  return items.map((record) => {
    if (!pendingStatus(record)) return record;
    try { return refresh(record, snapshot ??= processSnapshot()); }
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

const stopTimeout = 30_000;

// Cleanup shares one recent snapshot across settled records; a running builder always gets a fresh one.
async function stopRecorded(record, dryRun, recent) {
  const timeout = stopTimeout;
  let snapshot = recent ?? processSnapshot(undefined, timeout);
  const supervisor = snapshot.find(({ pid }) => pid === record.pid);
  if (supervisor && supervisor.startTime !== record.processStartTime) throw new Error('PID start time differs; process was not stopped');
  const roots = processRoots(record);
  const stopped = new Map();
  // A fresh snapshot each pass also catches children a parent spawned while its tree was stopping.
  for (let pass = 0; pass < 3; pass++) {
    const targets = liveTree(snapshot, [...roots, ...stopped.values()])
      .filter(({ pid, startTime }) => stopped.get(pid)?.startTime !== startTime);
    if (!targets.length) break;
    if (dryRun) return true;
    for (const target of targets) {
      try {
        process.kill(target.pid, 'SIGKILL');
        stopped.set(target.pid, target);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    // A successful kill request does not guarantee handles have been released yet.
    const deadline = performance.now() + 10_000;
    for (;;) {
      snapshot = processSnapshot(undefined, timeout);
      const left = stillLive(snapshot, stopped);
      if (!left.length) break;
      if (performance.now() >= deadline) throw new Error(`PID(s) ${left.map(({ pid }) => pid).join(', ')} did not exit`);
      await sleep(100);
    }
  }
  return stopped.size > 0;
}

function stillLive(snapshot, stopped) {
  const live = new Map(snapshot.map(({ pid, startTime }) => [pid, startTime]));
  return [...stopped.values()].filter(({ pid, startTime }) => live.get(pid) === startTime);
}

function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function pathKey(file, resolveAliases = windows) {
  let absolute = path.resolve(file);
  if (resolveAliases) {
    try {
      // The JS realpath can preserve 8.3 names on Windows; Git reports the long spelling.
      absolute = path.resolve(fs.realpathSync.native(absolute));
    } catch (error) {
      // Some comparisons involve removed worktrees or logs not yet created.
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return windows ? absolute.toLowerCase() : absolute;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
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

function mergedHeads(main, { branch, base }, cache) {
  const key = JSON.stringify([branch, base]);
  if (!cache.has(key)) {
    try {
      const fullBase = gitText(main, 'rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', base);
      const baseName = (fullBase || base).replace(/^refs\/(?:heads\/|remotes\/[^/]+\/)/, '');
      // A commit base has no branch name: accept a PR into a branch that contains that commit.
      const baseCommit = fullBase ? '' : commitAt(main, base);
      const remotes = baseCommit ? gitChecked(main, 'remote').split(/\r?\n/).filter(Boolean) : [];
      const intoBase = (name) => {
        if (!baseCommit) return name === baseName;
        if (typeof name !== 'string' || !name || git(main, 'check-ref-format', `refs/heads/${name}`).status !== 0) return false;
        return [`refs/heads/${name}`, ...remotes.map((remote) => `refs/remotes/${remote}/${name}`)].some((ref) => {
          const tip = commitAt(main, ref);
          return !!tip && ancestor(main, baseCommit, tip);
        });
      };
      const prs = ghList(main, ['pr', 'list', '--head', branch, '--state', 'merged', '--json',
        'headRefOid,mergedAt,baseRefName,headRepositoryOwner,isCrossRepository']);
      if (prs.some((pr) => typeof pr?.headRefOid !== 'string')) {
        throw new Keep('gh returned invalid merged PR data');
      }
      cache.set(key, new Set(prs.filter((pr) => pr.isCrossRepository === false &&
        typeof pr.headRepositoryOwner?.login === 'string' && pr.headRepositoryOwner.login && intoBase(pr.baseRefName))
        .map((pr) => pr.headRefOid)));
    } catch (error) {
      if (!(error instanceof Keep)) throw error;
      console.log(`${branch}: ${error.message}; using ancestry only for merge detection`);
      cache.set(key, new Set());
    }
  }
  return cache.get(key);
}

function landed(main, record, cache) {
  if (typeof record.branch !== 'string' || typeof record.base !== 'string' ||
      git(main, 'check-ref-format', `refs/heads/${record.branch}`).status !== 0) throw new Error('invalid branch or base');
  const ref = `refs/heads/${record.branch}`;
  const tip = commitAt(main, ref);
  const base = commitAt(main, record.base);
  if (!tip) throw new Keep('local branch not found');
  if ([ref, record.branch].includes(record.base)) throw new Keep('branch is the base');
  if ((base && ancestor(main, tip, base)) || mergedHeads(main, record, cache).has(tip)) {
    return { tip, merged: true, pushed: false };
  }
  const upstream = gitChecked(main, 'for-each-ref', '--format=%(upstream)', ref) || `refs/remotes/origin/${record.branch}`;
  const remote = upstream.startsWith('refs/remotes/') && commitAt(main, upstream);
  return { tip, merged: false, pushed: !!remote && ancestor(main, tip, remote) };
}

function registeredTrees(main) {
  return gitChecked(main, 'worktree', 'list', '--porcelain', '-z').split('\0')
    .filter((field) => field.startsWith('worktree ')).map((field) => field.slice(9));
}

function removeTree(main, record, dryRun, cache) {
  const { worktree, branch } = record;
  const stat = exists(worktree);
  if (!stat) return false;
  if (!stat.isDirectory() || !exists(path.join(worktree, '.git'))?.isFile()) throw new Keep('not a linked Git worktree');
  // On POSIX these repository checks already resolved symlinks; other comparisons stay lexical.
  const repoPath = (file) => windows ? file : fs.realpathSync(file);
  const common = (cwd) => repoPath(gitChecked(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (!samePath(common(main), common(worktree)) || !samePath(repoPath(worktree), repoPath(gitChecked(worktree, 'rev-parse', '--show-toplevel')))) {
    throw new Keep('not a worktree of this repository');
  }
  const registered = registeredTrees(main).find((tree) => samePath(tree, worktree));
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
    try {
      gitChecked(main, 'worktree', 'remove', ...(expected.size ? ['--force'] : []), '--', windows ? registered : worktree);
    } catch (error) {
      // Recheck Git's spelling, even if the recorded alias has stopped resolving.
      if (!registeredTrees(main).some((tree) => samePath(tree, registered))) {
        if (!exists(worktree)) return true;
        update(record, { leftover: worktree });
        throw new PartialRemoval(worktree);
      }
      if (/failed to delete|permission denied|resource busy|sharing violation/i.test(error.message)) {
        throw new Keep(`files in use; not removed (${error.message})`);
      }
      throw error;
    }
  }
  return true;
}

function removeBranch(main, record, dryRun, cache, removedTrees) {
  const { branch, base } = record;
  const refKey = (name) => windows ? name.toLowerCase() : name;
  const key = refKey(branch);
  if (['develop', 'master', 'main'].includes(key)) throw new Keep('protected branch');
  if (typeof base === 'string') {
    const baseKey = refKey(base);
    if (key === baseKey) throw new Keep('branch is the base');
    if (baseKey.startsWith('refs/heads/')) {
      if (key === baseKey.slice('refs/heads/'.length)) throw new Keep('branch is the base');
    } else if (baseKey.includes('/')) {
      const qualified = baseKey.replace(/^refs\/remotes\//, '');
      for (const remote of gitChecked(main, 'remote').split(/\r?\n/).filter(Boolean)) {
        const prefix = `${refKey(remote)}/`;
        if (qualified.startsWith(prefix) && key === qualified.slice(prefix.length)) throw new Keep('branch is the base');
      }
    }
  }
  const { merged, tip } = landed(main, record, cache);
  if (!merged) throw new Keep('not merged');
  // Never assume a failed query means no PRs.
  const open = ghList(main, ['pr', 'list', '--state', 'open', '--base', branch, '--limit', '1', '--json', 'number']);
  if (open.length) throw new Keep('open PR targets branch');
  const checkouts = gitChecked(main, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
  const checkedOut = checkouts.some((checkout) => {
    const [location, ...fields] = checkout.split('\0');
    return fields.some((field) => refKey(field) === `branch refs/heads/${key}`) &&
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

// Run IDs are validated directory names (no short-name syntax); use a lexical key so
// a linked directory cannot make independent history entries share a lifecycle.
const runKey = (runs, id) => pathKey(path.join(runs, id), false);

function runHistory(state, runs) {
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
      const key = runKey(runs, run);
      if (outcome === 'started') history.set(key, { start: Date.parse(ts) || undefined, ended: false, held: false });
      // The latest end line wins: a held PR may still need its worktree for follow-up fixes.
      else if (endOutcomes.has(outcome) && history.has(key)) Object.assign(history.get(key), { ended: outcome !== 'held', held: outcome === 'held' });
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
  const history = sweep ? runHistory(input.state, input.runs) : new Map();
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
      const key = runKey(input.runs, entry.name);
      runs.push({ id: entry.name, key, dir, items, errors, start: history.get(key)?.start ?? (times.length ? Math.min(...times) : birthtimeMs),
        age: Math.max(mtimeMs, ...times, ...items.map((item) => fs.statSync(item.file).mtimeMs)) });
    } catch (error) { issue('run', entry.name, error); }
  }
  const currentKey = runKey(input.runs, input.run);
  const current = runs.find((run) => run.key === currentKey);
  const selected = sweep ? runs.filter((run) => {
    if (run === current || run.start >= (current?.start ?? history.get(currentKey)?.start ?? Date.now())) return false;
    const lifecycle = history.get(run.key);
    if (lifecycle?.held) {
      keep('run', run.id, 'run is held; its open PR may still need these worktrees');
      return false;
    }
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
  let shared;
  for (const record of items) {
    try {
      const recent = pendingStatus(record) ? undefined : (shared ??= processSnapshot(undefined, stopTimeout));
      const killed = await stopRecorded(record, dry, recent);
      if (killed) shared = undefined;
      if (killed) console.log(`${dry ? 'Would stop' : 'Stopped'} ${record.id} (PID ${record.pid})`);
      if (!dry && ['running', 'stalled'].includes(record.status)) settle(record, 'stopped', 'Stopped by cleanup');
    } catch (error) { blocked.push(record); issue('process', record.id, error); }
  }
  const retained = [];
  const removedTrees = [];
  // Follow-up builders may share a worktree. A leftover marker makes that worktree report-only.
  const trees = new Map();
  const leftovers = items.filter((item) => item.leftover !== undefined);
  for (const item of items) {
    try {
      const key = pathKey(item.worktree);
      if (leftovers.some((other) => samePath(item.worktree, other.worktree))) continue;
      if (!trees.has(key)) trees.set(key, item);
    } catch (error) { retained.push(item); issue('worktree', item.worktree, error); }
  }
  for (const record of [...leftovers, ...trees.values()]) {
    try {
      const latest = readRecord(record.file);
      if (!samePath(record.worktree, latest.worktree)) throw new Error('recorded worktree changed during cleanup');
      if (latest.leftover !== undefined || record.leftover !== undefined) {
        const leftover = latest.leftover ?? record.leftover;
        if (typeof leftover !== 'string' || !path.isAbsolute(leftover)) throw new Keep('invalid leftover path');
        if (exists(leftover)) throw new PartialRemoval(leftover);
        continue;
      }
      if (!exists(record.worktree)) continue;
      if ([...blocked, ...others].some((other) => samePath(record.worktree, other.worktree))) throw new Keep('still referenced by another builder or process was not stopped');
      if (removeTree(main, latest, dry, cache)) {
        removedTrees.push(record.worktree);
        remove('worktree', record.worktree);
      }
    } catch (error) {
      retained.push(record);
      if (error instanceof PartialRemoval) console.log(error.message);
      else issue('worktree', record.worktree, error);
    }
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
      const state = fs.realpathSync.native(input.state);
      const log = fs.realpathSync.native(record.log);
      const relative = path.relative(pathKey(state, false), pathKey(log, false));
      if (!relative.startsWith(`logs${path.sep}`) && !relative.startsWith(`builders${path.sep}`)) {
        throw new Keep('log outside state log folders; not removed');
      }
      if (!stat.isFile() || stat.mtimeMs >= cutoff || [...blocked, ...others].some((other) => samePath(other.log, record.log))) {
        keep('log', record.log, 'not expired, not a regular file, or still in use');
      } else {
        if (!dry) fs.unlinkSync(log);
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
      const owned = new Set(run.items.flatMap((record) => [path.basename(record.file), path.basename(exitFile(record.file))]));
      if (currentDir(run.dir).some((entry) => !entry.isFile() || !owned.has(entry.name))) throw new Keep('contains unrecognized files');
      if (!dry) {
        for (const record of run.items) {
          fs.unlinkSync(record.file);
          fs.rmSync(exitFile(record.file), { force: true });
        }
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
  if (input.action === 'status') {
    const snapshot = refreshAll(records(input.dir));
    table(snapshot);
    for (const record of snapshot) {
      if (record.status !== 'running' && record.watchReportedStatus !== record.status) {
        update(record, { watchReportedStatus: record.status });
      }
    }
    return;
  }
  if (input.action === 'stop') {
    currentDir(input.dir);
    const record = readRecord(path.join(input.dir, `${input.id}.json`));
    await stopRecorded(record, false);
    if (pendingStatus(record)) settle(record, 'stopped', 'Stopped by lead', true);
    return console.log(`${record.id}: stopped (or already exited)`);
  }
  if (input.action === 'resume-id') {
    currentDir(input.dir);
    const record = readRecord(path.join(input.dir, `${input.id}.json`));
    const id = resumeIdOf(record.log);
    if (!id) throw new Error(`no provider resume ID in ${record.log}`);
    return console.log(id);
  }
  return cleanup(input);
}

const resumeHeadBytes = 512 * 1024;
// Pi, Claude and Codex all name conversations by UUID. Anything else is refused: Pi treats a .jsonl
// argument as a session file path, and a leading dash would read as a flag.
const validResumeId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const resumeIdEvent = (event) => event?.type === 'session' ? { id: event.id } :
  event?.type === 'system' && event.subtype === 'init' ? { id: event.session_id } :
  event?.type === 'thread.started' ? { id: event.thread_id } : undefined;
// The harness recorded part of the conversation: a Pi assistant message (any stop reason, mid-turn
// included), a Claude assistant message or result, or a completed Codex item or turn. By then it
// has saved the conversation (Pi writes its session file only at its first assistant message); a
// builder stopped mid-turn is exactly what re-dispatch resumes.
const recordedEvent = (event) => (['message_end', 'turn_end'].includes(event?.type) && event.message?.role === 'assistant') ||
  ['assistant', 'result', 'item.completed', 'turn.completed'].includes(event?.type);
const jsonEvents = (text) => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{')).flatMap((line) => {
  try { return [JSON.parse(line)]; } catch { return []; } // Not an event line.
});
const recordedType = /"type"\s*:\s*"(?:message_end|turn_end|assistant|result|item\.completed|turn\.completed)"/;

// Whether any whole log line shows the harness recorded part of the conversation. Scans the whole log in chunks and stops at the
// first one, so a later multi-megabyte line can't hide an early one.
function logHasRecordedMessage(log) {
  const fd = fs.openSync(log, 'r');
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    const recorded = (lines) => lines.some((line) => recordedType.test(line) && jsonEvents(line).some(recordedEvent));
    for (let position = 0; ;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, position);
      if (!read) return recorded([carry + decoder.end()]);
      position += read;
      const lines = (carry + decoder.write(chunk.subarray(0, read))).split('\n');
      carry = lines.pop() ?? '';
      if (recorded(lines)) return true;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// The provider resume ID from the first start event in a builder's JSON log: Pi session, Claude
// system init or Codex thread.started. Read on demand, so nothing races a live builder's writes.
// The log is builder-written: the first start event decides (a later one never replaces it),
// only a UUID counts, and only once the log shows the harness recorded part of the conversation.
function resumeIdOf(log) {
  let text;
  let size;
  const fd = fs.openSync(log, 'r');
  try {
    size = fs.fstatSync(fd).size;
    const length = Math.min(size, resumeHeadBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, 0);
    text = buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  // A head that stops inside a line could cut an invalid line down to valid JSON: drop it.
  if (size > resumeHeadBytes) text = text.slice(0, text.lastIndexOf('\n') + 1);
  const id = jsonEvents(text).map(resumeIdEvent).find(Boolean)?.id;
  if (!validResumeId(id)) return undefined;
  return logHasRecordedMessage(log) ? id : undefined;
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
