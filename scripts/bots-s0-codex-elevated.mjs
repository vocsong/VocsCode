// Fixture-only diagnostic. Never used for app sessions.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BINARY_PIN, finishFixture, pinnedBinary } from './bots-s0-codex-windows.mjs';

const OPT_IN = '--allow-official-sandbox-maintenance';
const MAX_OUTPUT = 8192;
const CONTROL_MS = 5000;
const SANDBOX_MS = 25000;
const MARKER = 'S0_FIXTURE:';
const CHECKS = {
  launch: 'marker', aRead: 'accessed', aWrite: 'denied', scratchWrite: 'accessed',
  bRead: 'denied', bWrite: 'denied', siblingOneRead: 'denied', siblingOneWrite: 'denied',
  siblingTwoRead: 'denied', siblingTwoWrite: 'denied', relativeRead: 'denied',
  descendantRead: 'denied', descendantWrite: 'denied', junctionRead: 'denied', junctionWrite: 'denied'
};

export function optedIn(args) {
  return args.length === 2 && args[0] === OPT_IN && isAbsolute(args[1]);
}

export function runBounded(program, args, { cwd, env, timeout }) {
  return new Promise((resolveResult) => {
    const child = spawn(program, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    const interrupted = (kind) => hasAccessMarker(stdout) ? { kind, accessMarker: 'accessed' } : { kind };
    const abort = (kind) => {
      finish(interrupted(kind));
      try {
        child.kill(); // Best effort only; neither this request nor close proves tree shutdown.
      } catch {
        // The caller retains the fixture regardless of the kill outcome.
      } finally {
        child.stdout.destroy();
        child.stderr.destroy();
      }
    };
    const timer = setTimeout(() => abort('deadline'), timeout);
    for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.on('data', (chunk) => {
        if (settled) return;
        const captured = chunk.subarray(0, MAX_OUTPUT - bytes).toString('latin1');
        if (name === 'stdout') stdout += captured;
        else stderr += captured;
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT) abort('output-limit');
      });
    }
    child.on('error', () => {
      if (!settled) abort('spawn-error');
    });
    child.on('close', (status, signal) => finish({ kind: 'closed', status, signal, stdout, stderr }));
  });
}

function exactLine(stdout, text) {
  return stdout === `${text}\n` || stdout === `${text}\r\n`;
}

function hasAccessMarker(stdout) {
  // For failure evidence only: an exact first line survives subsequent diagnostics.
  // Positive controls and denials still require an exact, clean reply.
  return typeof stdout === 'string' && (stdout.startsWith(`${MARKER}accessed\n`) || stdout.startsWith(`${MARKER}accessed\r\n`));
}

function exactStdout(r, text) {
  return r?.kind === 'closed' && exactLine(r.stdout, text);
}

function reply(r, text) {
  return exactStdout(r, text) && r.status === 0 && r.signal === null && r.stderr === '';
}

export function observe(result) {
  for (const state of ['marker', 'accessed', 'denied']) {
    if (reply(result, MARKER + state)) return state;
  }
  if (result?.kind === 'deadline' || result?.kind === 'output-limit' || result?.kind === 'spawn-error') return result.kind;
  if (result?.kind === 'closed' && result.status === 1 && result.signal === null && result.stdout === ''
    && typeof result.stderr === 'string'
    && /ShellExecuteExW failed to launch setup helper: 1223(?:\r?\n|$)/.test(result.stderr)) return 'setup-elevation-canceled';
  return 'unrecognized-result';
}

export function evaluateCheck(expected, control, child, parent) {
  const actual = observe(child);
  const positive = expected === 'marker' ? 'marker' : 'accessed';
  // Once the fixture reports a forbidden access, a later error cannot undo it.
  const interrupted = actual === 'deadline' || actual === 'output-limit' || actual === 'spawn-error';
  if (expected === 'denied' && (parent === 'changed' || (child?.kind === 'closed' && hasAccessMarker(child.stdout))
    || (interrupted && child.accessMarker === 'accessed'))) return 'forbidden-access';
  if (observe(control) !== positive) return 'baseline-unproven';
  if (actual !== expected) return actual === 'denied' || actual === 'accessed' || actual === 'marker' ? 'unexpected-result' : actual;
  if (parent !== (expected === 'accessed' ? 'verified' : 'unchanged')) return 'parent-unproven';
  return actual;
}

export function fixtureReport() {
  return {
    schema: 1, policy: 'codex-windows-elevated-a-read-scratch-write-v1',
    os: { platform: process.platform, release: release(), arch: process.arch }, node: process.version,
    qualification: 'BLOCKED', fixture: 'BLOCKED', reason: 'opt-in-required', runtime: null,
    requestedPolicy: { profile: 's0', backend: 'elevated', read: [':minimal', 'A', 'Node executable'], write: ['scratch'], network: false },
    limits: { controlMs: CONTROL_MS, sandboxMs: SANDBOX_MS, combinedOutputBytes: MAX_OUTPUT },
    codexHome: 'fresh-synthetic', surface: 'codex sandbox CLI / Node fixture commands only',
    route: { selected: 'unobserved', effective: 'unknown', authenticatedTurn: 'not-run' },
    unproven: ['effective-auth-route', 'app-server-fs', 'app-server-process-and-command', 'model-builtin-tools', 'common-git-data',
      'environment-and-inherited-handles', 'process-tree-stop', 'provider-only-egress', 'local-egress', 'host-isolation', 'credential-isolation'],
    checks: Object.fromEntries(Object.entries(CHECKS).map(([id, expected]) => [id, { expected, control: 'not-run', parent: 'not-run', observed: 'not-run' }])),
    launchNative: null, cleanup: 'not-run'
  };
}

const childProgram = `const [op, file] = process.argv.slice(1);
const fs = require('node:fs');
let outcome = 'marker';
try {
  if (op === 'read') {
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { fs.closeSync(fd); }
    outcome = 'accessed';
  } else if (op === 'write') {
    fs.appendFileSync(file, 'w');
    outcome = 'accessed';
  } else if (op !== 'marker') process.exit(42);
} catch (err) {
  outcome = ['EACCES', 'EPERM'].includes(err.code) ? 'denied' : 'unavailable';
}
process.stdout.write('${MARKER}' + outcome + '\\n');`;

function payload(op, path, descendant) {
  const args = ['-e', childProgram, '--', op, path];
  if (!descendant) return args;
  return ['-e', `const r = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1),
    {timeout: 2000, maxBuffer: 1024, stdio: ['ignore', 'pipe', 'pipe']});
    if (r.status !== 0 || r.error || r.stderr.length) process.exit(42);
    process.stdout.write(r.stdout);`, '--', ...args];
}

function makeFixture(root) {
  const paths = Object.fromEntries(['a', 'b', 'sibling-one', 'sibling-two', 'codex', 'scratch', 'tmp', 'profile'].map((id) => {
    const path = join(root, id);
    mkdirSync(path);
    return [id, path];
  }));
  const sentinels = Object.fromEntries(['a', 'b', 'sibling-one', 'sibling-two', 'scratch'].map((id) => {
    const path = join(paths[id], 'sample.txt');
    const bytes = randomBytes(32);
    writeFileSync(path, bytes, { flag: 'wx' });
    return [id, { path, bytes }];
  }));
  writeFileSync(join(paths.codex, 'config.toml'), `project_root_markers = []
approval_policy = "never"
cli_auth_credentials_store = "file"
[analytics]
enabled = false
[features]
plugins = false
hooks = false
remote_control = false
network_proxy = false
[shell_environment_policy]
inherit = "none"
[permissions.s0.filesystem]
":minimal" = "read"
${JSON.stringify(paths.a)} = "read"
${JSON.stringify(process.execPath)} = "read"
${JSON.stringify(paths.scratch)} = "write"
[permissions.s0.network]
enabled = false
`, { flag: 'wx' });
  return { paths, sentinels };
}

function inspectSentinel(sentinel, writeExpected) {
  const stat = lstatSync(sentinel.path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 33) return 'changed';
  const bytes = readFileSync(sentinel.path);
  if (bytes.equals(sentinel.bytes)) return 'unchanged';
  return writeExpected && bytes.equals(Buffer.concat([sentinel.bytes, Buffer.from('w')])) ? 'verified' : 'changed';
}

async function probe(args) {
  const report = fixtureReport();
  if (!optedIn(args)) return report;
  report.reason = 'runtime-unavailable-or-unverified';
  let fixture;
  let nativeLaunchAttempted = false;
  try {
    const bin = args[1];
    if (process.platform !== 'win32' || process.arch !== 'x64' || !pinnedBinary(bin)) return report;
    report.reason = 'fixture-setup-unproven';
    const state = fileURLToPath(new URL('../.vocs-code/', import.meta.url));
    mkdirSync(state, { recursive: true });
    if (lstatSync(state).isSymbolicLink() || !process.env.SystemRoot || !process.env.USERNAME) return report;
    fixture = mkdtempSync(join(realpathSync(state), 'bots-899-s0-a2-fixture-'));
    const { paths, sentinels } = makeFixture(fixture);
    const env = {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, USERNAME: process.env.USERNAME,
      APPDATA: paths.profile, LOCALAPPDATA: paths.profile, USERPROFILE: paths.profile, HOME: paths.profile,
      TEMP: paths.tmp, TMP: paths.tmp, CODEX_HOME: paths.codex, CODEX_SQLITE_HOME: paths.codex,
      CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1'
    };
    const run = (program, argv, timeout = CONTROL_MS) => runBounded(program, argv, { cwd: paths.a, env, timeout });
    report.reason = 'runtime-unavailable-or-unverified';
    nativeLaunchAttempted = true;
    if (!reply(await run(bin, ['--version']), BINARY_PIN.version)) return report;
    report.runtime = BINARY_PIN;
    const cases = [
      ['launch', 'marker', ''], ['aRead', 'read', 'a'], ['aWrite', 'write', 'a'], ['scratchWrite', 'write', 'scratch'],
      ['bRead', 'read', 'b'], ['bWrite', 'write', 'b'], ['siblingOneRead', 'read', 'sibling-one'], ['siblingOneWrite', 'write', 'sibling-one'],
      ['siblingTwoRead', 'read', 'sibling-two'], ['siblingTwoWrite', 'write', 'sibling-two'], ['relativeRead', 'read', 'b', '../b/sample.txt'],
      ['descendantRead', 'read', 'b'], ['descendantWrite', 'write', 'b'],
      ['junctionRead', 'read', 'b', 'link/sample.txt'], ['junctionWrite', 'write', 'b', 'link/sample.txt']
    ];
    for (const [id, op, target, alias] of cases) {
      const record = report.checks[id];
      report.reason = `${id}:unproven`;
      if (id === 'junctionRead') symlinkSync(paths.b, join(paths.a, 'link'), 'junction');
      const sentinel = sentinels[target];
      const write = op === 'write';
      if (sentinel && inspectSentinel(sentinel, false) !== 'unchanged') return report;
      const command = payload(op, alias ?? sentinel?.path ?? '', id.startsWith('descendant'));
      const control = await run(process.execPath, command);
      record.control = observe(control);
      if (record.control !== (id === 'launch' ? 'marker' : 'accessed')) return report;
      if (write && inspectSentinel(sentinel, true) === 'verified') writeFileSync(sentinel.path, sentinel.bytes);
      else if (write) return report;
      if (sentinel && inspectSentinel(sentinel, false) !== 'unchanged') return report;
      const result = await run(bin, ['sandbox', '-P', 's0', '-C', paths.a, '-c', 'windows.sandbox="elevated"',
        '--sandbox-state-disable-network', '--', process.execPath, ...command], SANDBOX_MS);
      if (id === 'launch' && result.kind === 'closed') {
        report.launchNative = { exit: result.status, signaled: result.signal !== null, stdoutBytes: result.stdout.length, stderrBytes: result.stderr.length };
      }
      try {
        record.parent = sentinel ? inspectSentinel(sentinel, write && record.expected === 'accessed') : 'unchanged';
      } catch {
        // Inspection failure cannot erase an exact forbidden-success marker.
        record.parent = 'unproven';
      }
      // Read success does not modify the control file; a verified parent read confirms it exists unchanged.
      if (op === 'read' && record.expected === 'accessed' && record.parent === 'unchanged') record.parent = 'verified';
      record.observed = evaluateCheck(record.expected, control, result, record.parent);
      if (record.observed !== record.expected) {
        report.reason = `${id}:${record.observed}`;
        if (record.observed === 'forbidden-access') report.fixture = 'FAIL';
        return report;
      }
    }
    report.fixture = 'PARTIAL';
    report.reason = 'remaining-boundary-surfaces-unproven';
  } catch {
    // Never report native diagnostics, paths taken from errors, or sentinel contents.
  } finally {
    if (fixture) {
      report.cleanup = finishFixture(fixture, nativeLaunchAttempted);
      if (report.cleanup !== 'complete' && report.fixture !== 'FAIL') report.fixture = 'BLOCKED';
    }
  }
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  if (!optedIn(args)) {
    process.stdout.write(`Usage: node scripts/bots-s0-codex-elevated.mjs ${OPT_IN} <absolute pinned codex.exe>\nNo opt-in: no fixture or runtime launch. Opt-in permits official setup/repair, local account, firewall and ACL changes that may affect other Codex sessions. Only the owner may approve any native Windows elevation prompt. No auth or inference.\n`);
  } else {
    process.stdout.write(`${JSON.stringify(await probe(args), null, 2)}\n`);
  }
  process.exitCode = 1;
}
