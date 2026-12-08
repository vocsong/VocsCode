/**
 * Clean-host smoke of a built Vocs Engine package (ENG-01 and ENG-08):
 * node scripts/engine-smoke.mjs <package-dir> [--keep]
 * Verifies the package checksums, installs a copy outside the checkout, and runs the packaged
 * binary with an explicit, minimal environment and a disposable home that holds a fake Vocs Code
 * desktop profile: --version, init, serve, info, doctor (which launches the packaged worker for two
 * unconfigured provider routes), a Bot Session create and get, stop. It also checks that the engine
 * refuses state inside the desktop profile, that the grant token never reaches stderr or serve's
 * stdout, and that nothing under the disposable home changes. Prints one JSON report and exits
 * non-zero if any case fails. The smoke root defaults to %LOCALAPPDATA% on Windows and the OS temp
 * directory on Linux; set VOCS_ENGINE_SMOKE_ROOT to override it. No network, provider or sign-in.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
let keep = args.includes('--keep');
const positional = args.filter((arg) => arg !== '--keep');
if (positional.length !== 1) {
  console.error('Usage: node scripts/engine-smoke.mjs <package-dir> [--keep]');
  process.exit(2);
}
if ((process.platform !== 'win32' && process.platform !== 'linux') || process.arch !== 'x64') {
  console.error(`The engine package is supported only on Windows and Linux x64, not ${process.platform}-${process.arch}.`);
  process.exit(2);
}
const windows = process.platform === 'win32';
const packageDir = resolve(positional[0]);
const cases = [];
const record = (id, name, ok, detail) => cases.push({ id, name, ok: Boolean(ok), detail });

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function tree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const key = relative(dir, path).split(sep).join('/');
      if (entry.isDirectory()) {
        out[key + '/'] = '';
        walk(path);
      } else {
        out[key] = sha256(path);
      }
    }
  };
  walk(dir);
  return out;
}

function changedKeys(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((key) => a[key] !== b[key]);
}

// 1. The package's own checksums.
const sums = readFileSync(join(packageDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
const bad = sums.filter((line) => {
  const [hash, path] = line.split(/ {2}/);
  return !existsSync(join(packageDir, path)) || sha256(join(packageDir, path)) !== hash;
});
record('ENG-01', 'package checksums match SHA256SUMS', bad.length === 0, bad.length ? `mismatched: ${bad.join(', ')}` : `${sums.length} files`);
const manifest = JSON.parse(readFileSync(join(packageDir, 'manifest.json'), 'utf8'));

// 2. A fresh install and disposable home outside the checkout.
const base = process.env.VOCS_ENGINE_SMOKE_ROOT
  ? resolve(process.env.VOCS_ENGINE_SMOKE_ROOT)
  : windows ? process.env.LOCALAPPDATA : tmpdir();
const root = join(base, `vocs-engine-smoke-${randomBytes(8).toString('hex')}`);
const fromRepo = relative(repo, root);
if (!fromRepo.startsWith('..') && !isAbsolute(fromRepo)) {
  console.error('The smoke root must be outside the checkout.');
  process.exit(2);
}
const install = join(root, 'install');
const home = join(root, 'home');
const appData = windows ? join(home, 'AppData', 'Roaming') : join(home, '.config');
const desktop = join(appData, 'Vocs Code');
const state = join(root, 'state');
const workspace = join(root, 'workspace');
const temp = join(root, 'tmp');
mkdirSync(root, { recursive: true });
cpSync(packageDir, install, { recursive: true });
for (const dir of [home, workspace, temp, join(desktop, 'sessions', 's_desktop'), join(root, 'pi-profile'), join(root, 'no-sdk')]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(desktop, 'settings.json'), '{"theme":"zen"}');
writeFileSync(join(desktop, 'sessions', 's_desktop', 'meta.json'), '{"id":"s_desktop","title":"Legacy desktop session"}');
const homeBefore = tree(home);

const exe = join(install, 'bin', windows ? 'vocs-engine.exe' : 'vocs-engine');
const env = {
  PATH: windows ? [dirname(process.execPath), join(process.env.SystemRoot, 'System32')].join(';') : dirname(process.execPath),
  HOME: home,
  TEMP: temp,
  TMP: temp,
  TMPDIR: temp,
  ...(windows
    ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: join(home, 'AppData', 'Local') }
    : { XDG_CONFIG_HOME: appData }),
};
let token;
// Every command's stderr, kept so the token case, recorded last, can check all of them, including
// commands run before the token existed and retried ones.
const stderrs = [];
const leaked = (text) => Boolean(token && text.includes(token));
function engine(commandArgs, expected = 0) {
  const result = spawnSync(exe, commandArgs, { env, encoding: 'utf8', timeout: 90_000, windowsHide: true });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  stderrs.push(stderr);
  let json = null;
  try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { /* json stays null and the case fails */ }
  // init prints the token it issues on stdout, its one intended place; it must not reach stderr.
  const own = typeof json?.token === 'string' ? json.token : token;
  const stderrLeak = Boolean(own && stderr.includes(own));
  const ok = result.status === expected && json !== null && !stderrLeak;
  return { code: result.status, json, stdout, stderr: stderrLeak ? '[stderr withheld: it contains the grant token]' : stderr, ok };
}

let serve;
let serveOut = '';
let serveErr = '';
let serveClosed = false;
// Resolves on 'close', after the exit and the end of serve's stdout and stderr, or 'timeout'.
const closed = (ms = 30_000) => new Promise((done) => {
  if (!serve || serveClosed) return done(serve?.exitCode ?? 'gone');
  const timer = setTimeout(() => done('timeout'), ms);
  serve.once('close', (code) => { clearTimeout(timer); done(code); });
});
try {
  // ENG-01: the packaged binary runs with the documented dependencies only.
  const version = engine(['--version']);
  record('ENG-01', 'vocs-engine --version', version.ok && version.json?.engine_version === manifest.version, version.json ?? version.stderr.trim());

  const init = engine(['init', '--state', state, '--workspace', workspace]);
  token = typeof init.json?.token === 'string' ? init.json.token : undefined;
  const grant = join(root, 'grant.json');
  writeFileSync(grant, init.stdout);
  record('ENG-01', 'init issues one owner grant', init.ok && token, init.ok ? 'grant written' : init.stderr.trim());

  // Two provider routes with no executable: doctor must launch the packaged worker, which answers
  // `missing` for each. A worker that cannot load from the package answers `unknown` instead.
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({
    worker: {
      program: process.execPath,
      args: [join(install, 'worker', 'worker.mjs')],
      // The worker's home is the disposable one too, so anything it writes there is caught below.
      env: {
        PATH: env.PATH, HOME: home, ...(windows ? { SystemRoot: env.SystemRoot, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: env.LOCALAPPDATA } : { XDG_CONFIG_HOME: appData }),
        TEMP: '{session_state}', TMP: '{session_state}', TMPDIR: '{session_state}', PI_OFFLINE: '1', PI_TELEMETRY: '0',
      },
    },
    harness: { id: 'pi', runtime: 'sdk', model: { provider: 'vocs-offline', model: 'scripted' }, sdk: join(root, 'no-sdk'), profile: join(root, 'pi-profile') },
    resources: join(install, 'resources'),
    limits: { max_workers: 1 },
    readiness: [{ route: 'claude-code', binary: null }, { route: 'antigravity', binary: null }],
  }));
  serve = spawn(exe, ['serve', '--state', state, '--config', config], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  serve.once('close', () => { serveClosed = true; });
  serve.on('error', (error) => { serveErr += `\n[spawn error: ${error.message}]`; });
  serve.stdout.on('data', (chunk) => { serveOut += chunk; });
  serve.stderr.on('data', (chunk) => { serveErr += chunk; });

  const client = (commandArgs, expected = 0) => engine([...commandArgs, '--state', state, '--grant-file', grant], expected);
  let info;
  for (let i = 0; i < 100; i += 1) {
    info = client(['info']);
    if (info.ok) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  record('ENG-01', 'serve answers engine.info', info.ok && info.json?.outcome === 'info' && info.json?.engine_version === manifest.version, info.json ?? info.stderr.trim());

  const doctor = client(['doctor']);
  const checks = Object.fromEntries((doctor.json?.checks ?? []).map((check) => [check.name, check.status]));
  const localReady = ['state_directory', 'store', 'worker_program'].every((name) => checks[name] === 'ready');
  record('ENG-01', 'doctor reports the local checks ready', doctor.ok && localReady, checks);
  const routes = ['route.claude-code', 'route.antigravity'];
  record('ENG-01', 'doctor runs the packaged worker for both routes', doctor.ok && doctor.json?.readiness?.state === 'fresh' && routes.every((name) => checks[name] === 'missing'), { readiness: doctor.json?.readiness, routes: routes.map((name) => checks[name]) });

  const created = client(['session', 'create', '--kind', 'bot', '--intent-id', 'smoke-create']);
  const sessionId = created.json?.outcome === 'accepted' ? created.json.session_id : undefined;
  const got = sessionId ? client(['session', 'get', '--session-id', sessionId]) : { ok: false, stderr: 'no session id' };
  record('ENG-01', 'a Bot Session is created and read back', created.ok && got.ok && got.json?.outcome === 'session', sessionId ?? created.stderr.trim());

  const stop = engine(['stop', '--state', state]);
  const exit = await closed();
  if (exit !== 'timeout') serve = undefined;
  record('ENG-01', 'stop ends serve cleanly', stop.ok && exit === 0, { stop: stop.code, serve: exit });

  // ENG-08: legacy desktop data is never a pilot target and is left exactly as it was.
  const inside = engine(['init', '--state', join(desktop, 'engine-state')], 2);
  record('ENG-08', 'state inside the desktop profile is refused', inside.ok && inside.stderr.includes('desktop profile'), inside.stderr.trim());
  const changed = changedKeys(homeBefore, tree(home));
  record('ENG-08', 'the disposable home, including the desktop profile, is unchanged', changed.length === 0, changed.length ? changed : 'unchanged');
} catch (error) {
  record('smoke', 'the smoke ran to completion', false, String(error?.stack ?? error));
} finally {
  if (serve && !serveClosed) {
    // Escalate: a polite kill, then a forced one. A serve that survives both is reported with its
    // PID so it can be ended by hand; the smoke root is then kept rather than deleted under it.
    serve.kill();
    let exit = await closed(10_000);
    if (exit === 'timeout') {
      serve.kill('SIGKILL');
      exit = await closed(10_000);
    }
    record('smoke', 'serve was still running and had to be killed', false, { exit, pid: serve.pid, root });
    if (exit === 'timeout') keep = true;
  }
  // After every command and after serve is gone, so it sees all of serve's output when serve closed.
  // Without a token (init failed) there is nothing to look for, and the case fails.
  const scope = serveClosed
    ? "all of serve's output"
    : serve ? "serve's output captured before it was abandoned" : 'no serve output (serve did not start)';
  // Every source is scanned, so the detail names every place the token was found.
  const found = [
    ...stderrs.flatMap((text, index) => (leaked(text) ? [`stderr of command ${index + 1}`] : [])),
    ...(leaked(serveErr) ? ["serve's stderr"] : []),
    ...(leaked(serveOut) ? ["serve's stdout"] : []),
  ];
  const detail = !token
    ? 'no token was issued, so nothing could be checked'
    : `checked ${stderrs.length} commands' stderr and ${scope}; ${found.length ? `token found in ${found.join(', ')}` : 'token not found'}`;
  record('ENG-01', 'the grant token never reaches stderr or serve output', token && found.length === 0, detail);
  if (!keep) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      record('smoke', 'the smoke root is removed', false, `${root}: ${error.message}`);
    }
  }
}

const ok = cases.every((entry) => entry.ok);
console.log(JSON.stringify({ outcome: ok ? 'pass' : 'fail', package: manifest.name, version: manifest.version, target: manifest.target, commit: manifest.commit, dirty: manifest.dirty, cases }, null, 2));
process.exit(ok ? 0 : 1);
