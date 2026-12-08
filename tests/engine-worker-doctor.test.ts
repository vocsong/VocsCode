import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildEngineWorker } from '../scripts/build-engine-worker.mjs';
import { runWorker } from '../src/engine-worker/host';
import { parseCommand, serializeFrame, type Start } from '../src/engine-worker/protocol';
import { stage } from './fixtures/engine-doctor/stage.mjs';

let outDir: string;
beforeAll(async () => {
  await mkdir('dist', { recursive: true });
  outDir = await mkdtemp(path.resolve('dist/doctor-test-'));
  // The same build that ships in the engine package.
  await buildEngineWorker(outDir, { logLevel: 'silent' });
}, 30_000);
afterAll(async () => { if (outDir) await rm(outDir, { recursive: true, force: true, maxRetries: 5 }); });

type Audit = { args?: string[]; env?: string[]; cwd?: string; pid?: number; method?: string; unexpectedStdin?: boolean };
const command = (cwd: string, routes: unknown[]) => ({ v: 1, type: 'doctor', cwd, routes });
const start = (dir: string): Start => ({
  v: 1, type: 'start', session: { id: 'bot', kind: 'bot', workspace: null, permission_mode: 'ask' },
  harness: { id: 'pi', runtime: 'sdk', model: { provider: 'offline', model: 'fixture' }, sdk: dir, profile: dir },
  paths: { resources: dir, state: dir }, native_ref: null,
});

it.each(['after start', 'with a second line in the same chunk'])('refuses doctor %s', async (when) => {
  const dir = process.cwd();
  const doctor = command(dir, []);
  const lines = when === 'after start' ? [start(dir), doctor] : [doctor, { v: 1, type: 'stop' }];
  const input = Readable.from([Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')]);
  const output: unknown[] = [];
  const noop = async () => undefined;
  const code = await runWorker(input, (line) => output.push(JSON.parse(line) as unknown), () => ({
    adapter: { id: 'pi', busy: false, start: noop, send: noop, interrupt: noop, setModel: noop,
      setEffort: noop, setPermissionMode: noop, dispose: noop }, harnessVersion: null,
  }));
  expect(code).toBe(1);
  expect(output.at(-1)).toEqual({ v: 1, type: 'fatal', code: 'INVALID_MESSAGE', message: 'Doctor must be the only command' });
  expect(output).not.toContainEqual(expect.objectContaining({ type: 'doctor.result' }));
});

it('scrubs provider variables on the bundled Pi start path before touching its offline profile', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vocs-doctor-start-'));
  try {
    // A directory with this name triggers offline refusal by stat only; there is no credential file.
    const marker = path.join(dir, 'auth.json');
    await mkdir(marker);
    const trace = path.join(dir, 'trace.json');
    const preload = path.join(dir, 'audit.cjs');
    const watch = ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'VOCS_FIXTURE_AMBIENT'];
    await writeFile(preload, `
      const fs = require('node:fs');
      const { syncBuiltinESMExports } = require('node:module');
      const original = fs.lstatSync;
      fs.lstatSync = function(file, ...args) {
        if (file === ${JSON.stringify(marker)}) {
          fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(Object.keys(process.env).filter(k => ${JSON.stringify(watch)}.includes(k))));
        }
        return original.call(this, file, ...args);
      };
      syncBuiltinESMExports();
    `);
    const result = spawnSync(process.execPath, ['--require', preload, path.join(outDir, 'worker.mjs')], {
      cwd: dir, input: JSON.stringify(start(dir)) + '\n', encoding: 'utf8', timeout: 10_000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, ...Object.fromEntries(watch.map((name) => [name, 'synthetic-env-value'])) },
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ v: 1, type: 'fatal', code: 'ADAPTER_START_FAILED',
      message: 'Offline Pi requires a fresh profile without an auth store.' });
    expect(await readFile(trace, 'utf8')).toBe('[]');
    expect(result.stderr).toBe('');
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

async function exercise(claude: string, agy: string, make: (f: { cwd: string; claude: string; agy: string }) => unknown,
  overrides: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vocs-doctor-test-'));
  try {
    const cwd = path.join(dir, 'probe cwd');
    await mkdir(cwd);
    const env = { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, SystemRoot: process.env.SystemRoot,
      PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32') : '/usr/bin:/bin', ...overrides };
    const binaries = await stage(dir, claude, agy);
    const input = JSON.stringify(make({ cwd, ...binaries })) + '\n';
    const start = performance.now();
    const worker = spawn(process.execPath, [path.join(outDir, 'worker.mjs')], { cwd: dir, env, windowsHide: true });
    let stdout = '', stderr = '';
    worker.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    worker.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    worker.stdin.on('error', () => undefined);
    const exited = new Promise<number | null>((resolve, reject) => {
      worker.on('error', reject).once('close', resolve);
    });
    const timer = setTimeout(() => worker.kill(), 22_000);
    let code;
    try {
      worker.stdin.end(input);
      code = await exited;
    } finally { clearTimeout(timer); }
    const elapsed = performance.now() - start;
    async function audit(route: string): Promise<Audit[]> {
      const raw = await readFile(path.join(dir, `${route}.jsonl`), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Audit);
    }
    const logs = { claude: await audit('claude'), agy: await audit('agy') };
    for (const row of [...logs.claude, ...logs.agy]) {
      if (row.cwd) expect(row.cwd).toBe(cwd);
      expect(row.unexpectedStdin).toBeUndefined();
    }
    const hung = claude.endsWith('hang') ? logs.claude.at(-1) : agy === 'hang' ? logs.agy[0] : undefined;
    if (hung) {
      const { pid } = hung;
      if (!pid) throw new Error('The hanging fake did not record its process ID');
      const gone = async () => {
        const until = performance.now() + 1_000;
        do {
          try { process.kill(pid, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
            throw error;
          }
          await delay(25);
        } while (performance.now() < until);
        return false;
      };
      expect(await gone(), 'the timed-out CLI is still alive').toBe(true);
    }
    const output = stdout + stderr;
    expect(output).not.toContain(dir);
    expect(output).not.toContain('doctor-account@example.invalid');
    expect(output).not.toContain('doctor-fixture-account-id');
    for (const value of Object.values(overrides)) if (value) expect(output).not.toContain(value);
    expect(stderr).toBe('');
    expect(stdout.split('\n')).toEqual([expect.any(String), '']);
    return { reply: JSON.parse(stdout) as { v: unknown; type: unknown; routes: unknown[] }, code, elapsed, logs };
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

it('verifies the clean Claude subscription with only two status commands', async () => {
  const { reply, code, logs } = await exercise('subscription', 'signed-out', (f) => command(f.cwd, [{ route: 'claude-code', binary: f.claude }]));
  expect(code).toBe(0);
  expect(reply).toEqual({ v: 1, type: 'doctor.result', routes: [
    { route: 'claude-code', status: 'route_verified', auth: 'subscription', version: '2.1.322 (Claude Code)', detail: null },
  ] });
  expect(logs.claude.map((row) => row.args)).toEqual([['--version'], ['auth', 'status', '--json']]);
  expect(logs.agy).toEqual([]);
});

it('uses the revision 4 doctor wire shapes', () => {
  const request = String.raw`{"v":1,"type":"doctor","cwd":"C:\\state\\probe","routes":[{"route":"claude-code","binary":"C:\\tools\\claude.exe"},{"route":"antigravity","binary":"C:\\tools\\agy.exe"}]}`;
  expect(JSON.stringify(parseCommand(request))).toBe(request);
  expect(serializeFrame({ type: 'doctor.result', routes: [
    { route: 'claude-code', status: 'route_verified', auth: 'subscription', version: '2.1.322', detail: null },
    { route: 'antigravity', status: 'sign_in_needed', auth: null, version: null, detail: 'Sign in with the official Antigravity CLI, then check again.' },
  ] })).toBe('{"v":1,"type":"doctor.result","routes":[{"route":"claude-code","status":"route_verified","auth":"subscription","version":"2.1.322","detail":null},{"route":"antigravity","status":"sign_in_needed","auth":null,"version":null,"detail":"Sign in with the official Antigravity CLI, then check again."}]}\n');
});

it.concurrent.each([
  ['ANTHROPIC_API_KEY', 'fake-doctor-anthropic-key-value'],
  ['ANTHROPIC_BASE_URL', 'https://fake-doctor-proxy.invalid'],
])('refuses Claude subscription provenance with %s without exposing its value', async (name, value) => {
  const { reply, code, logs } = await exercise('subscription', 'signed-out', (f) => command(f.cwd, [{ route: 'claude-code', binary: f.claude }]), { [name]: value });
  expect(code).toBe(0);
  expect(reply.routes).toEqual([expect.objectContaining({ route: 'claude-code', status: 'route_mismatch', auth: 'subscription', detail: expect.stringContaining(name) })]);
  expect(logs.claude.map((row) => row.args)).toEqual([['--version'], ['auth', 'status', '--json']]);
  expect(logs.claude.every((row) => row.env?.includes(name))).toBe(true);
  expect(logs.agy).toEqual([]);
});

it.concurrent.each([
  { scenario: 'api-key', status: 'route_mismatch', auth: 'api_key', login: true },
  { scenario: 'other', status: 'route_mismatch', auth: 'other', login: true },
  { scenario: 'signed-out', status: 'sign_in_needed', auth: null, login: true },
  { scenario: 'garbage', status: 'unknown', auth: null, login: true, reason: 'could not be verified' },
  { scenario: 'truncated', status: 'unknown', auth: null, login: true, reason: 'capture limit' },
  { scenario: 'incompatible', status: 'incompatible', auth: null, login: false },
  { scenario: 'private-version', status: 'route_verified', auth: 'subscription', login: true, version: null },
  { scenario: 'preview-version', status: 'route_verified', auth: 'subscription', login: true, version: 'Claude Code nightly build r-next (preview)' },
  { scenario: 'long-version', status: 'route_verified', auth: 'subscription', login: true, version: 'v' + 'é'.repeat(127) },
  { scenario: 'version-hang', status: 'unknown', auth: null, login: false, reason: 'timed out' },
  { scenario: 'hang', status: 'unknown', auth: null, login: true, reason: 'timed out' },
])('maps Claude $scenario to $status', async ({ scenario, status, auth, login, reason, version = login ? '2.1.322 (Claude Code)' : null }) => {
  const { reply, code, logs, elapsed } = await exercise(scenario, 'signed-out', (f) => command(f.cwd, [{ route: 'claude-code', binary: f.claude }]));
  expect(code).toBe(0);
  expect(reply.routes).toEqual([expect.objectContaining({ route: 'claude-code', status, auth, version,
    ...(reason ? { detail: expect.stringContaining(reason) } : {}) })]);
  expect(logs.claude.map((row) => row.args)).toEqual(login ? [['--version'], ['auth', 'status', '--json']] : [['--version']]);
  expect(logs.agy).toEqual([]);
  expect(elapsed).toBeLessThan(10_000);
}, 24_000);

it('reports missing for an absent, null, or non-file binary without PATH fallback', async () => {
  const { reply, code, logs } = await exercise('subscription', 'subscription', (f) => command(f.cwd, [
    { route: 'claude-code', binary: f.claude + '-absent' }, { route: 'claude-code', binary: null }, { route: 'claude-code', binary: f.cwd },
  ]));
  expect(code).toBe(0);
  expect(reply.routes).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ status: 'missing', auth: null, version: null })));
  expect(logs).toEqual({ claude: [], agy: [] });
});

it('reports a missing Antigravity binary before the account probe', async () => {
  const { reply, code, logs } = await exercise('subscription', 'signed-in', (f) => command(f.cwd, [
    { route: 'antigravity', binary: path.join(f.cwd, 'absent') },
  ]));
  expect(code).toBe(0);
  expect(reply.routes).toEqual([expect.objectContaining({ route: 'antigravity', status: 'missing' })]);
  expect(logs).toEqual({ claude: [], agy: [] });
});

it.runIf(process.platform === 'win32')('reports an absent .cmd as missing, not a failed version command', async () => {
  const { reply, code, logs } = await exercise('subscription', 'signed-in', (f) => command(f.cwd, [
    { route: 'claude-code', binary: path.join(f.cwd, 'absent.cmd') },
  ]));
  expect(code).toBe(0);
  expect(reply.routes).toEqual([expect.objectContaining({ route: 'claude-code', status: 'missing' })]);
  expect(logs).toEqual({ claude: [], agy: [] });
});

it.concurrent.each([
  { scenario: 'signed-in', status: 'route_verified', auth: 'other' },
  { scenario: 'signed-out', status: 'sign_in_needed', auth: null },
  { scenario: 'network-error', status: 'unknown', auth: null },
  { scenario: 'hang', status: 'unknown', auth: null },
])('checks Antigravity $scenario with initialize/list only and no API-key overrides', async ({ scenario, status, auth }) => {
  const { reply, code, logs, elapsed } = await exercise('subscription', scenario, (f) => command(f.cwd, [
    { route: 'antigravity', binary: f.agy }, { route: 'claude-code', binary: f.claude },
  ]), { GEMINI_API_KEY: 'fake-doctor-gemini-key-value' });
  expect(code).toBe(0);
  expect(reply.routes).toEqual([
    expect.objectContaining({ route: 'antigravity', status, auth, version: null,
      ...(auth ? { detail: expect.stringContaining('saved sign-in with API-key overrides removed') } : {}) }),
    expect.objectContaining({ route: 'claude-code', status: 'route_verified' }),
  ]);
  expect(logs.claude.map((row) => row.args)).toEqual([['--version'], ['auth', 'status', '--json']]);
  expect(logs.agy).toEqual([
    expect.objectContaining({ args: ['--settings', expect.any(String), 'acp'], env: expect.not.arrayContaining(['GEMINI_API_KEY']) }),
    { method: 'initialize' }, { method: 'session/list' },
  ]);
  expect(elapsed).toBeLessThan(19_500);
}, 24_000);

it.concurrent.each([
  ['unknown envelope key', (cwd: string) => ({ ...command(cwd, []), extra: true })],
  ['unknown route key', (cwd: string) => command(cwd, [{ route: 'claude-code', binary: null, extra: true }])],
  ['unknown route', (cwd: string) => command(cwd, [{ route: 'pi', binary: null }])],
  ['too many routes', (cwd: string) => command(cwd, Array.from({ length: 9 }, () => ({ route: 'antigravity', binary: null })))],
  ['relative cwd', () => command('relative', [])],
  ['non-native absolute cwd', () => command(process.platform === 'win32' ? '/probe' : 'C:\\probe', [])],
  ['relative binary', (cwd: string) => command(cwd, [{ route: 'claude-code', binary: 'fake-cli' }])],
  ['missing binary field', (cwd: string) => command(cwd, [{ route: 'claude-code' }])],
] as const)('rejects %s before launching a CLI', async (_label, make) => {
  const { reply, code, logs } = await exercise('subscription', 'signed-in', (f) => make(f.cwd));
  expect(code).toBe(1);
  expect(reply).toMatchObject({ v: 1, type: 'fatal', code: 'INVALID_MESSAGE' });
  expect(logs).toEqual({ claude: [], agy: [] });
});

it('exits non-zero when the event loop drains before the worker settles', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vocs-worker-drain-'));
  try {
    // An input that never ends and holds no handle: nothing keeps the process alive.
    // `beforeExit` fires only when the loop drains, so the marker shows the worker loaded and waited.
    const preload = path.join(dir, 'stdin.cjs');
    const marker = path.join(dir, 'drained');
    await writeFile(preload, `
      const { Readable } = require('node:stream');
      Object.defineProperty(process, 'stdin', { value: new Readable({ read() {} }) });
      process.once('beforeExit', () => require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.exitCode)));
    `);
    const result = spawnSync(process.execPath, ['--require', preload, path.join(outDir, 'worker.mjs')],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(await readFile(marker, 'utf8')).toBe('1');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);

it.each([
  ['a top-level await', 'await Promise.resolve();'],
  ['a block-scoped await using', '{ await using handle = { async [Symbol.asyncDispose]() {} }; void handle; }'],
])('refuses to build a worker entry with %s', async (_label, source) => {
  const dir = await mkdtemp(path.resolve('dist/doctor-guard-'));
  try {
    const entry = path.join(dir, 'entry.mjs');
    await writeFile(entry, `${source}
export {};
`);
    await expect(buildEngineWorker(path.join(dir, 'out'), { logLevel: 'silent', entry })).rejects.toThrow('must not use top-level await');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);
