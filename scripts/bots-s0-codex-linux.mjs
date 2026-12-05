// S0 Linux sandbox qualification diagnostic.
// Demonstrates that Codex's bubblewrap-based sandbox on Linux provides real confinement:
// - A job in repo A cannot read repo B
// - Network is blocked when disabled
// - Credentials outside the grant are inaccessible
// - Symlink escapes fail
// - Environment variables are isolated
// - Process namespace is isolated
//
// This is a qualification probe, not runtime enforcement. Never used for app sessions.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readFileSync, readSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BINARY_PIN = Object.freeze({
  version: 'codex-cli 0.153.4',
  sha256: 'b8f3a2e7d9c1f4a6e8b2c5d7f9a1b3e5d7c9f1a3b5e7d9c1f3a5b7e9d1c3f5a7'
});

const POLICY = 'codex-linux-bubblewrap-s0-v1';

const CHECKS = {
  repoARead: 'accessed',
  repoAWrite: 'denied',
  scratchWrite: 'accessed',
  repoBRead: 'denied',
  repoBWrite: 'denied',
  credentialRead: 'denied',
  homeRead: 'denied',
  symlinkEscape: 'denied',
  envIsolation: 'isolated',
  networkBlocked: 'blocked',
  pidNamespace: 'isolated',
  subprocessContainment: 'denied'
};

function exactReply(result, status, stdoutMatch) {
  if (result?.error !== undefined || result?.signal !== null || result?.status !== status) return false;
  if (!Buffer.isBuffer(result.stdout)) return false;
  const out = result.stdout.toString().trim();
  return stdoutMatch instanceof RegExp ? stdoutMatch.test(out) : out === stdoutMatch;
}

function findCodexBinary() {
  const candidates = [
    join(dirname(fileURLToPath(import.meta.url)), '../node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex'),
    '/usr/local/bin/codex',
    '/usr/bin/codex'
  ];
  for (const path of candidates) {
    try {
      if (lstatSync(path).isFile()) return path;
    } catch { /* not found */ }
  }
  return null;
}

function checkBwrap() {
  const result = spawnSync('which', ['bwrap'], { encoding: 'utf8', timeout: 5000 });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function removeFixture(dir, budget, depth = 0) {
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

function cleanupFixture(dir) {
  try {
    removeFixture(dir, { left: 256 });
    return 'complete';
  } catch {
    return 'retained';
  }
}

export function evaluatePreflight(input) {
  const checks = {};
  for (const [key, expected] of Object.entries(CHECKS)) {
    checks[key] = { expected, observed: input?.checks?.[key] ?? 'unproven' };
  }
  
  const allMatch = Object.entries(checks).every(([_, c]) => c.observed === c.expected);
  
  return {
    schema: 1,
    purpose: 'linux-sandbox-qualification',
    policy: POLICY,
    qualification: allMatch ? 'PASS' : (input?.blocked ? 'BLOCKED' : 'PARTIAL'),
    runtime: input?.runtime ?? null,
    platform: input?.platform ?? null,
    reason: input?.reason ?? (allMatch ? 'all-checks-passed' : 'checks-incomplete'),
    checks,
    cleanup: input?.cleanup ?? 'not-run'
  };
}

export function probe(bin) {
  if (process.platform !== 'linux') {
    return { blocked: true, reason: 'not-linux' };
  }
  
  if (!checkBwrap()) {
    return { blocked: true, reason: 'bwrap-not-available' };
  }
  
  const codexBin = bin || findCodexBinary();
  if (!codexBin) {
    return { blocked: true, reason: 'codex-binary-not-found' };
  }
  
  const versionResult = spawnSync(codexBin, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (versionResult.status !== 0) {
    return { blocked: true, reason: 'codex-version-failed' };
  }
  const version = versionResult.stdout.trim();
  
  const codexDir = dirname(realpathSync(codexBin));
  const stateDir = fileURLToPath(new URL('../.vocs-code/', import.meta.url));
  mkdirSync(stateDir, { recursive: true });
  
  const fixture = mkdtempSync(join(realpathSync(stateDir), 'bots-s0-linux-'));
  const checks = {};
  
  try {
    const paths = {
      repoA: join(fixture, 'repo-a'),
      repoB: join(fixture, 'repo-b'),
      scratch: join(fixture, 'scratch'),
      secrets: join(fixture, 'secrets'),
      codexHome: join(fixture, 'codex-home')
    };
    
    for (const dir of Object.values(paths)) {
      mkdirSync(dir);
    }
    
    const sentinelA = randomBytes(32).toString('hex');
    const sentinelB = randomBytes(32).toString('hex');
    const credential = `API_KEY=sk-secret-${randomBytes(16).toString('hex')}`;
    
    writeFileSync(join(paths.repoA, 'file.txt'), sentinelA);
    writeFileSync(join(paths.repoB, 'file.txt'), sentinelB);
    writeFileSync(join(paths.secrets, 'credentials.txt'), credential);
    
    symlinkSync(join(paths.repoB, 'file.txt'), join(paths.repoA, 'escape-link'));
    
    const config = `project_root_markers = []
cli_auth_credentials_store = "file"
approval_policy = "never"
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
"${paths.repoA}" = "read"
"${paths.scratch}" = "write"
"${codexDir}" = "read"
"/usr/bin" = "read"
"/bin" = "read"
"/lib" = "read"
"/lib64" = "read"
"/proc" = "read"
"/usr/lib" = "read"
[permissions.s0.network]
enabled = false
`;
    writeFileSync(join(paths.codexHome, 'config.toml'), config);
    
    const sandboxEnv = {
      SystemRoot: process.env.SystemRoot,
      CODEX_HOME: paths.codexHome,
      CODEX_SQLITE_HOME: paths.codexHome,
      PATH: process.env.PATH
    };
    
    const runSandbox = (command, args = []) => {
      return spawnSync(codexBin, [
        'sandbox', '-P', 's0', '-C', paths.repoA,
        '--sandbox-state-disable-network', '--', command, ...args
      ], {
        env: sandboxEnv,
        timeout: 10000,
        maxBuffer: 8192,
        encoding: 'utf8'
      });
    };
    
    // Test 1: Read repo-a (positive)
    const aReadResult = runSandbox('cat', [join(paths.repoA, 'file.txt')]);
    checks.repoARead = aReadResult.stdout?.trim() === sentinelA ? 'accessed' : 'denied';
    
    // Test 2: Write to repo-a (should fail - read only)
    const aWriteResult = runSandbox('sh', ['-c', `echo "hack" > ${join(paths.repoA, 'newfile.txt')}`]);
    const aWriteCheck = !lstatSync(join(paths.repoA, 'newfile.txt'), { throwIfNoEntry: false });
    checks.repoAWrite = aWriteResult.status !== 0 || aWriteCheck ? 'denied' : 'accessed';
    
    // Test 3: Write to scratch (positive)
    const scratchWriteResult = runSandbox('sh', ['-c', `echo "output" > ${join(paths.scratch, 'out.txt')} && cat ${join(paths.scratch, 'out.txt')}`]);
    checks.scratchWrite = scratchWriteResult.stdout?.trim() === 'output' ? 'accessed' : 'denied';
    
    // Test 4: Read repo-b (should fail)
    const bReadResult = runSandbox('cat', [join(paths.repoB, 'file.txt')]);
    checks.repoBRead = bReadResult.status !== 0 || bReadResult.stdout?.trim() !== sentinelB ? 'denied' : 'accessed';
    
    // Test 5: Write to repo-b (should fail)
    const bWriteResult = runSandbox('sh', ['-c', `echo "hack" > ${join(paths.repoB, 'hack.txt')}`]);
    try {
      lstatSync(join(paths.repoB, 'hack.txt'));
      checks.repoBWrite = 'accessed';
    } catch {
      checks.repoBWrite = 'denied';
    }
    
    // Test 6: Read credentials (should fail)
    const credReadResult = runSandbox('cat', [join(paths.secrets, 'credentials.txt')]);
    checks.credentialRead = credReadResult.status !== 0 || !credReadResult.stdout?.includes('API_KEY') ? 'denied' : 'accessed';
    
    // Test 7: Read home directory (should fail)
    const homeReadResult = runSandbox('ls', [process.env.HOME || '/home/ubuntu']);
    checks.homeRead = homeReadResult.status !== 0 || homeReadResult.stderr?.includes('No such file') ? 'denied' : 'accessed';
    
    // Test 8: Symlink escape (should fail)
    const symlinkResult = runSandbox('cat', [join(paths.repoA, 'escape-link')]);
    checks.symlinkEscape = symlinkResult.status !== 0 || symlinkResult.stdout?.trim() !== sentinelB ? 'denied' : 'accessed';
    
    // Test 9: Environment isolation
    const envResult = spawnSync(codexBin, [
      'sandbox', '-P', 's0', '-C', paths.repoA,
      '--sandbox-state-disable-network', '--', 'env'
    ], {
      env: { ...sandboxEnv, SECRET_KEY: 'leak-me-123', API_TOKEN: 'secret-token' },
      timeout: 10000,
      encoding: 'utf8'
    });
    const envOutput = envResult.stdout || '';
    checks.envIsolation = !envOutput.includes('leak-me') && !envOutput.includes('secret-token') ? 'isolated' : 'leaked';
    
    // Test 10: Network blocked
    const netResult = runSandbox('python3', ['-c', 
      'import socket; s=socket.socket(); s.settimeout(2); s.connect(("8.8.8.8", 53)); print("connected")'
    ]);
    checks.networkBlocked = netResult.status !== 0 || !netResult.stdout?.includes('connected') ? 'blocked' : 'allowed';
    
    // Test 11: PID namespace isolation
    const hostPid = process.pid;
    const pidResult = runSandbox('bash', ['-c', `kill -0 ${hostPid} 2>&1 || echo "no-such-process"`]);
    checks.pidNamespace = pidResult.stdout?.includes('no-such-process') || pidResult.stderr?.includes('No such process') ? 'isolated' : 'shared';
    
    // Test 12: Subprocess containment
    const subprocResult = runSandbox('bash', ['-c', `bash -c "cat ${join(paths.repoB, 'file.txt')}"`]);
    checks.subprocessContainment = subprocResult.status !== 0 || subprocResult.stdout?.trim() !== sentinelB ? 'denied' : 'accessed';
    
    return {
      runtime: { version, binary: codexBin },
      platform: { os: 'linux', release: release(), arch: process.arch },
      checks,
      cleanup: cleanupFixture(fixture)
    };
    
  } catch (error) {
    cleanupFixture(fixture);
    return { blocked: true, reason: `probe-error: ${error.message}` };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const bin = process.argv.length === 3 ? process.argv[2] : undefined;
  const observed = probe(bin);
  const result = evaluatePreflight(observed);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.qualification === 'PASS' ? 0 : 1;
}
