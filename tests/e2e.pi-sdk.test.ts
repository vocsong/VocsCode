/** Real Electron and installed Pi SDK against an isolated authenticated loopback provider. */
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { expect, it } from 'vitest';
import type { IpcChannel, IpcRequest, IpcResponse } from '../src/shared/ipc';
import { openNewSession, pickModel, seedSettings } from './e2e-ui';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '..');
function invoke<K extends IpcChannel>(win: Page, channel: K, request: IpcRequest<K>): Promise<IpcResponse<K>> {
  return win.evaluate(({ channel, request }) => window.harness.invoke(channel, request), { channel, request }) as Promise<IpcResponse<K>>;
}

it.runIf(Boolean(packageDir))('uses the SDK by default, approves and stops turns, and opens the same Pi history in CLI mode', async () => {
  expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-sdk-app-'));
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
    const appData = path.join(home, 'AppData', 'Roaming');
    const localAppData = path.join(home, 'AppData', 'Local');
    await Promise.all([profile, userData, project, appData, localAppData].map((p) => fs.mkdir(p, { recursive: true })));
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { [provider]: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', models: [{ id: model, name: 'SDK UI fixture' }],
    } } }));
    await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    if (!packageDir) throw new Error('Set VOCS_CODE_PI_SDK_PACKAGE_DIR');
    const manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8')) as { bin: { pi: string } };
    const cli = process.platform === 'win32' ? path.resolve(packageDir, '../../.bin/pi.cmd') : path.join(packageDir, manifest.bin.pi);
    // No pi settings block: exercise migration/defaulting. Use the selected installation directly.
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      defaultHarness: 'pi', defaultUseWorktree: false, defaultPermissionMode: 'ask', binaries: { pi: cli },
    }));
    const packaged = process.env.HARNESS_E2E_EXE;
    const launch = async () => {
      app = await electron.launch({ executablePath: packaged || (require('electron') as string), args: [
        ...(packaged ? [] : [path.join(root, 'out', 'main', 'index.js')]), `--user-data-dir=${userData}`,
        ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      ], env: {
        PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', HOME: home, USERPROFILE: home,
        TMPDIR: tmp, TMP: tmp, TEMP: tmp,
        APPDATA: appData, LOCALAPPDATA: localAppData, PI_CODING_AGENT_DIR: '~/fixture-pi', PI_OFFLINE: '1', PI_TELEMETRY: '0',
        VOCS_CODE_E2E_UI: '1', VOCS_CODE_E2E_VISIBLE: process.env.VOCS_CODE_E2E_VISIBLE ?? '',
        VOCS_CODE_USER_DATA: userData, VOCS_CODE_UPDATER_DISABLE: '1',
      }, timeout: 60_000 });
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
