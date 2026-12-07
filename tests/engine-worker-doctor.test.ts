import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseCommand, serializeFrame } from '../src/engine-worker/protocol';
import { stage } from './fixtures/engine-doctor/stage.mjs';

let outDir: string;
beforeAll(async () => {
  await mkdir('dist', { recursive: true });
  outDir = await mkdtemp(path.resolve('dist/doctor-test-'));
  await build({ configFile: false, publicDir: false, logLevel: 'silent', build: {
    ssr: 'src/engine-worker/index.ts', target: 'node22', outDir,
    rollupOptions: { output: { entryFileNames: 'worker.mjs', inlineDynamicImports: true } },
  } });
}, 20_000);
afterAll(async () => { if (outDir) await rm(outDir, { recursive: true, force: true, maxRetries: 5 }); });

type Audit = { args?: string[]; env?: string[]; cwd?: string; pid?: number; method?: string; unexpectedStdin?: boolean };
const command = (cwd: string, routes: unknown[]) => ({ v: 1, type: 'doctor', cwd, routes });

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
    { route: 'claude-code', status: 'route_verified', auth: 'subscription', version: '2.1.322', detail: null },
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
  { scenario: 'private-version', status: 'unknown', auth: null, login: false, reason: 'unrecognised version' },
  { scenario: 'version-hang', status: 'unknown', auth: null, login: false, reason: 'timed out' },
  { scenario: 'hang', status: 'unknown', auth: null, login: true, reason: 'timed out' },
])('maps Claude $scenario to $status', async ({ scenario, status, auth, login, reason }) => {
  const { reply, code, logs, elapsed } = await exercise(scenario, 'signed-out', (f) => command(f.cwd, [{ route: 'claude-code', binary: f.claude }]));
  expect(code).toBe(0);
  expect(reply.routes).toEqual([expect.objectContaining({ route: 'claude-code', status, auth, version: login ? '2.1.322' : null,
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
  ['relative binary', (cwd: string) => command(cwd, [{ route: 'claude-code', binary: 'fake-cli' }])],
  ['missing binary field', (cwd: string) => command(cwd, [{ route: 'claude-code' }])],
] as const)('rejects %s before launching a CLI', async (_label, make) => {
  const { reply, code, logs } = await exercise('subscription', 'signed-in', (f) => make(f.cwd));
  expect(code).toBe(1);
  expect(reply).toMatchObject({ v: 1, type: 'fatal', code: 'INVALID_MESSAGE' });
  expect(logs).toEqual({ claude: [], agy: [] });
});
