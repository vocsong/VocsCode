/** Real Electron and a pinned Pi installation, against isolated offline providers. */
import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { expect, it } from 'vitest';
import type { IpcChannel, IpcRequest, IpcResponse } from '../src/shared/ipc';
import { MCP_BUILTIN_IDS } from '../src/shared/types';
import type { PiRuntime, SessionMeta } from '../src/shared/types';
import { expectQuietWindow, newSessionHarness, openNewSession, pickModel, seedSettings } from './e2e-ui';
import type { ScriptedCall } from './pi-offline-runner';
import { samplePng } from './support/sample-image';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '..');
const packaged = process.env.HARNESS_E2E_EXE;
function invoke<K extends IpcChannel>(win: Page, channel: K, request: IpcRequest<K>): Promise<IpcResponse<K>> {
  return win.evaluate(({ channel, request }) => window.harness.invoke(channel, request), { channel, request }) as Promise<IpcResponse<K>>;
}

async function installedPi() {
  if (!packageDir) throw new Error(`Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the installed Pi ${PI_SDK_COMPATIBLE_VERSION} npm package`);
  const installed = await fs.realpath(packageDir);
  const manifest = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8')) as {
    name: string; version: string; bin: { pi: string };
  };
  expect(manifest).toMatchObject({ name: '@earendil-works/pi-coding-agent', version: PI_SDK_COMPATIBLE_VERSION });
  const entry = path.join(installed, manifest.bin.pi);
  // Windows npm shim: `node_modules/.bin/pi.cmd` (local install) or `<prefix>/pi.cmd` (the app's -g --prefix install).
  const local = path.resolve(installed, '../../.bin/pi.cmd');
  const binary = process.platform !== 'win32' ? entry
    : await fs.access(local).then(() => local, () => path.resolve(installed, '../../../pi.cmd'));
  await fs.access(binary);
  return { binary, entry, installed };
}

async function makeTempRoot(prefix: string) {
  // Pi saves the canonical cwd; macOS TMPDIR can be under /var (an alias of /private/var).
  return fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), prefix));
}

async function launchDesktop(userData: string, home: string, extraEnv: Record<string, string> = {}) {
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  await Promise.all([appData, localAppData].map((dir) => fs.mkdir(dir, { recursive: true })));
  // Allowlist only the platform/launch values. Don't inherit auth, overrides, or Pi's dev-server env.
  return electron.launch({ executablePath: packaged || (require('electron') as string), args: [
    ...(packaged ? [] : [path.join(root, 'out', 'main', 'index.js')]), `--user-data-dir=${userData}`,
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
  ], env: {
    PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '',
    ProgramFiles: process.env.ProgramFiles ?? '', 'ProgramFiles(x86)': process.env['ProgramFiles(x86)'] ?? '',
    ComSpec: process.env.ComSpec ?? '', HOME: home, USERPROFILE: home,
    TMPDIR: path.dirname(home), TMP: path.dirname(home), TEMP: path.dirname(home),
    APPDATA: appData, LOCALAPPDATA: localAppData, PI_CODING_AGENT_DIR: '~/fixture-pi', PI_OFFLINE: '1', PI_TELEMETRY: '0',
    VOCS_CODE_E2E_UI: '1', VOCS_CODE_E2E_VISIBLE: process.env.VOCS_CODE_E2E_VISIBLE ?? '',
    VOCS_CODE_USER_DATA: userData, VOCS_CODE_UPDATER_DISABLE: '1', ...extraEnv,
  }, timeout: 60_000 });
}

it.runIf(Boolean(packageDir))('stores metadata-only context traces for a traced Pi SDK session and none for Pi CLI', async () => {
  expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
  const tmp = await makeTempRoot('vocs-pi-context-trace-');
  const userData = path.join(tmp, 'userData'), project = path.join(tmp, 'project'), home = path.join(tmp, 'home');
  const profile = path.join(home, 'fixture-pi');
  const provider = 'trace-ui-loopback', model = 'trace-ui-model', key = 'trace-ui-fixture-key-sentinel';
  const file = path.join(project, 'traced.txt');
  const requests: string[] = [];
  let app: ElectronApplication | undefined;
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401).end(); return; }
    let payload = '';
    for await (const data of req) payload += data;
    requests.push(payload);
    const last = (JSON.parse(payload) as { messages: { role: string; content?: unknown }[] }).messages.at(-1);
    const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'trace-ui', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 500, completion_tokens: 3, total_tokens: 503 } } : {}),
    })}\n\n`);
    if (last?.role === 'user' && text?.includes('write the traced file')) {
      chunk({ tool_calls: [{ index: 0, id: 'trace-write', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: file, content: 'traced' }) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ content: 'traced reply' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  try {
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No loopback address');
    await Promise.all([profile, userData, project].map((p) => fs.mkdir(p, { recursive: true })));
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { [provider]: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', models: [{ id: model, name: 'Trace UI fixture' }],
    } } }));
    await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    const { binary } = await installedPi();
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      defaultHarness: 'pi', defaultUseWorktree: false, defaultPermissionMode: 'ask', binaries: { pi: binary }, mcpDisabledBuiltins: MCP_BUILTIN_IDS,
    }));
    app = await launchDesktop(userData, home, { VOCS_CODE_CONTEXT_TRACE: 'metadata' });
    const win = await app.firstWindow();
    await expectQuietWindow(app);
    await win.waitForSelector('.brand');
    const createSession = async (mode: PiRuntime) => {
      const known = new Set((await invoke(win, 'sessions:list', undefined)).map(({ id }) => id));
      await openNewSession(win);
      if (mode === 'sdk') await newSessionHarness(win, 'Pi (SDK)').click();
      await pickModel(win, `${provider}/${model}`);
      await win.getByRole('button', { name: /^Start session/ }).click();
      await expect.poll(async () => (await invoke(win, 'sessions:list', undefined)).filter(({ id }) => !known.has(id)).length).toBe(1);
      const [session] = (await invoke(win, 'sessions:list', undefined)).filter(({ id }) => !known.has(id));
      if (!session) throw new Error(`No ${mode} session`);
      expect(session.config).toMatchObject({ piRuntime: mode });
      return session.id;
    };
    const send = async (text: string) => {
      await win.locator('.composer textarea').fill(text);
      await win.locator('.composer').getByRole('button', { name: 'Send', exact: true }).click();
    };
    const turns = (id: string, expected: string[]) => expect.poll(async () => {
      const items = await invoke(win, 'sessions:transcript', { id });
      return items.flatMap((row) => row.kind === 'turn' ? [row.status] : []);
    }, { timeout: 25_000 }).toEqual(expected);
    const traceFile = (id: string) => path.join(userData, 'sessions', id, 'context-trace.jsonl');

    const sdk = await createSession('sdk');
    const before = requests.length;
    await send('write the traced file');
    await win.locator('.approval.pending').getByRole('button', { name: 'Allow once', exact: true }).click();
    await turns(sdk, ['completed']);
    expect(await fs.readFile(file, 'utf8')).toBe('traced');
    const sdkRequests = requests.length - before;
    expect(sdkRequests).toBe(2);
    // The adapter writes records as they arrive; wait for both rather than racing the store.
    await expect.poll(async () => (await fs.readFile(traceFile(sdk), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length,
      { timeout: 10_000 }).toBe(sdkRequests);
    const stored = await fs.readFile(traceFile(sdk), 'utf8');
    const records = stored.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.map((record) => [record.kind, record.status, record.inputTokens, record.observationLevel, record.coverage]))
      .toEqual([['inference', 'completed', 500, 'logical', 'partial'], ['inference', 'completed', 500, 'logical', 'partial']]);
    // Raw and JSON-escaped spellings, since the file is JSON lines.
    for (const leak of [key, provider, model, project, JSON.stringify(project).slice(1, -1), project.replaceAll('\\', '/'), 'write the traced file']) {
      expect(stored).not.toContain(leak);
    }
    expect(JSON.stringify(await invoke(win, 'sessions:transcript', { id: sdk }))).not.toContain('VCODE_PI_CONTEXT::');

    // The same opt-in never traces Pi CLI.
    const cli = await createSession('cli');
    await send('a plain cli turn');
    await turns(cli, ['completed']);
    await expect(fs.access(traceFile(cli))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Electron can hold its profile lock briefly after close; cleanup must not mask the result.
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}, 120_000);

it.runIf(Boolean(packageDir))('runs default Pi CLI and opted-in SDK concurrently, resumes both, and refuses SDK fallback', async () => {
  expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
  const tmp = await makeTempRoot('vocs-pi-sdk-app-');
  const userData = path.join(tmp, 'userData'), project = path.join(tmp, 'project'), home = path.join(tmp, 'home');
  const profile = path.join(home, 'fixture-pi');
  const extensions = path.join(profile, 'extensions');
  const settingsFile = path.join(userData, 'settings.json');
  const file = path.join(project, 'approval.txt');
  const provider = 'sdk-ui-loopback', model = 'sdk-ui-model', key = 'stored-sdk-ui-fixture';
  const cliFirst = 'start the CLI chat', sdkFirst = 'deny this write', sdkAllow = 'allow this write';
  const pause = (mode: PiRuntime) => `pause here: ${mode}`;
  const partial = (mode: PiRuntime) => `partial fixture stream (${mode})`;
  const launchHeader = 'x-vocs-fixture-pi-launch';
  type ModelMessage = { role: string; content?: unknown };
  const messageText = (message?: ModelMessage) => typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content);
  const requests: { messages: ModelMessage[]; launch: string | undefined }[] = [];
  let rejected = 0;
  const interruptedStreams: PiRuntime[] = [];
  let app: ElectronApplication | undefined;
  const closeApp = async () => {
    await app?.close();
    app = undefined;
  };
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${key}`) {
      rejected++;
      res.writeHead(401).end();
      return;
    }
    let payload = '';
    for await (const data of req) payload += data;
    const { messages } = JSON.parse(payload) as { messages: ModelMessage[] };
    const launch = req.headers[launchHeader];
    requests.push({ messages, launch: typeof launch === 'string' ? launch : undefined });
    const last = messages.at(-1);
    const text = messageText(last);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'sdk-ui', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    const streamingMode = (['cli', 'sdk'] as const).find((mode) => text?.includes(pause(mode)));
    if (last?.role === 'user' && streamingMode) {
      // There is deliberately no terminal SSE chunk. Only a client disconnect can end this response.
      res.once('close', () => { if (!res.writableEnded) interruptedStreams.push(streamingMode); });
      chunk({ content: partial(streamingMode) });
      return;
    }
    if (last?.role === 'user' && (text?.includes(sdkFirst) || text?.includes(sdkAllow))) {
      const value = text.includes(sdkAllow) ? 'approved' : 'unexpected';
      chunk({ tool_calls: [{ index: 0, id: `fixture-write-${requests.length}`, type: 'function', function: {
        name: 'write', arguments: JSON.stringify({ path: file, content: value }),
      } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ content: 'authenticated ' });
      chunk({ content: 'fixture reply' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  try {
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No loopback address');
    await Promise.all([extensions, userData, project].map((p) => fs.mkdir(p, { recursive: true })));
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { [provider]: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', models: [{ id: model, name: 'SDK UI fixture' }],
    } } }));
    await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    // Tag the request inside the real Pi process, not from the stored runtime choice.
    await fs.writeFile(path.join(extensions, 'launch-header.js'), `
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
export default (pi) => pi.on('before_provider_headers', (event) => {
  const entry = realpathSync(process.argv[1]);
  const sdkPackage = basename(entry) === 'sdk-worker.mjs' ? realpathSync(process.argv[2]) : undefined;
  event.headers[${JSON.stringify(launchHeader)}] = encodeURIComponent(JSON.stringify({ entry, sdkPackage }));
});
`);
    const { binary, entry, installed } = await installedPi();
    // Leave the SDK pin unset: both runtimes must use the selected installation.
    await fs.writeFile(settingsFile, seedSettings(project, {
      defaultHarness: 'pi', defaultUseWorktree: false, defaultPermissionMode: 'ask', binaries: { pi: binary },
      mcpDisabledBuiltins: MCP_BUILTIN_IDS,
    }));
    const launch = async () => {
      app = await launchDesktop(userData, home);
      const page = await app.firstWindow();
      await expectQuietWindow(app);
      await page.waitForSelector('.brand');
      expect(await invoke(page, 'app:info', undefined)).toMatchObject({ isPackaged: Boolean(packaged), userData });
      return page;
    };
    let win = await launch();
    const resources = packaged ? await app?.evaluate(() => process.resourcesPath) : path.join(root, 'resources');
    if (!resources) throw new Error('No app resources directory');
    const launches = {
      cli: { entry: await fs.realpath(entry) },
      sdk: { entry: await fs.realpath(path.join(resources, 'pi', 'sdk-worker.mjs')), sdkPackage: installed },
    };
    const lastUserMessages = (mode: PiRuntime) => {
      const request = requests.at(-1);
      const observed = request?.launch ? JSON.parse(decodeURIComponent(request.launch)) : undefined;
      expect(observed).toEqual(launches[mode]);
      return request?.messages.filter((message) => message.role === 'user').map(messageText) ?? [];
    };
    const createSession = async (mode: PiRuntime) => {
      const knownIds = new Set((await invoke(win, 'sessions:list', undefined)).map(({ id }) => id));
      const created = async () => (await invoke(win, 'sessions:list', undefined)).filter(({ id }) => !knownIds.has(id));
      await openNewSession(win);
      const piCli = newSessionHarness(win, 'Pi (CLI / RPC)');
      const piSdk = newSessionHarness(win, 'Pi (SDK)');
      await expect.poll(() => Promise.all([piCli.isVisible(), piSdk.isVisible()]), { timeout: 10_000 }).toEqual([true, true]);
      expect(await piCli.getAttribute('aria-pressed')).toBe('true');
      if (mode === 'sdk') {
        await fs.mkdir(path.join(root, 'tests', 'artifacts'), { recursive: true });
        await win.locator('.harness-cards').screenshot({ path: path.join(root, 'tests', 'artifacts', 'pi-runtime-choices.png'), animations: 'disabled' });
        await piSdk.click();
      }
      await pickModel(win, `${provider}/${model}`);
      await win.getByRole('button', { name: /^Start session/ }).click();
      await expect.poll(async () => (await created()).length).toBe(1);
      const [session] = await created();
      if (!session) throw new Error(`No ${mode} session created`);
      expect(session.config).toMatchObject({ harness: 'pi', piRuntime: mode, model: { provider, model } });
      return session.id;
    };
    const openSession = async (id: string) => {
      const row = win.getByTestId('session-row').and(win.locator(`[data-session-id="${id}"]`));
      await row.click();
      await row.and(win.locator('.active')).waitFor();
    };
    const send = async (text: string) => {
      const composer = win.locator('.composer');
      await composer.locator('textarea').fill(text);
      await composer.getByRole('button', { name: 'Send', exact: true }).click();
    };
    const state = (id: string) => invoke(win, 'sessions:get', { id });
    const transcript = (id: string) => invoke(win, 'sessions:transcript', { id });
    const assertTurns = (id: string, turns: string[]) => expect.poll(async () => {
      const meta = await state(id);
      const items = await transcript(id);
      return { status: meta?.status, error: meta?.lastError, turns: items.flatMap((row) => row.kind === 'turn' ? [row.status] : []) };
    }, { timeout: 25_000 }).toEqual({ status: 'idle', error: undefined, turns });
    const assertPartial = async (id: string, mode: PiRuntime, streaming: boolean) => {
      const rows = await transcript(id);
      expect(rows.flatMap((row) => row.kind === 'assistant' && row.text === partial(mode) ? [row.streaming] : [])).toEqual([streaming]);
    };
    const startStream = async (id: string, mode: PiRuntime) => {
      await send(pause(mode));
      await win.getByText(partial(mode), { exact: true }).waitFor({ timeout: 20_000 });
      expect(lastUserMessages(mode).at(-1)).toContain(pause(mode));
      expect((await state(id))?.status).toBe('running');
      await assertPartial(id, mode, true);
    };
    const interruptStream = async (id: string, mode: PiRuntime, turns: string[], closed: PiRuntime[]) => {
      await win.getByTitle('Interrupt (Esc)', { exact: true }).click({ timeout: 10_000 });
      await assertTurns(id, turns);
      await expect.poll(() => interruptedStreams, { timeout: 10_000 }).toEqual(closed);
      await assertPartial(id, mode, false);
    };
    const sdk = await createSession('sdk');
    const cli = await createSession('cli'); // New Session defaults to CLI again after the SDK choice.
    await openSession(sdk);
    await send(sdkFirst);
    await win.locator('.approval.pending').getByRole('button', { name: 'Deny', exact: true }).click();
    await assertTurns(sdk, ['completed']);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await win.locator('.composer textarea').fill('/llama');
    await win.locator('.slash-popover .slash-item[data-source="harness"] .slash-name').filter({ hasText: /^\/llama$/ }).waitFor();
    await send(sdkAllow);
    await win.locator('.approval.pending').getByRole('button', { name: 'Allow once', exact: true }).click();
    await assertTurns(sdk, ['completed', 'completed']);
    expect(await fs.readFile(file, 'utf8')).toBe('approved');
    expect((await transcript(sdk)).filter((row) => row.kind === 'assistant' && row.text === 'authenticated fixture reply' && !row.streaming)).toHaveLength(2);
    await startStream(sdk, 'sdk');

    // The loopback provider leaves the SDK stream open while the CLI starts and completes a turn.
    await openSession(cli);
    const beforeCli = requests.length;
    await send(cliFirst);
    // Both sessions write in one folder, so the app holds the second message until the user confirms it.
    const conflict = win.getByRole('dialog').filter({ hasText: 'Another session is writing here' });
    await conflict.getByText(project, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await conflict.locator('strong').innerText()).toBe((await state(sdk))?.title);
    expect(await transcript(cli)).toEqual([]);
    expect(requests).toHaveLength(beforeCli);
    await conflict.getByRole('button', { name: 'Run anyway', exact: true }).click();
    await assertTurns(cli, ['completed']);
    await win.getByText('authenticated fixture reply', { exact: true }).waitFor();
    expect(lastUserMessages('cli').at(-1)).toContain(cliFirst);
    expect((await state(sdk))?.status).toBe('running');
    expect(interruptedStreams).toEqual([]);
    await openSession(sdk);
    const sdkTurns = ['completed', 'completed', 'interrupted'];
    await interruptStream(sdk, 'sdk', sdkTurns, ['sdk']);

    await openSession(cli);
    await startStream(cli, 'cli');
    const cliTurns = ['completed', 'interrupted'];
    await interruptStream(cli, 'cli', cliTurns, ['sdk', 'cli']);

    const capture = async (id: string) => {
      const ref = (await state(id))?.harnessRef.piSessionFile;
      if (!ref) throw new Error(`Pi did not record the session file for ${id}`);
      expect(JSON.parse((await fs.readFile(ref, 'utf8')).split('\n')[0] ?? '{}').cwd).toBe(project);
      const saved = await transcript(id);
      expect(JSON.stringify(saved)).not.toContain(key);
      return { ref, saved };
    };
    const cliHistory = await capture(cli), sdkHistory = await capture(sdk);
    expect(cliHistory.ref).not.toBe(sdkHistory.ref);
    await closeApp();
    win = await launch();
    for (const lane of [
      { id: cli, mode: 'cli', history: cliHistory, turns: cliTurns, prior: [cliFirst], other: sdkFirst },
      { id: sdk, mode: 'sdk', history: sdkHistory, turns: sdkTurns, prior: [sdkFirst, sdkAllow], other: cliFirst },
    ] as const) {
      const { id, mode, history, turns, prior, other } = lane;
      await openSession(id);
      expect(await transcript(id)).toEqual(history.saved);
      expect((await state(id))?.config.piRuntime).toBe(mode);
      const continuation = `continue the ${mode} chat`;
      await send(continuation);
      await assertTurns(id, [...turns, 'completed']);
      expect((await state(id))?.harnessRef.piSessionFile).toBe(history.ref);
      const users = lastUserMessages(mode);
      expect(users.at(-1)).toContain(continuation);
      expect(users).toEqual(expect.arrayContaining(prior.map((text) => expect.stringContaining(text))));
      expect(users.join('\n')).not.toContain(other);
    }
    expect(requests).toHaveLength(9);
    await closeApp();

    // An invalid SDK pin must not fall back to CLI. The obsolete global runtime setting must not
    // opt a saved session without a runtime discriminator into SDK, either.
    const updated = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    const sdkPath = path.join(tmp, 'missing-pi-sdk');
    await fs.writeFile(settingsFile, JSON.stringify({ ...updated, pi: { ...updated.pi, sdkPath, runtime: 'sdk' } }));
    const indexFile = path.join(userData, 'sessions.json');
    const savedSessions = JSON.parse(await fs.readFile(indexFile, 'utf8')) as SessionMeta[];
    const legacyCli = savedSessions.find(({ id }) => id === cli);
    if (!legacyCli) throw new Error('No saved CLI session to simulate an older profile');
    legacyCli.config = { ...legacyCli.config, piRuntime: undefined };
    await fs.writeFile(indexFile, JSON.stringify(savedSessions));
    win = await launch();
    await openSession(sdk);
    await send('must never reach the provider');
    await win.getByText(/Cannot locate the SDK behind the selected Pi executable or package/).first().waitFor();
    expect((await state(sdk))?.status).toBe('error');
    expect(requests).toHaveLength(9);
    await openSession(cli);
    expect((await state(cli))?.config.piRuntime).toBeUndefined();
    await send('CLI still works with a bad SDK pin');
    await assertTurns(cli, [...cliTurns, 'completed', 'completed']);
    expect(lastUserMessages('cli').at(-1)).toContain('CLI still works with a bad SDK pin');
    expect(requests).toHaveLength(10);
    expect(rejected).toBe(0);
  } finally {
    await closeApp();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmp, { recursive: true, force: true });
  }
}, 150_000);

it.runIf(Boolean(packageDir)).each(['cli', 'sdk'] as const)(`runs main-chat behavior in Pi ${PI_SDK_COMPATIBLE_VERSION} %s mode`, async (mode) => {
  expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
  const { binary, entry, installed } = await installedPi();
  const tmp = await makeTempRoot(`vocs-pi-parity-${mode}-`);
  const userData = path.join(tmp, 'userData'), project = path.join(tmp, 'project'), home = path.join(tmp, 'home');
  const extensions = path.join(home, 'fixture-pi', 'extensions');
  const model = { provider: 'vocs-offline', model: 'scripted' };
  const file = path.join(project, 'alias.txt');
  const launchedEntry = path.join(tmp, 'launch-entry.json');
  const mcpCalls = path.join(tmp, 'mcp-calls.jsonl');
  const mcpTool = 'mcp__parity__echo';
  let app: ElectronApplication | undefined;
  try {
    await Promise.all([extensions, userData, project].map((dir) => fs.mkdir(dir, { recursive: true })));
    // Global discovery works for both modes, without passing CLI-only -e/--provider flags to SDK.
    // Pi auto-discovers .js extensions, but not the shared fixture's .mjs filename.
    await fs.copyFile(path.join(root, 'tests', 'fixtures', 'pi-scripted-provider.mjs'), path.join(extensions, 'pi-scripted-provider.js'));
    // vstack's installer puts the same builder watcher the app bundles into the profile. Both modes
    // must still start (Pi rejects two extensions registering one tool).
    await fs.copyFile(path.join(root, 'node_modules', 'vstack', 'skills', 'vfeature', 'pi', 'builder-wake.ts'), path.join(extensions, 'builder-wake.ts'));
    // The global fixture both identifies the serving process and registers a real Pi command.
    await fs.writeFile(path.join(extensions, 'parity.js'), `
import { realpathSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
export default (pi) => {
  pi.on('session_start', () => {
    const entry = realpathSync(process.argv[1]);
    const sdkPackage = basename(entry) === 'sdk-worker.mjs' ? realpathSync(process.argv[2]) : undefined;
    writeFileSync(${JSON.stringify(launchedEntry)}, JSON.stringify({ entry, sdkPackage }));
  });
  pi.registerCommand('parity-echo', {
    description: 'Run the offline MCP echo fixture',
    handler: (text, ctx) => {
      ctx.ui.notify('Pi parity command received: ' + text, 'info');
      pi.sendUserMessage(JSON.stringify({ calls: [{ id: 'allowed-mcp', name: ${JSON.stringify(mcpTool)}, arguments: { text } }] }));
    },
  });
};
`);
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      binaries: { pi: binary },
      // Banners stack over the bottom panel tabs this test clicks.
      notificationBanners: { enabled: false },
      mcpDisabledBuiltins: MCP_BUILTIN_IDS,
      mcpServers: [{
        id: 'parity', transport: 'stdio', command: process.execPath,
        args: [path.join(root, 'tests', 'fixtures', 'pi-parity-mcp.mjs'), mcpCalls],
      }],
    }));
    app = await launchDesktop(userData, home);
    const win = await app.firstWindow();
    await expectQuietWindow(app);
    await win.waitForSelector('.brand');
    expect(await invoke(win, 'app:info', undefined)).toMatchObject({ isPackaged: Boolean(packaged), userData });
    const title = `Pi ${mode} behavior`;
    // Pass the qualified model on both sessions. Only the SDK lane opts in to a different runtime.
    const { id, config } = await invoke(win, 'sessions:create', {
      title, config: { harness: 'pi', projectRoot: project, useWorktree: false, permissionMode: 'ask', model,
        ...(mode === 'sdk' ? { piRuntime: 'sdk' as const } : {}),
      },
    });
    expect(config.piRuntime).toBe(mode === 'sdk' ? 'sdk' : undefined);
    await win.getByTestId('session-row').filter({ hasText: title }).click();
    const composer = win.locator('.composer');
    const draft = composer.locator('textarea');
    const sendButton = composer.getByRole('button', { name: 'Send', exact: true });
    const prompt = (call: ScriptedCall) => JSON.stringify({ calls: [call] });
    const send = async (call: ScriptedCall) => {
      const text = prompt(call);
      await draft.fill(text);
      await sendButton.click();
      return text;
    };
    const transcript = () => invoke(win, 'sessions:transcript', { id });
    const turnState = async () => {
      const state = await invoke(win, 'sessions:get', { id });
      return {
        status: state?.status, error: state?.lastError, queued: state?.queued,
        turns: (await transcript()).flatMap((row) => row.kind === 'turn' ? [row.status] : []),
      };
    };
    const idle = (turns: string[]) => ({ status: 'idle', error: undefined, queued: 0, turns });
    const completed = (count: number) => Array<string>(count).fill('completed');
    const completedTurns = (count: number) => expect.poll(turnState, { timeout: 25_000 }).toEqual(idle(completed(count)));
    const card = win.locator('.approval.pending');
    const write = (id: string, content: string) => send({ id, name: 'write', arguments: { file_path: file, content } });

    await write('denied-alias', 'must not be written');
    await card.getByRole('button', { name: 'Deny', exact: true }).click({ timeout: 20_000 });
    await completedTurns(1);
    expect((await invoke(win, 'sessions:get', { id }))?.activeModel).toEqual(model);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    const resources = packaged ? await app.evaluate(() => process.resourcesPath) : path.join(root, 'resources');
    const expectedLaunch = mode === 'cli' ? { entry: await fs.realpath(entry) } : {
      entry: await fs.realpath(path.join(resources, 'pi', 'sdk-worker.mjs')), sdkPackage: installed,
    };
    expect(JSON.parse(await fs.readFile(launchedEntry, 'utf8'))).toEqual(expectedLaunch);

    await write('allowed-alias', 'keep REMOVE\n');
    await card.getByRole('button', { name: 'Allow once', exact: true }).click({ timeout: 20_000 });
    await completedTurns(2);
    expect(await fs.readFile(file, 'utf8')).toBe('keep REMOVE\n');

    await send({ id: 'empty-edit', name: 'edit', arguments: { file_path: file, old_string: ' REMOVE', new_string: '' } });
    await card.getByRole('button', { name: 'Allow once', exact: true }).click({ timeout: 20_000 });
    await completedTurns(3);
    expect(await fs.readFile(file, 'utf8')).toBe('keep\n');

    const question = 'Which environment?';
    const choices = [{ label: 'staging', description: 'Preview without updating production.' }, { label: 'production', description: 'Update the public service.' }];
    const comment = 'Wait for my release window.';
    await send({ id: 'question', name: 'ask_user', arguments: { question, header: 'Deployment', options: choices } });
    await card.getByText(question, { exact: true }).waitFor({ timeout: 20_000 });
    expect(await card.getByText(choices[0].description, { exact: true }).isVisible()).toBe(true);
    const answer = card.getByRole('button', { name: 'Answer', exact: true });
    expect(await answer.isDisabled()).toBe(true);
    await card.getByRole('button', { name: 'staging', exact: true }).click();
    await card.getByLabel('Additional context (optional)').fill(comment);
    await card.locator('input[type=file]').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: samplePng() });
    await card.getByAltText('screen.png').waitFor();
    await answer.click();
    await completedTurns(4);
    await win.locator('.approval.decided').filter({ hasText: comment }).waitFor({ timeout: 20_000 });

    const items = await transcript();
    const json = JSON.stringify({ question, cancelled: false, answer: 'staging', comment, attachedImages: 1 }, null, 2);
    const result = `${json}\nThe user attached the image that follows as part of this answer.`;
    expect(items.flatMap((row) => row.kind === 'tool' ? [[row.id, row.name, row.status]] : [])).toEqual([
      ['denied-alias', 'write', 'declined'], ['allowed-alias', 'write', 'done'], ['empty-edit', 'edit', 'done'], ['question', 'ask_user', 'done'],
    ]);
    expect(items.find((row) => row.kind === 'tool' && row.id === 'question')).toMatchObject({ output: `${result}\n[image]` });
    expect(items.flatMap((row) => row.kind === 'approval' ? [row.decision?.optionId] : [])).toEqual(['deny', 'allow', 'allow', 'allow']);
    expect(items.find((row) => row.kind === 'approval' && row.request.toolName === 'ask_user')).toMatchObject({
      decision: { note: comment, answers: { answer: 'staging' }, images: [{ name: 'screen.png', mimeType: 'image/png' }] },
    });
    expect(items.flatMap((row) => row.kind === 'assistant' && !row.streaming && row.text ? [row.text] : [])).toEqual([
      'COMPAT_OK', 'COMPAT_OK', 'COMPAT_OK', `QUESTION_SEEN:${result}\nIMAGES_SEEN:1`,
    ]);
    expect(items.filter((row) => row.kind === 'info' && row.level === 'error')).toEqual([]);
    expect(items.filter((row) => row.kind === 'user')).toHaveLength(4);
    expect(new Set(items.map((row) => row.id)).size).toBe(items.length);

    await send({ id: 'explore', name: 'subagent', arguments: {
      description: 'Explore fixture workspace', prompt: 'Describe the fixture workspace.', type: 'Explore',
    } });
    await completedTurns(5);
    const runs = () => invoke(win, 'subagents:list', { id });
    await expect.poll(async () => (await runs()).map((run) => run.status), { timeout: 10_000 }).toEqual(['completed']);
    const [run] = await runs();
    expect(run).toMatchObject({ agent: 'Explore', status: 'completed', description: 'Explore fixture workspace' });
    if (!run) throw new Error('Missing recorded Explore run');
    const detail = await invoke(win, 'subagents:get', { id, runId: run.runId });
    expect(detail?.calls).toMatchObject([{ provider: model.provider, model: model.model, stopReason: 'stop' }]);
    expect(detail?.items.flatMap((row) => row.kind === 'assistant' ? [row.text] : [])).toEqual(['COMPAT_OK']);
    expect((await transcript()).find((row) => row.kind === 'tool' && row.id === 'explore')).toMatchObject({
      name: 'subagent', status: 'done', runId: run.runId,
    });
    await win.getByTestId('panel-bottom-subagents').click({ timeout: 10_000 });
    await win.locator('.subagent-row').filter({ hasText: 'Explore fixture workspace' }).waitFor({ timeout: 10_000 });
    await win.locator('.subagent-detail').getByText('COMPAT_OK', { exact: true }).waitFor({ timeout: 10_000 });

    // Approve a real foreground child, then use Composer Steer (not Queue) before it can write.
    const lateWrite = path.join(project, 'late-write.txt');
    const shellStarted = path.join(project, 'steer-started.txt');
    const delayMs = 20_000;
    const script = `const fs = require('node:fs'); fs.writeFileSync('steer-started.txt', 'STARTED'); setTimeout(() => fs.writeFileSync('late-write.txt', 'BAD'), ${delayMs});`;
    const original = await send({ id: 'slow-shell', name: 'bash', arguments: { command: `node -e "${script}"`, timeout_ms: 30_000 } });
    await card.getByRole('button', { name: 'Allow once', exact: true }).click({ timeout: 20_000 });
    await expect.poll(() => fs.readFile(shellStarted, 'utf8').catch(() => ''), { timeout: 10_000 }).toBe('STARTED');
    const observedStart = Date.now();
    expect((await transcript()).find((row) => row.kind === 'tool' && row.id === 'slow-shell')).toMatchObject({ status: 'running' });
    const replacement = 'Use the replacement directive instead.';
    await draft.fill(replacement);
    await composer.getByRole('button', { name: 'Steer', exact: true }).click({ timeout: 5_000 });
    const settled = idle([...completed(5), 'interrupted', 'completed']);
    await expect.poll(turnState, { timeout: 10_000 }).toEqual(settled);
    await sendButton.waitFor({ state: 'visible', timeout: 5_000 });
    expect(await draft.inputValue()).toBe('');
    // A late write can happen after the new turn has already completed; cross the original deadline.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, observedStart + delayMs + 500 - Date.now())));
    await expect(fs.stat(lateWrite)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await turnState()).toEqual(settled);
    const final = await transcript();
    const steerRows = final.slice(final.findIndex((row) => row.kind === 'user' && row.text === original));
    expect(steerRows.flatMap((row) => row.kind === 'user' ? [row.text] : [])).toEqual([original, replacement]);
    expect(steerRows.flatMap((row) => row.kind === 'tool' ? [[row.id, row.status]] : [])).toEqual([['slow-shell', 'error']]);
    expect(steerRows.flatMap((row) => row.kind === 'assistant' && !row.streaming && row.text ? [row.text] : [])).toEqual(['COMPAT_OK']);
    expect(final.filter((row) => row.kind === 'info' && row.level === 'error')).toEqual([]);
    expect(new Set(final.map((row) => row.id)).size).toBe(final.length);

    // A real stdio tool must not execute on Deny, or before an approval arrives.
    const mcpCard = card.filter({ hasText: `pi wants to use ${mcpTool}` });
    await send({ id: 'denied-mcp', name: mcpTool, arguments: { text: 'denied parity' } });
    await mcpCard.getByRole('button', { name: 'Deny', exact: true }).click({ timeout: 20_000 });
    const afterDeny = [...settled.turns, 'completed'];
    await expect.poll(turnState, { timeout: 25_000 }).toEqual(idle(afterDeny));
    await expect(fs.stat(mcpCalls)).rejects.toMatchObject({ code: 'ENOENT' });

    // /llama is discovery only. Select our safe global extension command and prove Pi ran its
    // handler: raw slash text sent to the scripted model would not generate this MCP tool call.
    await draft.fill('/llama');
    await win.locator('.slash-popover .slash-item[data-source="harness"] .slash-name').filter({ hasText: /^\/llama$/ }).waitFor({ timeout: 10_000 });
    await draft.fill('/parity-ec');
    await win.getByRole('listbox', { name: 'Slash commands' }).getByRole('option', { name: /^\/parity-echo\b/ })
      .and(win.locator('[data-source="harness"]')).click({ timeout: 10_000 });
    const completion = await draft.inputValue();
    expect(completion).toBe('/parity-echo ');
    const value = 'approved parity';
    await draft.fill(completion + value);
    await sendButton.click();
    await win.getByText(`Pi parity command received: ${value}`, { exact: true }).waitFor({ timeout: 10_000 });
    const allowMcp = mcpCard.getByRole('button', { name: 'Allow once', exact: true });
    await allowMcp.waitFor({ timeout: 20_000 });
    await expect(fs.stat(mcpCalls)).rejects.toMatchObject({ code: 'ENOENT' });
    await allowMcp.click();
    await expect.poll(turnState, { timeout: 25_000 }).toEqual(idle([...afterDeny, 'completed']));
    expect(await fs.readFile(mcpCalls, 'utf8')).toBe(`${JSON.stringify({ text: value })}\n`);
    expect((await transcript()).filter((row) => row.kind === 'tool' && row.name === mcpTool)).toMatchObject([
      { id: 'denied-mcp', status: 'declined' },
      { id: 'allowed-mcp', status: 'done', output: `echo:${value}:VOCS_PI_STDIO` },
    ]);
  } finally {
    try { await app?.close(); } finally { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }
}, 150_000);
