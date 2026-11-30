/** Real Electron and a pinned Pi installation, against isolated offline providers. */
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { expect, it } from 'vitest';
import type { IpcChannel, IpcRequest, IpcResponse } from '../src/shared/ipc';
import { openNewSession, pickModel, seedSettings } from './e2e-ui';
import type { ScriptedCall } from './pi-offline-runner';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '..');
const packaged = process.env.HARNESS_E2E_EXE;
function invoke<K extends IpcChannel>(win: Page, channel: K, request: IpcRequest<K>): Promise<IpcResponse<K>> {
  return win.evaluate(({ channel, request }) => window.harness.invoke(channel, request), { channel, request }) as Promise<IpcResponse<K>>;
}

async function installedPi() {
  if (!packageDir) throw new Error('Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the installed Pi 0.87.0 npm package');
  const installed = await fs.realpath(packageDir);
  const manifest = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8')) as {
    name: string; version: string; bin: { pi: string };
  };
  expect(manifest).toMatchObject({ name: '@earendil-works/pi-coding-agent', version: '0.87.0' });
  const entry = path.join(installed, manifest.bin.pi);
  const binary = process.platform === 'win32' ? path.resolve(installed, '../../.bin/pi.cmd') : entry;
  await fs.access(binary);
  return { binary, entry, installed };
}

async function makeTempRoot(prefix: string) {
  // Pi saves the canonical cwd; macOS TMPDIR can be under /var (an alias of /private/var).
  return fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), prefix));
}

async function launchDesktop(userData: string, home: string) {
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  await Promise.all([appData, localAppData].map((dir) => fs.mkdir(dir, { recursive: true })));
  // Allowlist only the platform/launch values. Don't inherit auth, overrides, or Pi's dev-server env.
  return electron.launch({ executablePath: packaged || (require('electron') as string), args: [
    ...(packaged ? [] : [path.join(root, 'out', 'main', 'index.js')]), `--user-data-dir=${userData}`,
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
  ], env: {
    PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', HOME: home, USERPROFILE: home,
    TMPDIR: path.dirname(home), TMP: path.dirname(home), TEMP: path.dirname(home),
    APPDATA: appData, LOCALAPPDATA: localAppData, PI_CODING_AGENT_DIR: '~/fixture-pi', PI_OFFLINE: '1', PI_TELEMETRY: '0',
    VOCS_CODE_E2E_UI: '1', VOCS_CODE_E2E_VISIBLE: process.env.VOCS_CODE_E2E_VISIBLE ?? '',
    VOCS_CODE_USER_DATA: userData, VOCS_CODE_UPDATER_DISABLE: '1',
  }, timeout: 60_000 });
}

it.runIf(Boolean(packageDir))('uses the SDK by default, approves and stops turns, and opens the same Pi history in CLI mode', async () => {
  expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
  const tmp = await makeTempRoot('vocs-pi-sdk-app-');
  const userData = path.join(tmp, 'userData'), project = path.join(tmp, 'project'), home = path.join(tmp, 'home');
  const profile = path.join(home, 'fixture-pi');
  const file = path.join(project, 'approval.txt');
  const provider = 'sdk-ui-loopback', model = 'sdk-ui-model', key = 'stored-sdk-ui-fixture';
  const requests: string[] = [];
  let rejected = 0;
  let interrupted = false;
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
    requests.push(payload);
    const { messages } = JSON.parse(payload) as { messages: { role: string; content?: unknown }[] };
    const last = messages.at(-1);
    const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'sdk-ui', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    if (last?.role === 'user' && text?.includes('pause here')) {
      chunk({ content: 'partial fixture stream' });
      res.on('close', () => { interrupted = true; });
      return;
    }
    if (last?.role === 'user' && (text?.includes('deny this write') || text?.includes('allow this write') || text?.includes('cancel this write'))) {
      const value = text.includes('allow') ? 'approved' : 'unexpected';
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
    await Promise.all([profile, userData, project].map((p) => fs.mkdir(p, { recursive: true })));
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { [provider]: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', models: [{ id: model, name: 'SDK UI fixture' }],
    } } }));
    await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    const { binary } = await installedPi();
    // No pi settings block: exercise migration/defaulting. Use the selected installation directly.
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      defaultHarness: 'pi', defaultUseWorktree: false, defaultPermissionMode: 'ask', binaries: { pi: binary },
    }));
    const launch = async () => {
      app = await launchDesktop(userData, home);
      const page = await app.firstWindow();
      await page.waitForSelector('.brand');
      expect(await invoke(page, 'app:info', undefined)).toMatchObject({ isPackaged: Boolean(packaged) });
      return page;
    };
    let win = await launch();
    await openNewSession(win);
    await pickModel(win, `${provider}/${model}`);
    await win.getByRole('button', { name: /^Start session/ }).click();
    await expect.poll(async () => (await invoke(win, 'sessions:list', undefined))[0]?.config.model).toEqual({ provider, model });
    const [session] = await invoke(win, 'sessions:list', undefined);
    if (!session) throw new Error('No Pi session created');
    const { id } = session;
    const send = async (text: string) => {
      const composer = win.locator('.composer');
      await composer.locator('textarea').fill(text);
      await composer.getByRole('button', { name: 'Send', exact: true }).click();
    };
    const transcript = () => invoke(win, 'sessions:transcript', { id });
    const statuses = () => transcript().then((items) => items.flatMap((row) => row.kind === 'turn' ? [row.status] : []));
    const assertTurns = (turns: string[]) => expect.poll(async () => {
      const state = await invoke(win, 'sessions:get', { id });
      if (state?.lastError) throw new Error(state.lastError);
      return { status: state?.status, turns: await statuses() };
    }, { timeout: 25_000 }).toEqual({ status: 'idle', turns });
    await send('deny this write');
    await win.locator('.approval.pending').getByRole('button', { name: 'Deny', exact: true }).click();
    await assertTurns(['completed']);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    const box = win.locator('.composer textarea');
    await box.fill('/llama');
    await win.locator('.slash-popover .slash-item[data-source="harness"] .slash-name').filter({ hasText: /^\/llama$/ }).waitFor();
    await send('allow this write');
    await win.locator('.approval.pending').getByRole('button', { name: 'Allow once', exact: true }).click();
    await assertTurns(['completed', 'completed']);
    expect(await fs.readFile(file, 'utf8')).toBe('approved');
    expect((await transcript()).filter((row) => row.kind === 'assistant' && row.text === 'authenticated fixture reply' && !row.streaming)).toHaveLength(2);
    await send('pause here');
    await win.getByText('partial fixture stream', { exact: true }).waitFor();
    await win.getByTitle('Interrupt (Esc)', { exact: true }).click();
    await assertTurns(['completed', 'completed', 'interrupted']);
    await expect.poll(() => interrupted).toBe(true);
    const ref = (await invoke(win, 'sessions:get', { id }))?.harnessRef.piSessionFile;
    if (!ref) throw new Error('SDK did not record its Pi session file');
    expect(JSON.parse((await fs.readFile(ref, 'utf8')).split('\n')[0] ?? '{}').cwd).toBe(project);
    const saved = await transcript();
    expect(JSON.stringify(saved)).not.toContain(key);
    await win.getByRole('button', { name: 'Settings', exact: true }).first().click();
    await win.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Harnesses', exact: true }).click();
    const mode = win.getByRole('combobox').filter({ has: win.getByRole('option', { name: 'SDK (default)', exact: true }) });
    expect(await mode.inputValue()).toBe('sdk');
    await mode.selectOption('cli');
    const settingsFile = path.join(userData, 'settings.json');
    await expect.poll(async () => JSON.parse(await fs.readFile(settingsFile, 'utf8')).pi.runtime).toBe('cli');
    await closeApp();
    win = await launch();
    await win.getByTestId('session-row').first().click();
    expect(await transcript()).toEqual(saved);
    await send('continue the same chat');
    await assertTurns(['completed', 'completed', 'interrupted', 'completed']);
    expect((await invoke(win, 'sessions:get', { id }))?.harnessRef.piSessionFile).toBe(ref);
    expect(requests.at(-1)).toContain('deny this write');
    expect(requests.at(-1)).toContain('continue the same chat');
    expect(rejected).toBe(0);
    expect(requests).toHaveLength(6);
    await closeApp();

    // A CLI-only setting in SDK mode must fail at startup, even though the same Pi CLI can run.
    const updated = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    await fs.writeFile(settingsFile, JSON.stringify({ ...updated, pi: { runtime: 'sdk', extraArgs: ['--offline'] } }));
    win = await launch();
    await win.getByTestId('session-row').first().click();
    await send('must never reach the provider');
    await win.getByText(/Pi SDK mode does not accept extra CLI arguments/).first().waitFor();
    expect((await invoke(win, 'sessions:get', { id }))?.status).toBe('error');
    expect(requests).toHaveLength(6);
  } finally {
    await closeApp();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmp, { recursive: true, force: true });
  }
}, 150_000);

it.runIf(Boolean(packageDir)).each(['cli', 'sdk'] as const)('runs main-chat behavior in Pi 0.87.0 %s mode', async (mode) => {
  expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
  const { binary, entry, installed } = await installedPi();
  const tmp = await makeTempRoot(`vocs-pi-parity-${mode}-`);
  const userData = path.join(tmp, 'userData'), project = path.join(tmp, 'project'), home = path.join(tmp, 'home');
  const extensions = path.join(home, 'fixture-pi', 'extensions');
  const model = { provider: 'vocs-offline', model: 'scripted' };
  const file = path.join(project, 'alias.txt');
  const launchedEntry = path.join(tmp, 'launch-entry.json');
  let app: ElectronApplication | undefined;
  try {
    await Promise.all([extensions, userData, project].map((dir) => fs.mkdir(dir, { recursive: true })));
    // Global discovery works for both modes, without passing CLI-only -e/--provider flags to SDK.
    // Pi 0.87.0 auto-discovers .js extensions, but not the shared fixture's .mjs filename.
    await fs.copyFile(path.join(root, 'tests', 'fixtures', 'pi-scripted-provider.mjs'), path.join(extensions, 'pi-scripted-provider.js'));
    // Observe the serving process from inside its real session, without a wrapper or argv dump.
    await fs.writeFile(path.join(extensions, 'launch-entry.js'), `
import { realpathSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
export default (pi) => pi.on('session_start', () => {
  const entry = realpathSync(process.argv[1]);
  const sdkPackage = basename(entry) === 'sdk-worker.mjs' ? realpathSync(process.argv[2]) : undefined;
  writeFileSync(${JSON.stringify(launchedEntry)}, JSON.stringify({ entry, sdkPackage }));
});
`);
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { binaries: { pi: binary }, pi: { runtime: mode } }));
    app = await launchDesktop(userData, home);
    const win = await app.firstWindow();
    await win.waitForSelector('.brand');
    expect(await invoke(win, 'app:info', undefined)).toMatchObject({ isPackaged: Boolean(packaged), userData });
    expect((await invoke(win, 'settings:get', undefined)).pi.runtime).toBe(mode);
    const title = `Pi ${mode} behavior`;
    // Store the qualified model on the session, rather than relying on a CLI-only model override.
    const { id } = await invoke(win, 'sessions:create', {
      title, config: { harness: 'pi', projectRoot: project, useWorktree: false, permissionMode: 'ask', model },
    });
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
    await answer.click();
    await completedTurns(4);
    await win.locator('.approval.decided').filter({ hasText: comment }).waitFor({ timeout: 20_000 });

    const items = await transcript();
    const result = JSON.stringify({ question, cancelled: false, answer: 'staging', comment }, null, 2);
    expect(items.flatMap((row) => row.kind === 'tool' ? [[row.id, row.name, row.status]] : [])).toEqual([
      ['denied-alias', 'write', 'declined'], ['allowed-alias', 'write', 'done'], ['empty-edit', 'edit', 'done'], ['question', 'ask_user', 'done'],
    ]);
    expect(items.find((row) => row.kind === 'tool' && row.id === 'question')).toMatchObject({ output: result });
    expect(items.flatMap((row) => row.kind === 'approval' ? [row.decision?.optionId] : [])).toEqual(['deny', 'allow', 'allow', 'allow']);
    expect(items.find((row) => row.kind === 'approval' && row.request.toolName === 'ask_user')).toMatchObject({
      decision: { note: comment, answers: { answer: 'staging' } },
    });
    expect(items.flatMap((row) => row.kind === 'assistant' && !row.streaming && row.text ? [row.text] : [])).toEqual([
      'COMPAT_OK', 'COMPAT_OK', 'COMPAT_OK', `QUESTION_SEEN:${result}`,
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
  } finally {
    try { await app?.close(); } finally { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }
}, 150_000);
