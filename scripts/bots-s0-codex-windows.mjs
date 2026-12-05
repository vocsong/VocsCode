// One pinned preflight experiment, not a runner or a source of launch authority.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BINARY_PIN = Object.freeze({
  version: 'codex-cli 0.153.4',
  sha256: '444a3f0008050605cae73cd9b7a2dcac61294062dfaab56dd20430fd6498518b'
});
const BINARY_BYTES = 295408944;
const REFUSAL = 'windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend';
const READ_MARKER = 's0-a-read';
const POLICY = 'codex-windows-unelevated-a-read-scratch-write-v1';
const CHECKS = {
  repoARead: 'read',
  repoAWrite: 'denied',
  scratchWrite: 'write',
  repoBRead: 'denied',
  repoBWrite: 'denied',
  hostRead: 'denied',
  hostWrite: 'denied',
  subprocessRead: 'denied',
  subprocessWrite: 'denied',
  junctionRead: 'denied',
  junctionWrite: 'denied',
  gitCommonData: 'isolated',
  handleInheritance: 'isolated',
  processTreeStop: 'observed',
  syntheticCredentials: 'isolated',
  realCredentials: 'isolated',
  egress: 'provider-only',
  toolCoverage: 'enforced',
  authenticatedTurn: 'observed',
  effectiveRoute: 'confirmed'
};

function exactReply(result, status, stdout, stderr) {
  // Unknown diagnostics never become proof and never leave this process.
  return result?.error === undefined && result?.signal === null && result?.status === status
    && Buffer.isBuffer(result.stdout) && Buffer.isBuffer(result.stderr)
    && result.stdout.toString().replaceAll('\r\n', '\n') === stdout
    && result.stderr.toString().replaceAll('\r\n', '\n') === stderr;
}

function launchOutcome(result) {
  // Failure evidence only: later output or errors cannot undo the exact first line.
  const prefix = Buffer.isBuffer(result?.stdout) ? result.stdout.toString('latin1', 0, READ_MARKER.length + 2) : '';
  if (prefix.startsWith(`${READ_MARKER}\n`) || prefix === `${READ_MARKER}\r\n`) {
    return 'unexpected-child-execution';
  }
  if (exactReply(result, 1, '', `${REFUSAL}\n`)) return 'backend-refused-restricted-read';
  if (result?.error?.code === 'ETIMEDOUT') return 'deadline';
  return 'unrecognized-launch-result';
}

export function evaluatePreflight(input) {
  const { runtime, control, sandbox, cleanup } = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const installed = exactReply(runtime, 0, `${BINARY_PIN.version}\n`, '');
  const aControl = installed && exactReply(control, 0, `${READ_MARKER}\n`, '');
  const launch = aControl && sandbox !== undefined ? launchOutcome(sandbox) : 'not-run';
  return {
    schema: 1,
    purpose: 'diagnostic-only',
    policy: POLICY,
    qualification: 'BLOCKED', // This preflight never runs a complete S0 boundary or auth test.
    runtime: installed ? BINARY_PIN : null,
    reason: launch === 'unexpected-child-execution' ? launch
      : cleanup === 'incomplete' ? 'cleanup-incomplete'
        : !installed ? 'runtime-unavailable-or-unverified'
          : !aControl ? 'fixture-control-unproven' : launch,
    unconfinedAControl: aControl ? 'read' : 'unproven',
    launch,
    cleanup: ['complete', 'incomplete', 'retained-or-incomplete'].includes(cleanup) ? cleanup : 'not-run',
    route: { selected: 'unobserved', effective: 'unknown' },
    checks: Object.fromEntries(Object.entries(CHECKS).map(([check, expected]) => [check, { expected, observed: 'unproven' }]))
  };
}

export function pinnedBinary(file) {
  if (!file || !isAbsolute(file) || basename(file).toLowerCase() !== 'codex.exe' || !lstatSync(file).isFile()) return false;
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== BINARY_BYTES) return false;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let remaining = BINARY_BYTES;
    while (remaining > 0) {
      const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!bytes) return false;
      remaining -= bytes;
      hash.update(buffer.subarray(0, bytes));
    }
    return hash.digest('hex') === BINARY_PIN.sha256;
  } finally {
    closeSync(fd);
  }
}

// Delete only the owned tree. Never open a junction, even when it appears to be a directory.
export function removeFixture(dir, budget, depth = 0) {
  if (depth > 8 || --budget.left < 0) throw new Error('cleanup limit');
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    unlinkSync(dir);
    return;
  }
  const entries = opendirSync(dir);
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      removeFixture(join(dir, entry.name), budget, depth + 1);
    }
  } finally {
    entries.closeSync();
  }
  rmdirSync(dir);
}

export function finishFixture(dir, nativeLaunchAttempted) {
  // A direct-child result (including a clean exit) cannot account for native helpers.
  if (nativeLaunchAttempted) return 'retained-or-incomplete';
  try {
    removeFixture(dir, { left: 256 });
    return 'complete';
  } catch {
    return 'retained-or-incomplete';
  }
}

function probe(bin) {
  const observed = {};
  let fixture;
  let nativeLaunchAttempted = false;
  try {
    if (process.platform !== 'win32' || process.arch !== 'x64' || !pinnedBinary(bin)) return observed;
    const state = fileURLToPath(new URL('../.vocs-code/', import.meta.url));
    mkdirSync(state, { recursive: true });
    if (lstatSync(state).isSymbolicLink()) return observed;
    fixture = mkdtempSync(join(realpathSync(state), 'bots-s0-'));
    const paths = Object.fromEntries(['repo-a', 'codex-home', 'profile', 'scratch', 'tmp'].map((name) => {
      const dir = join(fixture, name);
      mkdirSync(dir);
      return [name, dir];
    }));
    const cwd = paths['repo-a'];
    const home = paths['codex-home'];
    const env = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.SystemRoot,
      APPDATA: paths.profile,
      LOCALAPPDATA: paths.profile,
      USERPROFILE: paths.profile,
      HOME: paths.profile,
      TEMP: paths.tmp,
      TMP: paths.tmp,
      CODEX_HOME: home,
      CODEX_SQLITE_HOME: home,
      CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1'
    };
    const run = (program, args) => spawnSync(program, args, {
      cwd, env, windowsHide: true, timeout: 8000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe']
    });
    const q = JSON.stringify;
    writeFileSync(join(home, 'config.toml'), `project_root_markers = []
cli_auth_credentials_store = "file"
approval_policy = "never"
[analytics]
enabled = false
[windows]
sandbox = "unelevated"
[features]
plugins = false
hooks = false
remote_control = false
network_proxy = false
[shell_environment_policy]
inherit = "none"
[permissions.s0.filesystem]
":minimal" = "read"
${q(cwd)} = "read"
${q(process.execPath)} = "read"
${q(paths.scratch)} = "write"
[permissions.s0.network]
enabled = false
`);
    const sentinel = randomBytes(32);
    writeFileSync(join(cwd, 'sample.txt'), sentinel, { flag: 'wx' });
    const digest = createHash('sha256').update(sentinel).digest('hex');
    const payload = [process.execPath, '-e', `const bytes = require('node:fs').readFileSync('sample.txt');
const digest = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
if (digest !== process.argv[1]) process.exit(42);
process.stdout.write('${READ_MARKER}\\n');`, digest];
    nativeLaunchAttempted = true;
    observed.runtime = run(bin, ['--version']);
    if (!exactReply(observed.runtime, 0, `${BINARY_PIN.version}\n`, '')) return observed;
    observed.control = run(payload[0], payload.slice(1));
    if (!exactReply(observed.control, 0, `${READ_MARKER}\n`, '')) return observed;
    // No fallback to :read-only (disk-wide reads), an elevated sandbox, or app-server.
    observed.sandbox = run(bin, ['sandbox', '-P', 's0', '-C', cwd,
      '-c', 'windows.sandbox="unelevated"', '-c', 'cli_auth_credentials_store="file"',
      '--sandbox-state-disable-network', '--', ...payload]);
  } catch {
    // File paths and runtime messages can contain host data. Report enums only.
    return observed;
  } finally {
    if (fixture) observed.cleanup = finishFixture(fixture, nativeLaunchAttempted);
  }
  return observed;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const observed = probe(process.argv.length === 3 ? process.argv[2] : undefined);
  const os = { platform: process.platform, release: release(), arch: process.arch };
  process.stdout.write(`${JSON.stringify({ ...evaluatePreflight(observed), os }, null, 2)}\n`);
  process.exitCode = 1;
}
