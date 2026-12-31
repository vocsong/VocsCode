import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { listHarnessModels } from '../src/main/harness/registry';
import { RuntimeResolver } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';
import { LineSplitter } from '../src/main/util/async';
import { resolvePiSdkLaunch, type PiSdkRequest } from '../src/main/pi/sdk-runtime';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
// Point at a packaged app's Resources directory to run the same real-child proof there.
const resources = path.resolve(process.env.VOCS_CODE_PI_SDK_RESOURCES_DIR ?? 'resources');
const worker = path.join(resources, 'pi', 'sdk-worker.mjs');
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(parent = path.resolve('.vocs-code')) {
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(await realpath(parent), 'pi-sdk-test-'));
  tempDirs.push(root);
  const cwd = path.join(root, 'project');
  const home = path.join(root, 'home');
  const profile = path.join(root, 'pi-profile-override');
  await Promise.all([cwd, home, profile].map((dir) => mkdir(dir)));
  const env = {
    // Do not inherit provider credentials, proxy settings, user profiles or Node preloads.
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    TMPDIR: root, TMP: root, TEMP: root,
    PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0',
    VOCS_CODE_PI_NONCE: 'sdk-worker-fixture', VOCS_CODE_PERMISSION_MODE: 'ask',
  };
  return { cwd, profile, env, root, sessionDir: path.join(root, 'sessions') };
}

function capture(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill(), 10_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => { clearTimeout(timeout); resolve({ stdout, stderr, code }); });
  });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const FAKE_KEY = 'sdk-fixture-credential';
const PRIVATE_HEADER = 'sdk-fixture-private-header';
const PROVIDER = 'sdk-loopback';
const MODEL = 'fixture-model';
const MODEL_REF = { model: MODEL, provider: PROVIDER };
const loopbackConfig = (baseUrl: string) => ({
  baseUrl, api: 'openai-completions',
  models: [{ id: MODEL, name: 'Fixture Model', input: ['text'], contextWindow: 65536 }],
});
const manifestCli = () => path.join(packageDir!, 'dist', 'bundle', 'cli.js');
// RuntimeResolver launches an executable path, not `node <entry>`. Use the real npm shim on Windows:
// `node_modules/.bin/pi.cmd` for a local install, `<prefix>/pi.cmd` for the app's `npm install -g --prefix`.
const piBinary = () => {
  if (process.platform !== 'win32') return manifestCli();
  const local = path.resolve(packageDir!, '../../.bin/pi.cmd');
  return existsSync(local) ? local : path.resolve(packageDir!, '../../../pi.cmd');
};
const workerArgs = (request: PiSdkRequest) => [worker, packageDir!, JSON.stringify(request)];

async function configureProfile(f: Fixture, url: string, providers = [PROVIDER]) {
  await writeFile(path.join(f.profile, 'models.json'), JSON.stringify({ providers: {
    [PROVIDER]: { ...loopbackConfig(url), headers: { 'X-Fixture': PRIVATE_HEADER } },
  } }));
  await writeFile(path.join(f.profile, 'auth.json'), JSON.stringify(Object.fromEntries(
    providers.map((p) => [p, { type: 'api_key', key: FAKE_KEY }]),
  )));
}

async function loopbackProvider(f: Fixture, scriptedTool?: (turn: string) => { name: string; args: object } | undefined) {
  let authorized = 0;
  let rejected = 0;
  const systemPrompts: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${FAKE_KEY}` || req.headers['x-fixture'] !== PRIVATE_HEADER) {
      rejected++;
      res.writeHead(401).end();
      return;
    }
    authorized++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    systemPrompts.push(body.messages.filter((m: { role: string }) => m.role === 'system' || m.role === 'developer')
      .map((m: { content: string }) => m.content).join('\n'));
    const last = body.messages.findLast((m: { role: string }) => ['user', 'assistant', 'tool'].includes(m.role));
    const turn = typeof last?.content === 'string' ? last.content : last?.content?.map((part: { text?: string }) => part.text ?? '').join('');
    const call = last?.role === 'user' && typeof turn === 'string' && (scriptedTool?.(turn) ?? (turn.startsWith('write ')
      ? { name: 'write', args: { path: turn.slice(6), content: 'approved fixture write' } }
      : undefined));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    if (call) {
      chunk({ tool_calls: [{ index: 0, id: 'call_write', type: 'function', function: {
        name: call.name, arguments: JSON.stringify(call.args),
      } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ content: 'authenticated ' });
      chunk({ content: 'loopback reply' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback address');
  await configureProfile(f, `http://127.0.0.1:${address.port}/v1`);
  return { counts: () => ({ authorized, rejected }), systemPrompts };
}

// Pi's external JSON protocol is exercised as emitted, without a mock SDK or transport.
type Frame = Record<string, any>;
function rpc(f: { cwd: string; env: NodeJS.ProcessEnv }, command: string, args: string[]) {
  const child = spawn(command, args, { cwd: f.cwd, env: f.env, stdio: 'pipe', windowsHide: true });
  const events: Frame[] = [];
  const badLines: string[] = [];
  let stderr = '';
  let closed = false;
  let nextId = 0;
  const closedPromise = new Promise<number | null>((resolve) => child.once('close', (code) => { closed = true; resolve(code); }));
  child.on('error', (error) => { stderr += error.message; });
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const splitter = new LineSplitter((line) => {
    try { events.push(JSON.parse(line)); } catch { badLines.push(line); }
  });
  child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
  const close = async () => {
    if (closed) return closedPromise;
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try { return await closedPromise; } finally { clearTimeout(timer); }
  };
  cleanups.push(async () => { await close(); });
  const send = (frame: Frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  const wait = async (match: (frame: Frame) => boolean, from = 0) => {
    const timeout = Date.now() + 5_000;
    while (Date.now() < timeout) {
      const found = events.slice(from).find(match);
      if (found) return found;
      if (closed) throw new Error(`Pi exited before replying: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Pi RPC timed out: ${stderr}\nFrame types: ${events.slice(from).map((e) => `${e.type}/${e.method ?? e.assistantMessageEvent?.type ?? ''}`).join(', ')}`);
  };
  const request = async (type: string, fields: Frame = {}) => {
    const id = `r${++nextId}`;
    send({ id, type, ...fields });
    const response = await wait((e) => e.type === 'response' && e.id === id);
    expect(response.success, response.error).toBe(true);
    return response.data;
  };
  return { events, badLines, wait, send, request, close, closed: closedPromise, stderr: () => stderr };
}

test.runIf(Boolean(packageDir))('accepts the independently pinned Pi 1.8.0 installation', async () => {
  const f = await fixture();
  const version = await capture([manifestCli(), '--version'], f);
  expect(version.code, version.stderr).toBe(0);
  expect(version.stdout.trim()).toBe('1.8.0');
  const check = await capture(workerArgs({ mode: 'check' }), f);
  expect(check.code, check.stderr).toBe(0);
  expect(check.stdout).toBe('');
});

test.runIf(Boolean(packageDir))('uses the literal tilde profile override for the main-chat catalog without exposing credentials', async () => {
  const f = await fixture();
  const profile = path.join(f.env.HOME, 'custom-pi');
  await mkdir(profile);
  await configureProfile({ ...f, profile }, 'http://127.0.0.1:1/v1');
  for (const [key, value] of Object.entries({ ...f.env, PI_CODING_AGENT_DIR: '~/custom-pi' })) vi.stubEnv(key, value);
  try {
    const settings = defaultSettings();
    settings.binaries.pi = piBinary();
    const runtime = new RuntimeResolver({ appRoot: f.root, resourcesDir: resources, appRuntimeDir: f.root }, () => settings);
    vi.stubEnv('OPENAI_API_KEY', undefined);
    const getApiKey = vi.fn(async (id: string) => id === 'openai' ? 'unused-app-vault-fixture-key' : undefined);
    const catalog = () => listHarnessModels({ harness: 'pi', piRuntime: 'sdk', settings, runtime, getApiKey });
    expect(await runtime.availability('pi')).toMatchObject({ available: true, version: PI_SDK_COMPATIBLE_VERSION, authenticated: true });
    const result = await catalog();
    expect(getApiKey).not.toHaveBeenCalled();
    expect(result.error).toBeUndefined();
    expect(result.models).toEqual(expect.arrayContaining([expect.objectContaining({ provider: PROVIDER, id: MODEL })]));
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(result)).not.toContain(PRIVATE_HEADER);
    await rm(path.join(profile, 'auth.json'));
    expect((await catalog()).models.some((model) => model.provider === PROVIDER)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.runIf(Boolean(packageDir))('catalog shares the CLI-format profile and excludes even trusted project extensions', async () => {
  const f = await fixture();
  const sentinel = path.join(f.root, 'project-loaded');
  await mkdir(path.join(f.cwd, '.pi', 'extensions'), { recursive: true });
  await writeFile(path.join(f.cwd, '.pi', 'extensions', 'project.ts'), `
    import { writeFileSync } from 'node:fs';
    export default () => writeFileSync(${JSON.stringify(sentinel)}, 'executed');`);
  await writeFile(path.join(f.profile, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  await loopbackProvider(f);
  const output = await capture(workerArgs({ mode: 'catalog' }), f);
  expect(output.code).toBe(0);
  expect(existsSync(sentinel)).toBe(false);
  expect(JSON.parse(output.stdout)).toMatchObject({ models: [{ provider: PROVIDER, id: MODEL, contextWindow: 65536 }] });
  expect(output.stdout).not.toContain(FAKE_KEY);
  expect(output.stdout).not.toContain(PRIVATE_HEADER);
  expect(output.stderr).not.toContain(FAKE_KEY);
  expect(output.stderr).not.toContain(PRIVATE_HEADER);
  const cli = await capture([manifestCli(), '--list-models', '--offline'], f);
  expect(cli.code).toBe(0);
  expect(cli.stdout).toMatch(/sdk-loopback\s+fixture-model/);
  await rm(path.join(f.profile, 'auth.json'));
  const anonymous = await capture(workerArgs({ mode: 'catalog' }), f);
  expect(anonymous.code).toBe(0);
  expect(JSON.parse(anonymous.stdout)).toEqual({ models: [] });
});

test.runIf(Boolean(packageDir))('flushes the SDK catalog and exits even when a global extension keeps a timer alive', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const extensions = path.join(f.profile, 'extensions');
  const loaded = path.join(f.root, 'timer-loaded');
  await mkdir(extensions);
  await writeFile(path.join(extensions, 'timer.ts'), `
    import { writeFileSync } from 'node:fs';
    export default () => {
      writeFileSync(${JSON.stringify(loaded)}, 'loaded');
      setInterval(() => {}, 60_000);
    };
  `);
  const result = await capture(workerArgs({ mode: 'catalog' }), f);
  expect(await readFile(loaded, 'utf8')).toBe('loaded');
  expect(JSON.parse(result.stdout)).toMatchObject({ models: [{ provider: PROVIDER, id: MODEL }] });
  expect(result.code).toBe(0);
});

test.runIf(Boolean(packageDir))('persists a pending Pi credential write before publishing catalog success', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const authPath = path.join(f.profile, 'auth.json');
  const probe = path.join(f.root, 'pending-write.mjs');
  const atPublication = path.join(f.root, 'write-observation.json');
  const provider = 'local-write-fixture';
  const credential = { type: 'api_key', key: 'dummy-local-write-value' };
  await writeFile(probe, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { ModelRuntime } from ${JSON.stringify(pathToFileURL(path.join(packageDir!, 'dist/index.js')).href)};
    import { AuthStorage } from ${JSON.stringify(pathToFileURL(path.join(packageDir!, 'dist/core/auth-storage.js')).href)};
    const authPath = ${JSON.stringify(authPath)};
    const provider = ${JSON.stringify(provider)};
    const credential = ${JSON.stringify(credential)};
    let writeStarted = false;
    const create = ModelRuntime.create;
    ModelRuntime.create = async function (options) {
      const storage = AuthStorage.create(authPath);
      const { promise: started, resolve: markStarted } = Promise.withResolvers();
      // Inject latency only at the public CredentialStore write boundary. Pi still
      // tracks the real login's modification and AuthStorage performs the disk write.
      const credentials = {
        read: storage.read.bind(storage), list: storage.list.bind(storage), delete: storage.delete.bind(storage),
        async modify(id, fn, options) {
          if (id === provider) {
            writeStarted = true;
            markStarted();
            await delay(500);
          }
          return storage.modify(id, fn, options);
        },
      };
      const runtime = await create.call(this, { ...options, credentials });
      runtime.registerNativeProvider({
        id: provider, name: provider, getModels: () => [], getAllModels: () => [],
        auth: { apiKey: { name: 'Dummy', login: async () => credential, resolve: async () => undefined } },
      });
      const getAvailable = runtime.getAvailable.bind(runtime);
      runtime.getAvailable = async (...args) => {
        const models = await getAvailable(...args);
        const login = runtime.login(provider, 'api_key', {
          prompt: async () => { throw new Error('Unexpected interactive prompt'); }, notify: () => {},
        });
        // Wait until Pi has an in-flight write, not until login or the write completes.
        await Promise.race([started, login]);
        return models;
      };
      return runtime;
    };
    // Read the actual disk state at the raw stdout boundary, forwarding bytes unchanged.
    const write = process.stdout.write;
    process.stdout.write = function (chunk, ...args) {
      if (chunk.length) {
        const record = JSON.parse(readFileSync(authPath, 'utf8'))[provider];
        writeFileSync(${JSON.stringify(atPublication)}, JSON.stringify({ writeStarted, record }));
      }
      return write.call(this, chunk, ...args);
    };
  `);
  const result = await capture(['--import', pathToFileURL(probe).href, ...workerArgs({ mode: 'catalog' })], f);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  const lines = result.stdout.split(/\r?\n/);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('');
  expect(JSON.parse(lines[0])).toMatchObject({ models: [{ provider: PROVIDER, id: MODEL }] });
  expect(result.stdout).not.toContain(credential.key);
  expect(JSON.parse(await readFile(atPublication, 'utf8')), 'catalog published before the pending write reached disk')
    .toEqual({ writeStarted: true, record: credential });
  expect(JSON.parse(await readFile(authPath, 'utf8'))[provider]).toEqual(credential);
}, 12_000);

test.runIf(Boolean(packageDir))('loads only llama.cpp in the real catalog and all four built-ins in a session', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const probe = path.join(f.root, 'observe-loader.mjs');
  const preload = ['--import', pathToFileURL(probe).href];
  const observed = path.join(f.root, 'built-ins.json');
  await writeFile(probe, `
    import { writeFileSync } from 'node:fs';
    import { DefaultResourceLoader } from ${JSON.stringify(pathToFileURL(path.join(packageDir!, 'dist/index.js')).href)};
    const getExtensions = DefaultResourceLoader.prototype.getExtensions;
    DefaultResourceLoader.prototype.getExtensions = function () {
      const result = getExtensions.call(this);
      writeFileSync(${JSON.stringify(observed)}, JSON.stringify(result.extensions.map(({ path }) => path)
        .filter((path) => path.startsWith('builtin:')).sort()));
      return result;
    };
  `);
  const catalog = await capture([...preload, ...workerArgs({ mode: 'catalog' })], f);
  expect(catalog.code, catalog.stderr).toBe(0);
  expect(JSON.parse(catalog.stdout)).toMatchObject({ models: [{ provider: PROVIDER, id: MODEL }] });
  expect(JSON.parse(await readFile(observed, 'utf8'))).toEqual(['builtin:llama.cpp']);
  await rm(observed);
  const child = rpc(f, process.execPath, [...preload, ...workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF })]);
  await child.request('get_state');
  expect(JSON.parse(await readFile(observed, 'utf8'))).toEqual(['builtin:codemode', 'builtin:llama.cpp', 'builtin:mcp', 'builtin:tool-search']);
  expect(child.badLines).toEqual([]);
  expect(await child.close()).toBe(0);
});

test.runIf(Boolean(packageDir))('keeps real package-install subprocess output out of SDK JSONL', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const name = 'pi-local-package-fixture';
  const local = path.join(f.root, name);
  const installer = path.join(f.root, 'local-installer.mjs');
  await mkdir(local);
  await writeFile(path.join(local, 'package.json'), JSON.stringify({ name, version: '1.0.0', pi: { extensions: ['./extension.ts'] } }));
  await writeFile(path.join(local, 'extension.ts'), `export default (pi) => pi.registerCommand('local-package-fixture', { handler: async () => {} });`);
  // The real Pi package manager launches its configured installer. The fixture installer
  // only copies the disposable local package, with no registry or lifecycle scripts.
  await writeFile(installer, `
    import { cpSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    if (args[0] !== 'install' || args[1] !== ${JSON.stringify(`${name}@1.0.0`)} || !args.includes('--prefix')) process.exit(1);
    cpSync(${JSON.stringify(local)}, join(args[args.indexOf('--prefix') + 1], 'node_modules', ${JSON.stringify(name)}), { recursive: true });
    process.stdout.write('package installer fixture output\\n');
  `);
  await writeFile(path.join(f.profile, 'settings.json'), JSON.stringify({ packages: [`npm:${name}@1.0.0`], npmCommand: [process.execPath, installer] }));
  const child = rpc({ ...f, env: { ...f.env, PI_OFFLINE: undefined } }, process.execPath,
    workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF }));
  const { commands } = await child.request('get_commands');
  expect(commands).toContainEqual(expect.objectContaining({ name: 'local-package-fixture' }));
  expect(await child.close()).toBe(0);
  expect(child.badLines).toEqual([]);
});

const bundledWatcher = path.resolve('node_modules', 'vstack', 'skills', 'vfeature', 'pi', 'builder-wake.ts');

test.runIf(Boolean(packageDir))('starts with the profile copy of the builder watcher when the bundled one duplicates it', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  // vstack's installer puts this exact file in the Pi profile; Pi reports each shared tool as a conflict.
  await mkdir(path.join(f.profile, 'extensions'), { recursive: true });
  await copyFile(bundledWatcher, path.join(f.profile, 'extensions', 'builder-wake.ts'));
  const child = rpc(f, process.execPath, workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF, extensionPaths: [bundledWatcher] }));
  await child.request('get_state');
  expect(child.stderr()).not.toContain('could not load');
  expect(await child.close()).toBe(0);
});

test.runIf(Boolean(packageDir))('still refuses to start when two watchers remain after the bundled one yields', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  await mkdir(path.join(f.profile, 'extensions'), { recursive: true });
  await copyFile(bundledWatcher, path.join(f.profile, 'extensions', 'builder-wake.ts'));
  await copyFile(bundledWatcher, path.join(f.profile, 'extensions', 'another-watcher.ts'));
  const result = await capture(workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF, extensionPaths: [bundledWatcher] }), f);
  expect(result.code).toBe(1);
  expect(result.stderr.trimEnd().split(/\r?\n/).at(-1)).toMatch(/^A Pi extension could not load\./);
});

test.runIf(Boolean(packageDir))('does not yield the bundled watcher to a profile extension with only half of it', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  await mkdir(path.join(f.profile, 'extensions'), { recursive: true });
  await writeFile(path.join(f.profile, 'extensions', 'watch-only.ts'),
    "export default function (pi) { pi.registerTool({ name: 'builder_watch', label: 'Watch', description: 'Watch', parameters: { type: 'object', properties: {} }, execute: () => ({ content: [], details: {} }) }); }\n");
  const result = await capture(workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF, extensionPaths: [bundledWatcher] }), f);
  expect(result.code).toBe(1);
  expect(result.stderr.trimEnd().split(/\r?\n/).at(-1)).toMatch(/^A Pi extension could not load\./);
});

test.runIf(Boolean(packageDir))('still refuses to start on any other extension tool conflict', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const tool = "export default function (pi) { pi.registerTool({ name: 'dup_fixture', label: 'Dup', description: 'Dup', parameters: { type: 'object', properties: {} }, execute: () => ({ content: [], details: {} }) }); }\n";
  await mkdir(path.join(f.profile, 'extensions'), { recursive: true });
  await writeFile(path.join(f.profile, 'extensions', 'first.ts'), tool);
  await writeFile(path.join(f.profile, 'extensions', 'second.ts'), tool);
  const result = await capture(workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF, extensionPaths: [bundledWatcher] }), f);
  expect(result.code).toBe(1);
  expect(result.stderr.trimEnd().split(/\r?\n/).at(-1)).toMatch(/^A Pi extension could not load\./);
});

test.runIf(Boolean(packageDir))('shows interactive Pi recovery for /mcp login without starting a model turn', async () => {
  const f = await fixture();
  // No MCP servers or MCP credentials: this exercises help text only.
  const provider = await loopbackProvider(f);
  const child = rpc(f, process.execPath, workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF }));
  await child.request('prompt', { message: '/mcp login' });
  expect(await child.close()).toBe(0);
  const ui = child.events.filter((e) => e.type === 'extension_ui_request' &&
    !(e.method === 'notify' && String(e.message).startsWith('VCODE_PI_READY::')));
  expect(ui).toEqual([
    expect.objectContaining({ method: 'notify', message:
      'Open interactive Pi from your selected Pi SDK installation. Use the same Pi profile and session working directory, and load any extensions that register the server. Run `/mcp login <server>` there, then `/mcp reconnect <server>` here.',
    }),
  ]);
  expect(child.events.some((e) => e.type === 'agent_start')).toBe(false);
  expect(provider.counts()).toEqual({ authorized: 0, rejected: 0 });
});

test.runIf(Boolean(packageDir))('matches CLI RPC built-in commands and sets the same Pi process markers before extensions load', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const version = await capture([manifestCli(), '--version'], f);
  expect(version.code).toBe(0);
  expect(version.stdout.trim()).toBe(PI_SDK_COMPATIBLE_VERSION);
  const extension = path.join(f.root, 'marker.ts');
  const marker = path.join(f.root, 'marker.json');
  await writeFile(path.join(f.profile, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode', '+tool_search'] }));
  await writeFile(extension, `
    import { writeFileSync } from 'node:fs';
    export default (pi) => {
      const markers = [process.env.AI_AGENT ?? null, process.env.PI_CODING_AGENT ?? null];
      pi.on('session_start', () => writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
        markers, activeTools: pi.getActiveTools(),
      })));
    };`);
  const observe = async (args: string[]) => {
    const child = rpc(f, process.execPath, args);
    const { commands } = await child.request('get_commands');
    expect(await child.close()).toBe(0);
    const observed = JSON.parse(await readFile(marker, 'utf8'));
    await rm(marker);
    return { ...observed, llama: commands.find((command: Frame) => command.name === 'llama') };
  };
  const cli = await observe([manifestCli(), '--mode', 'rpc', '--no-session', '--offline',
    '--provider', PROVIDER, '--model', MODEL, '--extension', extension]);
  const sdk = await observe(workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF, extensionPaths: [extension] }));
  expect(cli).toMatchObject({ markers: ['pi', 'true'], llama: { name: 'llama', source: 'extension' },
    activeTools: expect.arrayContaining(['codemode', 'tool_search']) });
  expect(sdk).toEqual(cli);
});

test.runIf(Boolean(packageDir)).each(['cli', 'sdk'] as const)('gates real builtin MCP resource calls, direct and nested, in %s', async (mode) => {
  const f = await fixture();
  const ledger = path.join(f.root, 'resource-reads');
  const server = 'fixture';
  const args = { server, uri: 'fixture://resource' };
  const read = 'read_mcp_resource';
  const provider = await loopbackProvider(f, (turn) => turn === 'nested'
    ? { name: 'codemode', args: { code: `return await tools.${read}(${JSON.stringify(args)});` } }
    : { name: read, args });
  await writeFile(path.join(f.profile, 'mcp.json'), JSON.stringify({ mcpServers: { [server]: {
    command: process.execPath, args: [path.resolve('tests/fixtures/pi-parity-mcp.mjs'), path.join(f.root, 'tool-calls'), ledger], exposure: 'direct',
  } } }));
  await writeFile(path.join(f.profile, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode', '+tool_search'] }));
  const child = rpc(f, process.execPath, mode === 'cli'
    ? [manifestCli(), '--mode', 'rpc', '--offline', '--no-session', '--provider', PROVIDER, '--model', MODEL,
      '--extension', path.join(resources, 'pi', 'vocs-code-approvals.ts')]
    : workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF }));
  const { commands } = await child.request('get_commands');
  expect(commands).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'mcp' })]));
  for (const [message, choice, reads] of [['direct', 'Deny', 0], ['nested', 'Deny', 0], ['nested', 'Allow once', 1]] as const) {
    const from = child.events.length;
    await child.request('prompt', { message });
    const dialog = await child.wait((e) => e.type === 'extension_ui_request' && e.method === 'select', from);
    expect(dialog.title).toContain(`"tool":"${read}"`);
    child.send({ type: 'extension_ui_response', id: dialog.id, value: choice });
    const result = await child.wait((e) => e.type === 'tool_execution_end' && e.toolName === read, from);
    expect(result.isError).toBe(choice === 'Deny');
    if (message === 'nested') expect(result.parentToolCallId).toEqual(expect.any(String));
    await child.wait((e) => e.type === 'agent_settled', from);
    if (reads) expect(await readFile(ledger, 'utf8')).toBe('read\n');
    else expect(existsSync(ledger)).toBe(false);
    expect(child.events.slice(from).filter((e) => e.type === 'extension_ui_request' && e.method === 'select')).toHaveLength(1);
  }
  expect(child.badLines).toEqual([]);
  expect(await child.close()).toBe(0);
  expect(provider.counts()).toEqual({ authorized: 6, rejected: 0 });
}, 25_000);

test.runIf(Boolean(packageDir))('lists and selects a configured built-in llama.cpp model from the same offline profile as CLI RPC', async () => {
  const f = await fixture();
  const url = 'http://127.0.0.1:1';
  const model = {
    provider: 'llama.cpp', id: 'fixture-local-model', name: 'Fixture Local Model', api: 'openai-completions',
    baseUrl: `${url}/v1`, reasoning: false, input: ['text'], contextWindow: 4096, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  // Pi stores previously discovered local models separately from models.json. Restoring that
  // cache proves the real built-in provider registered without probing a server at startup.
  await writeFile(path.join(f.profile, 'models-store.json'), JSON.stringify({ [model.provider]: { models: [model], checkedAt: Date.now() } }));
  await writeFile(path.join(f.profile, 'auth.json'), JSON.stringify({
    [model.provider]: { type: 'api_key', key: FAKE_KEY, env: { LLAMA_BASE_URL: url } },
  }));
  const cli = rpc(f, process.execPath, [manifestCli(), '--mode', 'rpc', '--offline', '--no-session',
    '--provider', model.provider, '--model', model.id]);
  expect(await cli.request('get_available_models')).toMatchObject({ models: [model] });
  expect(await cli.close()).toBe(0);

  const catalog = await capture(workerArgs({ mode: 'catalog' }), f);
  expect(catalog.code).toBe(0);
  const { baseUrl: _, api: __, ...summary } = model;
  expect(JSON.parse(catalog.stdout)).toEqual({ models: [summary] });
  expect(catalog.stdout).not.toContain(FAKE_KEY);
  const sdk = rpc(f, process.execPath, workerArgs({ mode: 'session', sessionDir: f.sessionDir,
    model: { provider: model.provider, model: model.id } }));
  expect(await sdk.request('get_state')).toMatchObject({ model });
  expect(await sdk.close()).toBe(0);
});

test.runIf(Boolean(packageDir))('keeps the guarded CLI New Session supplement alongside SDK global providers', async () => {
  const f = await fixture();
  const provider = 'opencode-go';
  const nativeId = 'deepseek-v4-pro';
  const extraId = 'minimax-m2.5';
  const global = 'global-fixture';
  const url = 'http://127.0.0.1:1/v1';
  const configure = (models: { id: string; name: string }[]) => writeFile(path.join(f.profile, 'models.json'),
    JSON.stringify({ providers: { [provider]: { ...loopbackConfig(url), models } } }));
  const native = { id: nativeId, name: 'Pi fixture label' };
  await configure([native]);
  const auth = path.join(f.profile, 'auth.json');
  await writeFile(auth, JSON.stringify({ [provider]: { type: 'api_key', key: FAKE_KEY } }));
  const extensionDir = path.join(f.profile, 'extensions');
  await mkdir(extensionDir);
  await writeFile(path.join(extensionDir, 'global.ts'), `export default (pi) => pi.registerProvider(
    ${JSON.stringify(global)}, ${JSON.stringify({ ...loopbackConfig(url), apiKey: FAKE_KEY })});`);

  const inherited = process.env;
  process.env = { ...f.env }; // Host discovery must not see any real credentials either.
  try {
    const settings = defaultSettings();
    settings.binaries.pi = piBinary();
    const runtime = new RuntimeResolver({ appRoot: f.root, resourcesDir: resources, appRuntimeDir: f.root }, () => settings);
    const catalog = async (mode: 'sdk' | 'cli') => {
      const result = await listHarnessModels({ harness: 'pi', piRuntime: mode, settings, runtime, getApiKey: async () => undefined });
      expect(result.error).toBeUndefined();
      return result.models;
    };
    const raw = await capture(workerArgs({ mode: 'catalog' }), f);
    expect(raw.code).toBe(0);
    expect(JSON.parse(raw.stdout).models).not.toContainEqual(expect.objectContaining({ provider, id: extraId }));
    const bundledProvider = settings.providers.find((p) => p.id === provider)!;
    expect(await catalog('sdk')).not.toContainEqual(expect.objectContaining({ provider, id: extraId }));
    bundledProvider.enabled = true;
    const cli = await catalog('cli');
    const sdk = await catalog('sdk');
    expect(cli).toContainEqual(expect.objectContaining({ provider, id: extraId }));
    expect(sdk.filter((model) => model.provider === provider)).toEqual(cli.filter((model) => model.provider === provider));
    expect(sdk.filter((model) => model.provider === provider && model.id === nativeId))
      .toEqual([expect.objectContaining({ displayName: 'Pi fixture label' })]);
    expect(sdk).toContainEqual(expect.objectContaining({ provider: global, id: MODEL }));
    expect(cli).not.toContainEqual(expect.objectContaining({ provider: global }));

    const session = rpc(f, process.execPath, workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: { provider, model: extraId } }));
    expect(await session.request('get_state')).toMatchObject({ model: { provider, id: extraId } });
    expect(await session.close()).toBe(0);

    // A reachable provider doesn't make every bundled ID safe to advertise. Pin the near match
    // as a separate Pi model and make sure the SDK catalog does not silently rename it.
    const nearMatch = `${extraId}-preview`;
    await configure([native, { id: nearMatch, name: nearMatch }]);
    const withNearMatch = await catalog('sdk');
    expect(withNearMatch).toContainEqual(expect.objectContaining({ provider, id: nearMatch }));
    expect(withNearMatch).not.toContainEqual(expect.objectContaining({ provider, id: extraId }));
    expect(await catalog('cli')).toContainEqual(expect.objectContaining({ provider, id: extraId }));

    await rm(auth);
    expect(await catalog('sdk')).not.toContainEqual(expect.objectContaining({ provider }));
  } finally {
    process.env = inherited;
  }
});

test.runIf(Boolean(packageDir))('both CLI and SDK RPC refuse live set_model for an unlisted ID without switching the current model', async () => {
  const f = await fixture();
  await configureProfile(f, 'http://127.0.0.1:1/v1');
  const unlisted = 'saved-custom-id';
  for (const args of [
    [manifestCli(), '--mode', 'rpc', '--no-session', '--offline', '--provider', PROVIDER, '--model', MODEL],
    workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF }),
  ]) {
    const session = rpc(f, process.execPath, args);
    expect(await session.request('get_state')).toMatchObject({ model: { provider: PROVIDER, id: MODEL } });
    session.send({ id: 'switch', type: 'set_model', provider: PROVIDER, modelId: unlisted });
    expect(await session.wait((e) => e.type === 'response' && e.id === 'switch')).toMatchObject({
      success: false, error: `Model not found: ${PROVIDER}/${unlisted}`,
    });
    expect(await session.request('get_state')).toMatchObject({ model: { provider: PROVIDER, id: MODEL } });
    expect(await session.close()).toBe(0);
  }
});

test.runIf(Boolean(packageDir))('streams authenticated replies and resumes the same Pi JSONL in SDK and CLI', async () => {
  const f = await fixture();
  const provider = await loopbackProvider(f);
  const cliArgs = [manifestCli(), '--mode', 'rpc', '--offline', '--session-dir', f.sessionDir, '--provider', PROVIDER, '--model', MODEL];
  const cli = rpc(f, process.execPath, cliArgs);
  const state = await cli.request('get_state');
  await cli.request('prompt', { message: 'from CLI before SDK' });
  await cli.wait((e) => e.type === 'agent_settled');
  expect(await cli.close()).toBe(0);

  const launch = resolvePiSdkLaunch({
    resolve: () => ({ path: manifestCli(), source: 'settings' }),
    resource: (...segments) => path.join(resources, ...segments),
  }, { mode: 'session', sessionDir: f.sessionDir, sessionFile: state.sessionFile, model: MODEL_REF });
  expect(launch.args.join(' ')).not.toContain(FAKE_KEY);
  const sdk = rpc(f, launch.command, launch.args);
  expect(await sdk.request('get_state')).toMatchObject({ sessionId: state.sessionId, sessionFile: state.sessionFile });
  expect((await sdk.request('get_messages')).messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', content: expect.arrayContaining([expect.objectContaining({ text: 'from CLI before SDK' })]) })]));
  await sdk.request('prompt', { message: 'from SDK before CLI' });
  const delta = await sdk.wait((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta');
  expect(delta.assistantMessageEvent.delta).toContain('authenticated');
  await sdk.wait((e) => e.type === 'agent_settled');
  expect(sdk.badLines).toEqual([]);
  expect(JSON.stringify(sdk.events)).not.toContain(FAKE_KEY);
  expect(sdk.stderr()).not.toContain(FAKE_KEY);
  expect(await sdk.close()).toBe(0);
  expect(JSON.parse((await readFile(state.sessionFile, 'utf8')).split('\n')[0]!).cwd).toBe(f.cwd);

  const resumed = rpc(f, process.execPath, [...cliArgs, '--session', state.sessionFile]);
  expect(await resumed.request('get_state')).toMatchObject({ sessionId: state.sessionId });
  expect(JSON.stringify(await resumed.request('get_messages'))).toContain('from SDK before CLI');
  expect(provider.counts()).toEqual({ authorized: 2, rejected: 0 });
});

// Keep the first-party URL visible to Pi's shipped endpoint gate. Route only the already
// serialized request to loopback, after the real Pi and OpenAI clients build it.
async function fastModeTransport(f: Fixture, port: number) {
  const file = path.join(f.root, 'loopback-only.mjs');
  await writeFile(file, `
    import { Socket } from 'node:net';
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (...args) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (options?.host !== '127.0.0.1' || Number(options.port) !== ${port}) {
        throw new Error('Unexpected socket in Pi Fast mode fixture');
      }
      return connect.apply(this, args);
    };
    let fetch = globalThis.fetch;
    const loopbackFetch = (url, init) => {
      if (String(url) !== 'https://api.openai.com/v1/responses' || init?.method !== 'POST') {
        throw new Error('Unexpected fetch in Pi Fast mode fixture');
      }
      return fetch('http://127.0.0.1:${port}/v1/responses', { ...init, redirect: 'error' });
    };
    // Pi installs its own undici fetch during startup; keep its transport under the wrapper.
    Object.defineProperty(globalThis, 'fetch', { get: () => loopbackFetch, set: (next) => { fetch = next; } });
  `);
  return pathToFileURL(file).href;
}

const FAST_MODEL = { provider: 'openai', model: 'gpt-5.4' };
const FAST_REPLY = 'reply from the Pi Fast mode fixture';

async function fastModeProvider() {
  const requests: { body: unknown; authorization?: string; profileHeader?: string | string[] }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        authorization: req.headers.authorization, profileHeader: req.headers['x-fixture'] });
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    const item = { id: `msg_fixture_${requests.length}`, type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: FAST_REPLY, annotations: [] },
    ] };
    // The server returns its own tier, not an echo of the requested tier. The first priority
    // request is served at default; only the second priority request is served at priority.
    const service_tier = requests.length === 3 ? 'priority' : 'default';
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: FAST_REPLY },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { status: 'completed', service_tier, output: [item],
        usage: { input_tokens: 1000, output_tokens: 1000, total_tokens: 2000 } } },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback address');
  return { requests, port: address.port };
}

const fastStatuses = (events: Frame[]) => events
  .filter((e) => e.type === 'extension_ui_request' && e.method === 'notify' && e.message?.startsWith('VCODE_PI_FAST_MODE::'))
  .map((e) => JSON.parse(e.message.slice('VCODE_PI_FAST_MODE::'.length)));

test.runIf(Boolean(packageDir)).each(['cli', 'sdk'] as const)(`sends Fast mode on/off on the wire using Pi ${PI_SDK_COMPATIBLE_VERSION} %s`, async (mode) => {
  const f = await fixture(tmpdir());
  const root = await realpath(packageDir!);
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  expect(manifest).toMatchObject({ name: '@earendil-works/pi-coding-agent', version: PI_SDK_COMPATIBLE_VERSION, bin: { pi: expect.any(String) } });
  const cli = path.join(root, manifest.bin.pi);
  const provider = await fastModeProvider();
  const preload = await fastModeTransport(f, provider.port);
  // Give each runtime a fresh copy of the same synthetic profile. Keep Pi's built-in
  // OpenAI Responses model and use documented per-model overrides. Seed a non-default tier
  // to catch regressions where turning Fast off leaves an inherited tier in the payload.
  await Promise.all(Object.entries({
    'auth.json': { openai: { type: 'api_key', key: FAKE_KEY } },
    'models.json': { providers: { openai: { headers: { 'X-Fixture': PRIVATE_HEADER }, modelOverrides: {
      [FAST_MODEL.model]: { samplingParams: { service_tier: 'flex' }, cost: { input: 1, output: 2 } },
    } } } },
    'settings.json': { retry: { enabled: false } },
  }).map(([file, contents]) => writeFile(path.join(f.profile, file), JSON.stringify(contents))));
  const extension = path.join(resources, 'pi', 'vocs-code-fast-mode.ts');
  const args = mode === 'cli'
    ? [cli, '--mode', 'rpc', '--no-session', '--offline', '--provider', FAST_MODEL.provider, '--model', FAST_MODEL.model,
      '--thinking', 'high', '--extension', extension]
    : [worker, root, JSON.stringify({ mode: 'session', sessionDir: f.sessionDir, model: FAST_MODEL,
      thinkingLevel: 'high', extensionPaths: [extension] } satisfies PiSdkRequest)];
  const child = rpc({ ...f, env: { ...f.env, VOCS_CODE_FAST_MODE: '0' } }, process.execPath, ['--import', preload, ...args]);
  expect(await child.request('get_state')).toMatchObject({ model: {
    provider: FAST_MODEL.provider, id: FAST_MODEL.model, api: 'openai-responses', baseUrl: 'https://api.openai.com/v1',
  }, thinkingLevel: 'high', isStreaming: false });
  const nonce = f.env.VOCS_CODE_PI_NONCE;
  const toggle = async (enabled: boolean, revision: number) => {
    const from = child.events.length;
    const requestId = `fast-${revision}`;
    await child.request('prompt', { message: `/vocs-code-fast-mode ${JSON.stringify({ nonce, enabled, revision, requestId })}` });
    const turnAcks = fastStatuses(child.events.slice(from)).filter((event) => event.requestId === requestId);
    expect(turnAcks).toMatchObject([{ version: 1, nonce, enabled, revision, state: enabled ? 'requested' : 'off' }]);
  };
  for (const [index, expectedTier, expectedCost] of [
    [1, 'default', 0.003], [2, 'priority', 0.003], [3, 'priority', 0.006], [4, 'default', 0.003],
  ] as const) {
    if (index === 2) await toggle(true, 1);
    if (index === 4) await toggle(false, 2);
    const from = child.events.length;
    const prompt = `fixture turn ${index}`;
    await child.request('prompt', { message: prompt });
    await child.wait((e) => e.type === 'agent_settled', from);
    expect(provider.requests).toHaveLength(index); // One POST per user turn; none for the slash commands.
    expect(provider.requests.at(-1)).toMatchObject({ authorization: `Bearer ${FAKE_KEY}`, profileHeader: PRIVATE_HEADER, body: {
      model: FAST_MODEL.model, service_tier: expectedTier, reasoning: { effort: 'high' }, stream: true,
      input: expect.arrayContaining([{ role: 'user', content: [{ type: 'input_text', text: prompt }] }]),
    } });
    const turnEvents = child.events.slice(from);
    expect(turnEvents.filter((e) => e.type === 'message_end' && e.message?.role === 'assistant').map((e) => e.message))
      .toMatchObject([{ stopReason: 'stop', content: [{ type: 'text', text: FAST_REPLY }],
        usage: { totalTokens: 2000, cost: { total: expect.closeTo(expectedCost, 8) } } }]);
    expect(fastStatuses(turnEvents).map((event) => event.state)).toEqual([expectedTier === 'priority' ? 'requested' : 'off']);
  }
  expect(await child.request('get_session_stats')).toMatchObject({ userMessages: 4, assistantMessages: 4 });
  expect(await child.request('get_state')).toMatchObject({ isStreaming: false });
  expect(child.events.filter((e) => e.type === 'extension_error')).toEqual([]);
  expect(child.badLines).toEqual([]);
  expect(await child.close()).toBe(0);
}, 20_000);

test.runIf(Boolean(packageDir))('delivers long multiline prompt files as literal text without a prompt argv payload', async () => {
  const f = await fixture();
  const provider = await loopbackProvider(f);
  const firstFile = path.join(f.root, 'app instructions.txt');
  const secondFile = path.join(f.root, 'mission instructions.txt');
  const pathAsText = path.join(f.cwd, 'do-not-expand.txt');
  const marker = 'PRIVATE_INSTRUCTION_START';
  const contents = `${marker}\r\n${'Preserve this line: π.\n'.repeat(7_000)}PRIVATE_INSTRUCTION_END`;
  expect(contents.length).toBeGreaterThan(32_767);
  expect(Buffer.byteLength(contents)).toBeGreaterThan(128 * 1024);
  await Promise.all([
    writeFile(firstFile, contents, { encoding: 'utf8', mode: 0o600 }),
    writeFile(secondFile, pathAsText, { encoding: 'utf8', mode: 0o600 }),
    writeFile(pathAsText, 'THIS_FILE_MUST_NOT_BE_EXPANDED'),
  ]);
  const request = {
    mode: 'session' as const, sessionDir: f.sessionDir, model: MODEL_REF, appendSystemPromptFiles: [firstFile, secondFile],
  };
  const launch = resolvePiSdkLaunch({
    resolve: () => ({ path: manifestCli(), source: 'settings' }),
    resource: (...segments) => path.join(resources, ...segments),
  }, request);
  expect(JSON.parse(launch.args[2]!)).toEqual(request);
  expect(launch.args.join(' ')).not.toContain(marker);
  expect(Buffer.byteLength([launch.command, ...launch.args].join(' '))).toBeLessThan(32_767);

  const session = rpc(f, launch.command, launch.args);
  await session.request('prompt', { message: 'check appended instructions' });
  await session.wait((e) => e.type === 'agent_settled');
  expect(await session.close()).toBe(0);
  expect(provider.counts()).toEqual({ authorized: 1, rejected: 0 });
  const prompt = provider.systemPrompts[0] ?? '';
  expect(prompt.includes(`${contents}\n\n${pathAsText}`), 'provider received both complete literal appends in order').toBe(true);
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt).not.toContain('THIS_FILE_MUST_NOT_BE_EXPANDED');
});

test.runIf(Boolean(packageDir)).each([
  ['a missing file', (f: Fixture) => path.join(f.root, 'missing instructions.txt'), /prompt file is missing, unreadable, or not a regular file/],
  ['a directory', (f: Fixture) => f.root, /prompt file is missing, unreadable, or not a regular file/],
  ['a relative path', () => 'relative.txt', /Invalid Pi SDK launch request/],
] as const)('blocks a buffered first prompt when an append path is %s', async (_description, invalidPath, error) => {
  const f = await fixture();
  const provider = await loopbackProvider(f);
  const present = path.join(f.root, 'present instructions.txt');
  const marker = 'PRIVATE_PARTIAL_INSTRUCTIONS';
  await writeFile(present, marker, { encoding: 'utf8', mode: 0o600 });
  const request = {
    mode: 'session' as const, sessionDir: f.sessionDir, model: MODEL_REF, appendSystemPromptFiles: [present, invalidPath(f)],
  };
  // Bypass the host guard to exercise the worker's own checks.
  const session = rpc(f, process.execPath, workerArgs(request));
  session.send({ type: 'prompt', message: 'must not reach the provider', id: 'first' });
  const result = await Promise.race([
    session.closed,
    session.wait((e) => e.type === 'response').then(() => 'replied', () => session.closed),
  ]);
  expect(result).toBe(1);
  expect(session.stderr()).toMatch(error);
  expect(session.stderr()).not.toContain(marker);
  expect(session.events).toEqual([]);
  expect(session.badLines).toEqual([]);
  expect(provider.counts()).toEqual({ authorized: 0, rejected: 0 });
});

test.runIf(Boolean(packageDir))('uses headless project trust precedence and includes only trusted providers in each catalog', async () => {
  const f = await fixture();
  const url = 'http://127.0.0.1:1/v1'; // Availability checks local configuration, not the endpoint.
  const projectProvider = 'project-fixture';
  const globalProvider = 'global-fixture';
  await configureProfile(f, url, [PROVIDER, projectProvider, globalProvider]);
  const projectDir = path.join(f.cwd, '.pi', 'extensions');
  const globalDir = path.join(f.profile, 'extensions');
  await Promise.all([projectDir, globalDir].map((dir) => mkdir(dir, { recursive: true })));
  const sentinel = path.join(f.root, 'executed-project-extension');
  await writeFile(path.join(projectDir, 'project.ts'), `
    import { writeFileSync } from 'node:fs';
    export default (pi) => {
      writeFileSync(${JSON.stringify(sentinel)}, 'project provider loaded');
      pi.registerProvider(${JSON.stringify(projectProvider)}, ${JSON.stringify({ ...loopbackConfig(url), apiKey: FAKE_KEY })});
    };`);
  await writeFile(path.join(globalDir, 'global.ts'), `
    export default (pi) => {
      console.log('global-extension-startup-noise');
      process.stdout.write('direct-startup-write\\n');
      pi.registerProvider(${JSON.stringify(globalProvider)}, ${JSON.stringify({ ...loopbackConfig(url), apiKey: FAKE_KEY })});
    };`);
  // A project is not allowed to set the global default or change the selected model before trust.
  await writeFile(path.join(f.cwd, '.pi', 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const start = () => rpc(f, process.execPath, workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF }));
  const providers = (data: Frame) => data.models.map((m: Frame) => m.provider).sort();
  const denied = start();
  expect(providers(await denied.request('get_available_models'))).toEqual([globalProvider, PROVIDER]);
  expect(denied.badLines).toEqual([]);
  expect(denied.stderr()).toContain('direct-startup-write');
  expect(existsSync(sentinel)).toBe(false);
  await denied.close();

  const trustFile = path.join(f.profile, 'trust.json');
  const trustCwd = await realpath(f.cwd);
  await writeFile(trustFile, JSON.stringify({ [path.dirname(trustCwd)]: true }));
  const trusted = start();
  expect(providers(await trusted.request('get_available_models'))).toEqual([globalProvider, projectProvider, PROVIDER]);
  expect(existsSync(sentinel)).toBe(true);
  await trusted.close();

  const catalog = await capture(workerArgs({ mode: 'catalog' }), f);
  expect(catalog.code).toBe(0);
  expect(providers(JSON.parse(catalog.stdout))).toEqual([globalProvider, PROVIDER]);
  await rm(sentinel);
  await writeFile(trustFile, JSON.stringify({ [path.dirname(trustCwd)]: true, [trustCwd]: false }));
  await writeFile(path.join(f.profile, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const nearest = start();
  expect(providers(await nearest.request('get_available_models'))).toEqual([globalProvider, PROVIDER]);
  expect(existsSync(sentinel)).toBe(false);
  await nearest.close();

  await writeFile(path.join(globalDir, 'trust-hook.ts'), `
    export default (pi) => pi.on('project_trust', (_event, ctx) => ({
      trusted: ctx.mode === 'rpc' && !ctx.hasUI ? 'yes' : 'no', remember: true,
    }));`);
  await writeFile(path.join(globalDir, 'zz-trust-veto.ts'), `
    export default (pi) => pi.on('project_trust', () => ({ trusted: 'no', remember: true }));`);
  const hook = start();
  expect(providers(await hook.request('get_available_models'))).toEqual([globalProvider, projectProvider, PROVIDER]);
  expect(JSON.parse(await readFile(trustFile, 'utf8'))[trustCwd]).toBe(true);
});

test.runIf(Boolean(packageDir))('recomputes project trust on SDK reload and blocks writes after a failed approvals reload', async () => {
  const f = await fixture(tmpdir());
  const provider = await loopbackProvider(f);
  await writeFile(path.join(f.profile, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'never', retry: { enabled: false } }));
  const fixtureWorker = path.join(f.root, 'sdk-worker.mjs');
  const approvals = path.join(f.root, 'vocs-code-approvals.ts');
  await Promise.all([path.basename(worker), 'sdk-version.mjs', 'sdk-mcp-ui.mjs', 'vocs-code-approvals.ts',
    'subagent-gate.ts', 'review-gate.ts', 'vocs-code-mcp.ts', 'mcp-client.ts',
  ].map((file) => copyFile(path.join(path.dirname(worker), file), path.join(f.root, file))));
  // Pi exposes ctx.reload() to extension commands, not as an RPC command.
  const reloadExtension = path.join(f.root, 'fixture-reload.ts');
  await writeFile(reloadExtension, `export default (pi) => pi.registerCommand('fixture-reload', {
    handler: async (_args, ctx) => { await ctx.reload(); },
  });`);
  const child = rpc(f, process.execPath, [fixtureWorker, packageDir!, JSON.stringify({ mode: 'session',
    sessionDir: f.sessionDir, model: MODEL_REF, extensionPaths: [reloadExtension] } satisfies PiSdkRequest)]);
  const state = await child.request('get_state');
  child.send({ type: 'reload', id: 'native-reload' });
  expect(await child.wait((event) => event.id === 'native-reload')).toMatchObject({
    type: 'response', success: false, error: 'Unknown command: reload',
  });
  const chat = child.events.length;
  await child.request('prompt', { message: '/reload' });
  await child.wait((event) => event.type === 'agent_settled', chat);
  expect(provider.counts()).toEqual({ authorized: 1, rejected: 0 });
  expect(await child.request('get_last_assistant_text')).toEqual({ text: 'authenticated loopback reply' });

  const marker = path.join(f.root, 'project-extension-loaded');
  const projectExtensions = path.join(f.cwd, '.pi', 'extensions');
  await mkdir(projectExtensions, { recursive: true });
  await writeFile(path.join(projectExtensions, 'project.ts'), `import { writeFileSync } from 'node:fs';
    export default () => writeFileSync(${JSON.stringify(marker)}, 'loaded');`);
  const reload = async () => {
    const from = child.events.length;
    await child.request('prompt', { message: '/fixture-reload' });
    return child.events.slice(from);
  };
  const readiness = (events: Frame[]) => events
    .filter((event) => event.type === 'extension_ui_request' && event.method === 'notify' && event.message?.startsWith('VCODE_PI_READY::'))
    .map((event) => JSON.parse(event.message.slice('VCODE_PI_READY::'.length)))
    .filter((event) => event.capability === 'approvals' && event.nonce === f.env.VOCS_CODE_PI_NONCE)
    .map((event) => event.ready);
  expect(readiness(await reload())).toEqual([false, true]);
  expect(existsSync(marker)).toBe(false);
  await writeFile(path.join(f.profile, 'trust.json'), JSON.stringify({ [f.cwd]: true }));
  expect(readiness(await reload())).toEqual([false, true]);
  expect(await readFile(marker, 'utf8')).toBe('loaded');
  expect(await child.request('get_state')).toMatchObject({ sessionId: state.sessionId });
  expect(provider.counts()).toEqual({ authorized: 1, rejected: 0 }); // Only the literal chat /reload was sent.

  const isApproval = (event: Frame) => event.type === 'extension_ui_request' && event.method === 'select' &&
    event.title?.startsWith('VCODE_APPROVAL::');
  const fromHealthy = child.events.length;
  await child.request('prompt', { message: 'write denied-after-reload.txt' });
  const dialog = await child.wait(isApproval, fromHealthy);
  const denied = path.join(f.cwd, 'denied-after-reload.txt');
  expect(existsSync(denied)).toBe(false);
  child.send({ type: 'extension_ui_response', id: dialog.id, value: 'Deny' });
  await child.wait((event) => event.type === 'agent_settled', fromHealthy);
  expect(existsSync(denied)).toBe(false);

  await rm(approvals); // Only remove the fixture-owned copy.
  const failedReload = await reload();
  expect(readiness(failedReload)).toEqual([false]);
  expect(failedReload.filter((event) => event.type === 'extension_error')).toMatchObject([
    { extensionPath: 'command:fixture-reload', error: expect.stringMatching(/required Pi approvals extension did not load/) },
  ]);
  const fromFailed = child.events.length;
  await child.request('prompt', { message: 'write blocked-after-failed-reload.txt' });
  await child.wait((event) => event.type === 'agent_settled' || isApproval(event), fromFailed);
  const turnEvents = child.events.slice(fromFailed);
  expect(existsSync(path.join(f.cwd, 'blocked-after-failed-reload.txt'))).toBe(false);
  // Pi invalidated the old runner, so the hook rejects on stale context rather than showing a
  // dialog. Check an actual tool dispatch failed, not merely that no file happened to appear.
  expect(turnEvents.filter(isApproval)).toEqual([]);
  expect(turnEvents.filter((event) => event.type === 'tool_execution_end')).toMatchObject([{
    toolName: 'write', isError: true,
    result: { content: [{ type: 'text', text: expect.stringMatching(/extension ctx is stale/i) }] },
  }]);
  expect(turnEvents.filter((event) => event.type === 'agent_settled')).toHaveLength(1);
  expect(provider.counts()).toEqual({ authorized: 5, rejected: 0 });
  expect(child.badLines).toEqual([]);
  expect(await child.close()).toBe(0);
}, 20_000);

test.runIf(Boolean(packageDir))('runs bundled approval and tool extensions through RPC; denial and cancellation never write', async () => {
  const f = await fixture();
  const provider = await loopbackProvider(f);
  const session = rpc(f, process.execPath, workerArgs({
    mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF,
    extensionPaths: ['tools', 'fast-mode', 'subagents'].map((name) => path.join(resources, 'pi', `vocs-code-${name}.ts`)),
  }));
  await session.request('get_state');
  const ready = session.events.filter((e) => e.type === 'extension_ui_request' && e.method === 'notify' && e.message?.startsWith('VCODE_PI_READY::'))
    .map((e) => JSON.parse(e.message.slice('VCODE_PI_READY::'.length)));
  expect(ready).toEqual(expect.arrayContaining([
    { capability: 'approvals', version: 1, nonce: 'sdk-worker-fixture', ready: true },
    expect.objectContaining({ capability: 'tools', version: 1, nonce: 'sdk-worker-fixture', tools: expect.arrayContaining(['write']) }),
    { capability: 'fast-mode', version: 1, nonce: 'sdk-worker-fixture', ready: false }, // This custom endpoint does not support Fast mode.
    { capability: 'subagents', version: 1, nonce: 'sdk-worker-fixture', ready: true },
  ]));
  for (const [name, response] of [
    ['denied.txt', { value: 'Deny' }], ['cancelled.txt', { cancelled: true }], ['approved.txt', { value: 'Allow once' }],
  ] as const) {
    const from = session.events.length;
    await session.request('prompt', { message: `write ${name}` });
    const dialog = await session.wait((e) => e.type === 'extension_ui_request' && e.method === 'select' && e.title?.startsWith('VCODE_APPROVAL::'), from);
    expect(existsSync(path.join(f.cwd, name))).toBe(false);
    session.send({ type: 'extension_ui_response', id: dialog.id, ...response });
    if ('cancelled' in response) await session.request('abort');
    await session.wait((e) => e.type === 'agent_settled', from);
    expect(existsSync(path.join(f.cwd, name))).toBe(name === 'approved.txt');
  }
  expect(await readFile(path.join(f.cwd, 'approved.txt'), 'utf8')).toBe('approved fixture write');
  expect(session.badLines).toEqual([]);
  expect(provider.counts().rejected).toBe(0);
});

test.runIf(Boolean(packageDir))('rejects a buffered first prompt when the packaged approvals extension is missing', async () => {
  const f = await fixture();
  const provider = await loopbackProvider(f);
  const incompleteWorker = path.join(f.root, 'sdk-worker.mjs');
  await Promise.all([
    copyFile(worker, incompleteWorker),
    ...['sdk-version.mjs', 'sdk-mcp-ui.mjs'].map((file) => copyFile(path.join(path.dirname(worker), file), path.join(f.root, file))),
  ]);
  const session = rpc(f, process.execPath, [incompleteWorker, packageDir!, JSON.stringify({ mode: 'session', sessionDir: f.sessionDir, model: MODEL_REF })]);
  session.send({ type: 'prompt', message: 'write unsafe.txt', id: 'first' });
  expect(await session.closed).toBe(1);
  expect(session.stderr()).toMatch(/required Pi approvals extension is missing.*No prompt was accepted/);
  expect(session.events).toEqual([]);
  expect(existsSync(path.join(f.cwd, 'unsafe.txt'))).toBe(false);
  expect(provider.counts()).toEqual({ authorized: 0, rejected: 0 });
});

test.runIf(Boolean(packageDir))('runs an exact unlisted model ID on its saved provider, without advertising it in the catalog', async () => {
  const f = await fixture();
  const provider = await loopbackProvider(f);
  const unlisted = { provider: PROVIDER, model: 'saved-custom-id' };
  const catalog = await capture(workerArgs({ mode: 'catalog' }), f);
  expect(catalog.code).toBe(0);
  expect(catalog.stdout).not.toContain(unlisted.model);
  const session = rpc(f, process.execPath, workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: unlisted }));
  expect(await session.request('get_state')).toMatchObject({ model: { provider: PROVIDER, id: unlisted.model } });
  await session.request('prompt', { message: 'run saved custom ID' });
  await session.wait((e) => e.type === 'agent_settled');
  expect(provider.counts()).toEqual({ authorized: 1, rejected: 0 });
});

test.runIf(Boolean(packageDir))('does not fall back to a different provider when a qualified model cannot be resolved', async () => {
  const f = await fixture();
  await loopbackProvider(f);
  const result = await capture(workerArgs({ mode: 'session', sessionDir: f.sessionDir, model: { provider: 'not-configured', model: MODEL } }), f);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/selected Pi model is unavailable under its provider/);
});

const builtinDescriptors = `[
  { name: 'llama.cpp', builtin: true, factory: fn },
  { name: 'codemode', builtin: true, replaceable: true, factory: fn },
  { name: 'tool-search', builtin: true, replaceable: true, factory: fn },
  { name: 'mcp', builtin: true, replaceable: true, factory: fn },
]`;

async function fakeSdk(f: Fixture, builtins: string | undefined, extra = '') {
  const root = path.join(f.root, 'fake-sdk');
  await mkdir(path.join(root, 'dist', 'core'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', type: 'module', version: PI_SDK_COMPATIBLE_VERSION, exports: { '.': { import: './dist/index.js' } },
  }));
  // Give the compatibility check every other export it expects, isolating the private built-ins.
  await writeFile(path.join(root, 'dist', 'index.js'), `
    export const VERSION = ${JSON.stringify(PI_SDK_COMPATIBLE_VERSION)};
    const fn = () => {};
    export const SettingsManager = { create: () => ({ getGlobalSettings: () => ({}), getHttpIdleTimeoutMs: fn }) };
    export const SessionManager = { create: fn, open: fn };
    export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;
    export const createAgentSessionFromServices = fn, createAgentSessionRuntime = fn, runRpcMode = fn,
      initTheme = fn, ProjectTrustStore = function () {}, resolveCliModel = fn, resolveModelScopeWithDiagnostics = fn;
    ${extra || 'export const createAgentSessionServices = fn;'}`);
  await Promise.all(Object.entries({
    'project-trust': 'export const resolveProjectTrusted = () => {};',
    'output-guard': 'export const takeOverStdout = () => {}, writeRawStdout = (text) => process.stdout.write(text), flushRawStdout = () => {};',
    'http-dispatcher': 'export const applyHttpProxySettings = () => {}, configureHttpDispatcher = () => {};',
  }).map(([file, contents]) => writeFile(path.join(root, 'dist', 'core', `${file}.js`), contents)));
  if (builtins !== undefined) {
    await mkdir(path.join(root, 'dist', 'extensions'));
    await writeFile(path.join(root, 'dist', 'extensions', 'index.js'), `const fn = () => {}; export const builtInExtensions = ${builtins};`);
  }
  return root;
}

test.each([
  ['valid', builtinDescriptors, 0],
  ['missing export file', undefined, 1],
  ['empty array', '[]', 1],
  ['missing entry', `${builtinDescriptors}.slice(0, 3)`, 1],
  ['duplicate', `${builtinDescriptors}.map((entry, i, all) => i === 3 ? all[1] : entry)`, 1],
  ['unexpected entry', builtinDescriptors.replace("'mcp'", "'unsupported'"), 1],
  ['altered builtin flag', builtinDescriptors.replace('builtin: true', 'builtin: false'), 1],
  ['altered replaceable flag', builtinDescriptors.replace('replaceable: true', 'replaceable: false'), 1],
  ['extra descriptor setting', builtinDescriptors.replace('builtin: true', 'builtin: true, hidden: true'), 1],
  ['invalid factory', builtinDescriptors.replace('factory: fn', 'factory: null'), 1],
] as const)('validates the %s pinned built-in contract before discovery', async (_label, builtins, code) => {
  const f = await fixture();
  const root = await fakeSdk(f, builtins);
  const result = await capture([worker, root, '{"mode":"check"}'], f);
  expect(result.code, result.stderr).toBe(code);
  if (code) {
    const version = PI_SDK_COMPATIBLE_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(result.stderr).toMatch(new RegExp(`supported Pi ${version} SDK.*Install the Pi SDK`));
  } else expect(result.stderr).toBe('');
  expect(result.stdout).toBe('');
});

test.each(['success', 'failure', 'missing'])('catalog requires credential settlement before reporting %s', async (kind) => {
  const f = await fixture();
  const settled = path.join(f.root, 'settled');
  const root = await fakeSdk(f, builtinDescriptors, `
    import { writeFile } from 'node:fs/promises';
    import { spawnSync } from 'node:child_process';
    export async function createAgentSessionServices({ resourceLoaderOptions: options }) {
      if (JSON.stringify(options.disabledBuiltinExtensions) !== '["codemode","tool-search","mcp"]' ||
          options.extensionFactories.length !== 4) throw new Error('Wrong catalog built-ins');
      spawnSync(process.execPath, ['-e', 'console.log("package subprocess output")'], {
        stdio: options.packageCommandOutput === 'capture' ? 'pipe' : 'inherit',
      });
      let discovered = false;
      return { diagnostics: [], modelRuntime: {
        getAvailable: async () => { discovered = true; return []; },
        ${kind === 'missing' ? '' : `async settleCredentialWrites() {
          if (!discovered) throw new Error('Settled before discovery');
          await new Promise((resolve) => setTimeout(resolve, 35));
          await writeFile(${JSON.stringify(settled)}, 'settled');
          if (${JSON.stringify(kind)} === 'failure') throw new Error('private-credential-fixture');
        }`}
      } };
    }`);
  const result = await capture([worker, root, '{"mode":"catalog"}'], f);
  expect(result.code, result.stderr).toBe(kind === 'success' ? 0 : 1);
  expect(result.stdout).toBe(kind === 'success' ? '{"models":[]}\n' : '');
  expect(existsSync(settled)).toBe(kind !== 'missing');
  if (kind !== 'success') expect(result.stderr).toContain('Pi SDK startup failed');
  expect(result.stderr).not.toContain('private-credential-fixture');
});

test('rejects an unverified installed version before importing any of its code', async () => {
  const f = await fixture();
  const root = path.join(f.root, 'unknown-sdk');
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', type: 'module', version: '0.87.1', exports: { '.': { import: './dist/index.js' } },
  }));
  const sentinel = path.join(root, 'imported');
  await writeFile(path.join(root, 'dist', 'index.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, 'loaded');`);
  const result = await capture([worker, root, '{"mode":"catalog"}'], f);
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/supported Pi.*SDK.*Install the Pi SDK/);
  expect(result.stdout).toBe('');
  expect(existsSync(sentinel)).toBe(false);
});
