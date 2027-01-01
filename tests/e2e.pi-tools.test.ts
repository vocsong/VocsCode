/** Real Electron -> preload -> SessionManager -> installed Pi, with an offline scripted model.
 * HARNESS_E2E_EXE selects the packaged app and its copied extensions, never a CLI-only substitute.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { IpcChannel, IpcRequest, IpcResponse } from '../src/shared/ipc';
import type { TranscriptItem } from '../src/shared/types';
import { piIntegrationPaths, type ScriptedCall } from './pi-offline-runner';
import { expectQuietWindow, isolatedEnv, seedSettings } from './e2e-ui';
import { samplePng } from './support/sample-image';

const enabled = process.env.VOCS_CODE_PI_INTEGRATION === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function desktopArgs(userData: string, packaged: string | undefined): string[] {
  // The offline suite never needs the owner's keychain. Its native prompt can block Electron startup.
  return [
    ...(packaged ? [] : [path.join(root, 'out', 'main', 'index.js')]),
    `--user-data-dir=${userData}`,
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
  ];
}

function invoke<K extends IpcChannel>(win: Page, channel: K, request: IpcRequest<K>): Promise<IpcResponse<K>> {
  return win.evaluate(({ channel, request }) => window.harness.invoke(channel, request), { channel, request }) as Promise<IpcResponse<K>>;
}

function assertCompleted(items: TranscriptItem[], count: number): void {
  expect(items.filter((item) => item.kind === 'turn').map((item) => item.status)).toEqual(Array(count).fill('completed'));
  expect(items.filter((item) => item.kind === 'user')).toHaveLength(count);
  expect(items.filter((item) => item.kind === 'assistant' && item.text === 'COMPAT_OK' && !item.streaming)).toHaveLength(count);
  expect(items.filter((item) => item.kind === 'info' && item.level === 'error')).toEqual([]);
  expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
}

async function completed(win: Page, id: string, count: number): Promise<TranscriptItem[]> {
  await expect.poll(async () => {
    const meta = await invoke(win, 'sessions:get', { id });
    if (meta?.lastError || meta?.status === 'error' || meta?.status === 'stopped') {
      throw new Error(`Pi session failed: ${meta.lastError ?? meta.statusDetail ?? meta.status}`);
    }
    const items = await invoke(win, 'sessions:transcript', { id });
    return { status: meta?.status, turns: items.filter((item) => item.kind === 'turn').length };
  }, { timeout: 60_000, interval: 200 }).toEqual({ status: 'idle', turns: count });
  const items = await invoke(win, 'sessions:transcript', { id });
  assertCompleted(items, count);
  return items;
}

async function approve(win: Page, id: string, toolId: string, optionId: 'deny' | 'allow'): Promise<void> {
  let pending: Extract<TranscriptItem, { kind: 'approval' }> | undefined;
  await expect.poll(async () => {
    const items = await invoke(win, 'sessions:transcript', { id });
    const approvals = items.filter((item) => item.kind === 'approval' && !item.decision);
    expect(approvals.length).toBeLessThanOrEqual(1);
    pending = approvals[0] as typeof pending;
    return pending?.request.toolItemId;
  }, { timeout: 60_000, interval: 200 }).toBe(toolId);
  expect(pending!.request.options.some((option) => option.id === optionId)).toBe(true);
  await invoke(win, 'approvals:respond', { sessionId: id, requestId: pending!.request.id, decision: { optionId } });
}

function tool(items: TranscriptItem[], id: string): Extract<TranscriptItem, { kind: 'tool' }> {
  const rows = items.filter((item) => item.kind === 'tool' && item.id === id);
  expect(rows).toHaveLength(1);
  return rows[0] as Extract<TranscriptItem, { kind: 'tool' }>;
}

// Selecting this suite without its Electron opt-in or installed runtime is a failure, not a skip.
describe.runIf(enabled)('electron e2e: Pi tool compatibility', () => {
  it('selects an installed Pi template in New Session and expands it on the real first turn', async () => {
    expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
    const { cli } = piIntegrationPaths();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-first-prompt-'));
    const userData = path.join(tmp, 'userData');
    const home = path.join(tmp, 'home');
    const appData = path.join(home, 'AppData', 'Roaming');
    const localAppData = path.join(home, 'AppData', 'Local');
    const project = path.join(tmp, 'project');
    const agentDir = path.join(home, 'pi');
    const audit = path.join(tmp, 'turns.jsonl');
    const trace = path.join(tmp, 'trace.mjs');
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, appData, localAppData, project, path.join(agentDir, 'prompts')].map((dir) => fs.mkdir(dir, { recursive: true })));
      await fs.writeFile(path.join(agentDir, 'prompts', 'review-tile.md'), '---\ndescription: Review a museum tile\n---\nReview this museum tile: $1.');
      await fs.writeFile(audit, '');
      await fs.writeFile(trace, `import { appendFileSync } from 'node:fs';
export default (pi) => {
  const record = (event) => appendFileSync(${JSON.stringify(audit)}, JSON.stringify(event) + '\\n');
  pi.on('session_start', () => record('runtime start'));
  pi.on('before_agent_start', (event) => record(event.prompt));
};`);
      const shim = path.join(tmp, process.platform === 'win32' ? 'pi.cmd' : 'pi');
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await fs.writeFile(shim, process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`
        : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
        defaultHarness: 'pi', binaries: { pi: shim }, agent: { enabled: false },
        pi: { extraArgs: ['--offline', '--no-extensions', '--no-context-files', '--no-themes', '--no-approve',
          '-e', path.join(root, 'tests', 'fixtures', 'pi-scripted-provider.mjs'), '-e', trace,
          '--provider', 'vocs-offline', '--model', 'scripted', '--thinking', 'off'] }
      }));
      const packaged = process.env.HARNESS_E2E_EXE;
      app = await electron.launch({
        executablePath: packaged || (require('electron') as string),
        args: desktopArgs(userData, packaged),
        env: isolatedEnv(userData, {
          HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localAppData,
          CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
          VOCS_CODE_E2E_UI: '1', PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0'
        }),
        timeout: 60_000
      });
      const win = await app.firstWindow();
      await expectQuietWindow(app);
      await win.getByTestId('new-session').first().click();
      const dialog = win.getByRole('dialog', { name: /^New session/ });
      const first = dialog.getByRole('textbox', { name: 'First prompt (optional)' });
      await expect.poll(() => dialog.getByRole('button', { name: /Start session/ }).isEnabled(), { timeout: 30_000 }).toBe(true);
      await first.fill('/rev');
      await dialog.getByRole('option', { name: /review-tile/ }).waitFor();
      await win.screenshot({ path: path.join(root, 'tests', 'artifacts', 'pi-first-prompt-menu.png') });
      await first.press('Enter');
      expect(await first.inputValue()).toBe('/review-tile ');
      expect(await invoke(win, 'sessions:list', undefined)).toEqual([]);
      expect(await fs.readFile(audit, 'utf8')).toBe('');
      const typed = '/review-tile blue';
      await first.fill(typed);
      await fs.appendFile(audit, '"Start"\n');
      await first.press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      const sessions = await invoke(win, 'sessions:list', undefined);
      expect(sessions).toHaveLength(1);
      const items = await completed(win, sessions[0]!.id, 1);
      expect(items.find((item) => item.kind === 'user')).toMatchObject({ text: typed });
      expect(items.find((item) => item.kind === 'user')).not.toHaveProperty('sharedSkill');
      expect((await fs.readFile(audit, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([
        'Start', 'runtime start', 'Review this museum tile: blue.'
      ]);
    } finally {
      try { await app?.close(); } finally {
        await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }, 120_000);

  it('loads app resources, denies/executes aliases exactly once, and resumes after a real restart', async () => {
    expect(process.env.VOCS_CODE_E2E_UI, 'Set VOCS_CODE_E2E_UI=1 to launch Electron').toBe('1');
    const { cli } = piIntegrationPaths();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-app-'));
    const userData = path.join(tmp, 'userData');
    const agentDir = path.join(tmp, 'agent');
    const project = path.join(tmp, 'project');
    const audit = path.join(tmp, 'pi-args.jsonl');
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, agentDir, project].map((dir) => fs.mkdir(dir, { recursive: true })));
      // Record the adapter's real CLI arguments before executing the unmodified installed runtime.
      const capture = path.join(tmp, 'capture.mjs');
      await fs.writeFile(capture, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(audit)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
      const shim = path.join(tmp, process.platform === 'win32' ? 'pi.cmd' : 'pi');
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await fs.writeFile(shim, process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${capture}" %*\r\n"${process.execPath}" "${cli}" %*\r\n`
        : `#!/bin/sh\n${quote(process.execPath)} ${quote(capture)} "$@" || exit $?\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`);
      if (process.platform !== 'win32') await fs.chmod(shim, 0o755);
      await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({
        ...JSON.parse(seedSettings(project)),
        binaries: { pi: shim },
        pi: { extraArgs: ['--offline', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve',
          '-e', path.join(root, 'tests', 'fixtures', 'pi-scripted-provider.mjs'), '--provider', 'vocs-offline', '--model', 'scripted', '--thinking', 'off'] },
      }));
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !/API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)
          && !/^(ELECTRON_RUN_AS_NODE|ANTHROPIC_BASE_URL|CLAUDECODE|PI_CODING_AGENT_DIR)$/.test(key)
          && !key.startsWith('CLAUDE_CODE_') && !key.startsWith('VOCS_CODE_PI_')) env[key] = value;
      }
      Object.assign(env, { VOCS_CODE_E2E_UI: '1', VOCS_CODE_USER_DATA: userData, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0' });
      const packaged = process.env.HARNESS_E2E_EXE;
      const launch = async () => {
        app = await electron.launch({
          executablePath: packaged || (require('electron') as string),
          args: desktopArgs(userData, packaged), env, timeout: 60_000,
        });
        const win = await app.firstWindow();
        await expectQuietWindow(app);
        await expect.poll(() => win.evaluate(() => typeof window.harness?.invoke), { timeout: 30_000 }).toBe('function');
        expect(await invoke(win, 'app:info', undefined)).toMatchObject({ isPackaged: Boolean(packaged), userData });
        return win;
      };
      let win = await launch();
      const resourceDir = packaged ? await app!.evaluate(() => process.resourcesPath) : path.join(root, 'resources');
      for (const name of ['vocs-code-tools.ts', 'tool-arguments.ts', 'search-tools.ts', 'question-tool.ts', 'vocs-code-approvals.ts', 'vocs-code-subagents.ts', 'subagent-gate.ts', 'review-gate.ts', 'subagent-agents.ts', 'subagent-runs.ts', 'subagent-control.ts', 'vocs-code-mcp.ts', 'mcp-client.ts', 'vocs-code-schedule.ts', path.join('agents', 'general-purpose.md'), path.join('agents', 'Explore.md'), path.join('agents', 'Plan.md')]) {
        expect(await fs.readFile(path.join(resourceDir, 'pi', name), 'utf8')).toBe(await fs.readFile(path.join(root, 'resources', 'pi', name), 'utf8'));
      }
      const skill = path.join('skills', 'schedule', 'SKILL.md');
      expect(await fs.readFile(path.join(resourceDir, skill), 'utf8')).toBe(await fs.readFile(path.join(root, 'resources', skill), 'utf8'));
      const session = await invoke(win, 'sessions:create', {
        config: { harness: 'pi', projectRoot: project, useWorktree: false, permissionMode: 'ask' }, title: 'Pi packaged compatibility',
      });
      const id = session.id;
      const send = (calls: ScriptedCall[]) => invoke(win, 'sessions:send', { id, input: { text: JSON.stringify({ calls }) } });
      const file = path.join(project, 'alias.txt');
      await send([{ id: 'denied-write', name: 'write', arguments: { file_path: file, content: 'must not exist' } }]);
      await approve(win, id, 'denied-write', 'deny');
      let items = await completed(win, id, 1);
      expect(tool(items, 'denied-write')).toMatchObject({ name: 'write', status: 'declined' });
      expect(tool(items, 'denied-write').changes ?? []).toEqual([]);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(items.filter((item) => item.kind === 'tool')).toHaveLength(1);

      await send([{ id: 'allowed-write', name: 'write', arguments: { file_path: file, content: 'keep REMOVE\n' } }]);
      await approve(win, id, 'allowed-write', 'allow');
      items = await completed(win, id, 2);
      expect(tool(items, 'allowed-write')).toMatchObject({ name: 'write', status: 'done' });
      expect(await fs.readFile(file, 'utf8')).toBe('keep REMOVE\n');

      await send([{ id: 'empty-edit', name: 'edit', arguments: { file_path: file, old_string: ' REMOVE', new_string: '' } }]);
      await approve(win, id, 'empty-edit', 'allow');
      items = await completed(win, id, 3);
      expect(tool(items, 'empty-edit')).toMatchObject({ name: 'edit', status: 'done' });
      expect(tool(items, 'empty-edit').changes).toHaveLength(1);
      expect(await fs.readFile(file, 'utf8')).toBe('keep\n');

      await send([{ id: 'bash-alias', name: 'bash', arguments: { command: 'echo PI_SHELL_OK', timeout_ms: 10000 } }]);
      await approve(win, id, 'bash-alias', 'allow');
      items = await completed(win, id, 4);
      expect(tool(items, 'bash-alias')).toMatchObject({ name: 'bash', status: 'done' });
      expect(tool(items, 'bash-alias').output?.trim()).toBe('PI_SHELL_OK');
      expect(items.filter((item) => item.kind === 'tool')).toHaveLength(4);
      expect(items.filter((item) => item.kind === 'approval').map((item) => item.decision?.optionId)).toEqual(['deny', 'allow', 'allow', 'allow']);
      const ref = (await invoke(win, 'sessions:get', { id }))!.harnessRef.piSessionFile;
      expect(ref).toBeTruthy();
      await fs.access(ref!);
      const saved = items;
      await app!.close();
      app = undefined;
      win = await launch();
      expect((await invoke(win, 'sessions:get', { id }))!.harnessRef.piSessionFile).toBe(ref);
      expect(await invoke(win, 'sessions:transcript', { id })).toEqual(saved);
      await send([{ id: 'resumed-read', name: 'read', arguments: { file_path: file } }]);
      items = await completed(win, id, 5);
      expect(items.slice(0, saved.length)).toEqual(saved);
      expect(tool(items, 'resumed-read')).toMatchObject({ name: 'read', status: 'done', output: 'keep\n' });
      expect(items.filter((item) => item.kind === 'tool')).toHaveLength(5);
      expect(items.filter((item) => item.kind === 'approval')).toHaveLength(4);
      expect(await fs.readFile(file, 'utf8')).toBe('keep\n');
      expect((await invoke(win, 'sessions:get', { id }))!.harnessRef.piSessionFile).toBe(ref);
      const launches: string[][] = (await fs.readFile(audit, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      // Availability/model probes use --no-session; count only actual session adapters.
      const rpc = launches.filter((args) => args.includes('rpc') && args.includes('--session-dir'));
      expect(rpc).toHaveLength(2);
      for (const args of rpc) {
        const extensions = args.flatMap((arg, index) => arg === '-e' ? [args[index + 1]] : []);
        expect(extensions).toContain(path.join(resourceDir, 'pi', 'vocs-code-tools.ts'));
        expect(extensions).toContain(path.join(resourceDir, 'pi', 'vocs-code-approvals.ts'));
      }
      expect(rpc[1]![rpc[1]!.indexOf('--session') + 1]).toBe(ref);

      const fork = (await invoke(win, 'sessions:fork', { id }))!;
      expect(fork.harnessRef.piSessionFile).toBeUndefined();
      expect(fork.pendingForkContext).toBe(true);
      await invoke(win, 'sessions:send', { id: fork.id, input: { text: 'Continue in the fork' } });
      await expect.poll(async () => (await invoke(win, 'sessions:get', { id: fork.id }))?.status, { timeout: 30_000 }).toBe('idle');
      const forked = (await invoke(win, 'sessions:get', { id: fork.id }))!;
      expect(forked.pendingForkContext).toBeUndefined();
      expect(forked.harnessRef.piSessionFile).toBeTruthy();
      expect(forked.harnessRef.piSessionFile).not.toBe(ref);
      const history = await fs.readFile(forked.harnessRef.piSessionFile!, 'utf8');
      expect(history).toContain('Handoff from a previous session');
      expect(history).toContain('PI_SHELL_OK');
      expect(history).toContain('Continue in the fork');
    } finally {
      await app?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 240_000);

  it('interrupts an ordinary running task from Composer Steer and completes the new directive without a late write', async () => {
    expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
    const { cli } = piIntegrationPaths();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-steer-app-'));
    const userData = path.join(tmp, 'userData'), agentDir = path.join(tmp, 'agent'), project = path.join(tmp, 'project');
    const artifacts = path.join(root, 'tests', 'artifacts');
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, agentDir, project, artifacts].map((dir) => fs.mkdir(dir, { recursive: true })));
      const shim = path.join(tmp, process.platform === 'win32' ? 'pi.cmd' : 'pi');
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await fs.writeFile(shim, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`);
      if (process.platform !== 'win32') await fs.chmod(shim, 0o755);
      await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({
        ...JSON.parse(seedSettings(project)), binaries: { pi: shim },
        pi: { extraArgs: ['--offline', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve',
          '-e', path.join(root, 'tests', 'fixtures', 'pi-scripted-provider.mjs'), '--provider', 'vocs-offline', '--model', 'scripted', '--thinking', 'off'] },
      }));
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !/API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)
          && !/^(ELECTRON_RUN_AS_NODE|ANTHROPIC_BASE_URL|CLAUDECODE|PI_CODING_AGENT_DIR)$/.test(key)
          && !key.startsWith('CLAUDE_CODE_') && !key.startsWith('VOCS_CODE_PI_')) env[key] = value;
      }
      Object.assign(env, { VOCS_CODE_E2E_UI: '1', VOCS_CODE_USER_DATA: userData, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0' });
      const packaged = process.env.HARNESS_E2E_EXE;
      app = await electron.launch({ executablePath: packaged || (require('electron') as string),
        args: desktopArgs(userData, packaged), env, timeout: 60_000 });
      const win = await app.firstWindow();
      await expectQuietWindow(app);
      await win.waitForSelector('.brand', { timeout: 60_000 });
      const session = await invoke(win, 'sessions:create', { config: { harness: 'pi', projectRoot: project, useWorktree: false, permissionMode: 'full-auto' }, title: 'Pi Composer interrupt' });
      const id = session.id;
      await win.getByTestId('session-row').filter({ hasText: 'Pi Composer interrupt' }).click();
      const composer = win.locator('.composer');
      const draft = composer.locator('textarea');
      const original = JSON.stringify({ calls: [{ id: 'sleeping-shell', name: 'bash', arguments: { command: 'printf STARTED > steer-started.txt; sleep 20; printf bad > late-write.txt' } }] });
      await draft.fill(original);
      await composer.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(() => fs.readFile(path.join(project, 'steer-started.txt'), 'utf8').catch(() => ''), { timeout: 30_000, interval: 100 }).toBe('STARTED');
      const startedAt = Date.now();
      expect((await invoke(win, 'sessions:get', { id }))?.status).toBe('running');
      expect(tool(await invoke(win, 'sessions:transcript', { id }), 'sleeping-shell').status).toBe('running');
      const directive = JSON.stringify({ calls: [{ id: 'steered-write', name: 'write', arguments: { path: 'redirected.txt', content: 'COMPOSER_STEER_OK' } }] });
      await draft.fill(directive);
      await composer.screenshot({ path: path.join(artifacts, 'pi-steer-running.png') });
      await composer.getByRole('button', { name: 'Steer', exact: true }).click();
      // A queued steer would wait for the 20-second shell; the button must cancel it instead.
      await expect.poll(async () => {
        const meta = await invoke(win, 'sessions:get', { id });
        if (meta?.status === 'error' || meta?.lastError) throw new Error(meta.lastError ?? 'Pi steering failed');
        const items = await invoke(win, 'sessions:transcript', { id });
        return { status: meta?.status, turns: items.filter((item) => item.kind === 'turn').map((item) => item.status) };
      }, { timeout: 10_000, interval: 100 }).toEqual({ status: 'idle', turns: ['interrupted', 'completed'] });
      expect(await fs.readFile(path.join(project, 'redirected.txt'), 'utf8')).toBe('COMPOSER_STEER_OK');
      expect(await draft.inputValue()).toBe('');
      await composer.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible' });
      await win.screenshot({ path: path.join(artifacts, 'pi-steer-completed.png') });
      // Observe past the abandoned shell's deadline, not just the replacement turn's completion.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, startedAt + 21_000 - Date.now())));
      await expect(fs.stat(path.join(project, 'late-write.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      const items = await invoke(win, 'sessions:transcript', { id });
      expect((await invoke(win, 'sessions:get', { id }))!).toMatchObject({ status: 'idle', queued: 0 });
      expect(items.filter((item) => item.kind === 'turn').map((item) => item.status)).toEqual(['interrupted', 'completed']);
      expect(items.filter((item) => item.kind === 'user').map((item) => item.text)).toEqual([original, directive]);
      expect(items.filter((item) => item.kind === 'tool').map((item) => [item.id, item.status])).toEqual([['sleeping-shell', 'error'], ['steered-write', 'done']]);
      expect(items.filter((item) => item.kind === 'assistant' && item.text === 'COMPAT_OK' && !item.streaming)).toHaveLength(1);
      expect(items.filter((item) => item.kind === 'info' && item.level === 'error')).toEqual([]);
      expect(items.filter((item) => item.kind === 'approval')).toHaveLength(0);
      expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
      await fs.writeFile(path.join(artifacts, 'pi-steer-transcript.json'), JSON.stringify(items, null, 2));
    } finally {
      await app?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 180_000);

  it('delivers selected, typed, skipped and pasted-image answers with context from real question cards to Pi and retains them after restart', async () => {
    expect(process.env.VOCS_CODE_E2E_UI).toBe('1');
    const { cli } = piIntegrationPaths();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-question-app-'));
    const userData = path.join(tmp, 'userData'), agentDir = path.join(tmp, 'agent'), project = path.join(tmp, 'project');
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, agentDir, project].map((dir) => fs.mkdir(dir, { recursive: true })));
      const shim = path.join(tmp, process.platform === 'win32' ? 'pi.cmd' : 'pi');
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await fs.writeFile(shim, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`);
      if (process.platform !== 'win32') await fs.chmod(shim, 0o755);
      await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({
        ...JSON.parse(seedSettings(project)), binaries: { pi: shim },
        pi: { extraArgs: ['--offline', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve',
          '-e', path.join(root, 'tests', 'fixtures', 'pi-scripted-provider.mjs'), '--provider', 'vocs-offline', '--model', 'scripted', '--thinking', 'off'] },
      }));
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !/API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)
          && !/^(ELECTRON_RUN_AS_NODE|ANTHROPIC_BASE_URL|CLAUDECODE|PI_CODING_AGENT_DIR)$/.test(key)
          && !key.startsWith('CLAUDE_CODE_') && !key.startsWith('VOCS_CODE_PI_')) env[key] = value;
      }
      Object.assign(env, { VOCS_CODE_E2E_UI: '1', VOCS_CODE_USER_DATA: userData, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0' });
      const packaged = process.env.HARNESS_E2E_EXE;
      // The transcript preview must never reach the real GitHub account.
      await fs.writeFile(path.join(tmp, process.platform === 'win32' ? 'gh.cmd' : 'gh'),
        process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
      env[pathKey] = `${tmp}${path.delimiter}${env[pathKey] ?? ''}`;
      const launch = async () => {
        app = await electron.launch({ executablePath: packaged || (require('electron') as string),
          args: desktopArgs(userData, packaged), env, timeout: 60_000 });
        const page = await app.firstWindow();
        await expectQuietWindow(app);
        await page.waitForSelector('.brand', { timeout: 60_000 });
        return page;
      };
      let win = await launch();
      const session = await invoke(win, 'sessions:create', { config: { harness: 'pi', projectRoot: project, useWorktree: false, permissionMode: 'full-auto' }, title: 'Pi structured questions' });
      const id = session.id;
      await win.getByTestId('session-row').filter({ hasText: 'Pi structured questions' }).click();
      const choices = [{ label: 'staging', description: 'Preview the release without affecting production.' }, { label: 'production', description: 'Update the public service for everyone.' }];
      const cases = [
        { answer: 'staging', comment: 'Wait for my release window.', cancelled: false },
        { answer: 'a disposable preview', comment: 'Delete it after review.', cancelled: false },
        { answer: undefined, comment: 'I need to check with the team.', cancelled: true },
        { answer: undefined, comment: 'This is what it looks like.', cancelled: false, image: samplePng() },
      ];
      for (const [index, expected] of cases.entries()) {
        const toolId = `question-${index}`;
        await invoke(win, 'sessions:send', { id, input: { text: JSON.stringify({ calls: [{ id: toolId, name: 'ask_user', arguments: { question: 'Which environment?', header: 'Deployment', options: choices } }] }) } });
        const card = win.locator('.approval.pending').last();
        await card.waitFor({ state: 'visible', timeout: 30_000 });
        for (const choice of choices) expect(await card.getByText(choice.description, { exact: true }).isVisible()).toBe(true);
        expect(await card.getByRole('button', { name: 'Answer', exact: true }).isDisabled()).toBe(true);
        if (expected.image) {
          await card.getByPlaceholder('Type an answer').evaluate((el, base64) => {
            const clipboardData = new DataTransfer();
            clipboardData.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'screen.png', { type: 'image/png' }));
            el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
          }, expected.image.toString('base64'));
          await card.getByAltText('screen.png').waitFor();
          expect(await card.getByRole('button', { name: 'Answer', exact: true }).isEnabled(), 'an image alone is an answer').toBe(true);
        } else if (index === 1) await card.getByPlaceholder('Type an answer').fill(expected.answer!);
        else await card.getByRole('button', { name: index === 2 ? 'production' : 'staging', exact: true }).click();
        if (index === 0) {
          await card.getByLabel('Additional context (optional)').fill('"'.repeat(25_000));
          await card.getByRole('button', { name: 'Answer', exact: true }).click();
          expect(await card.getByRole('alert').innerText()).toContain('response limit');
          expect((await invoke(win, 'sessions:get', { id }))?.status).toBe('awaiting');
          expect(await win.locator('.approval.pending').count()).toBe(1);
        }
        await card.getByLabel('Additional context (optional)').fill(expected.comment);
        await card.screenshot({ path: path.join(root, 'tests', 'artifacts', `question-pi-${index}-pending.png`) });
        await card.getByRole('button', { name: expected.cancelled ? 'Skip' : 'Answer', exact: true }).click();
        await expect.poll(async () => {
          const meta = await invoke(win, 'sessions:get', { id });
          if (meta?.status === 'error' || meta?.lastError) throw new Error(meta.lastError ?? 'Pi question failed');
          const items = await invoke(win, 'sessions:transcript', { id });
          return { status: meta?.status, turns: items.filter((item) => item.kind === 'turn').map((item) => item.status) };
        }, { timeout: 60_000, interval: 100 }).toEqual({ status: 'idle', turns: Array(index + 1).fill('completed') });
        const items = await invoke(win, 'sessions:transcript', { id });
        const result = tool(items, toolId).output!;
        expect(result).toContain(expected.comment);
        expect(result).toContain(`"cancelled": ${expected.cancelled}`);
        if (expected.answer) expect(result).toContain(`"answer": "${expected.answer}"`);
        else expect(result).not.toContain('"answer":');
        // The tool row shows a picture as "[image]"; the model's own count says it arrived as one.
        const text = expected.image ? result.replace(/\n\[image\]$/, '') : result;
        if (expected.image) expect(result).toMatch(/"attachedImages": 1[\s\S]*\n\[image\]$/);
        expect(items.some((item) => item.kind === 'assistant' && item.text === `QUESTION_SEEN:${text}${expected.image ? '\nIMAGES_SEEN:1' : ''}`)).toBe(true);
        const answered = items.filter((item) => item.kind === 'approval').at(-1) as Extract<TranscriptItem, { kind: 'approval' }>;
        expect(answered.request.toolName).toBe('ask_user');
        expect(answered.decision).toMatchObject({ optionId: expected.cancelled ? 'deny' : 'allow', note: expected.comment });
        if (expected.answer) expect(answered.decision?.answers).toEqual({ answer: expected.answer });
      }
      const saved = await invoke(win, 'sessions:transcript', { id });
      expect(saved.filter((item) => item.kind === 'approval')).toHaveLength(cases.length);
      expect(saved.filter((item) => item.kind === 'tool')).toHaveLength(cases.length);
      expect(new Set(saved.map((item) => item.id)).size).toBe(saved.length);
      const restart = async () => {
        if (!app) throw new Error('Missing Electron instance');
        await app.close(); app = undefined;
        return launch();
      };
      win = await restart();
      expect(await invoke(win, 'sessions:transcript', { id })).toEqual(saved);
      await win.getByTestId('session-row').filter({ hasText: 'Pi structured questions' }).click();
      const decided = win.locator('.approval.decided');
      for (const expected of cases) await decided.filter({ hasText: expected.comment }).waitFor({ state: 'visible', timeout: 20_000 });
      expect(await decided.count()).toBe(cases.length);
      await expect.poll(() => decided.getByAltText('screen.png').evaluate((img: HTMLImageElement) => img.naturalWidth).catch(() => 0), { timeout: 20_000 }).toBeGreaterThan(0);

      // Unlike a question, the merge request must settle before the user responds, even in Full.
      const merge = { url: 'https://github.com/acme/repo/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Ship the widget.', reason: 'Owner review.' };
      const requestMerge = async (toolId: string, turns: number) => {
        await invoke(win, 'sessions:send', { id, input: { text: JSON.stringify({ calls: [
          { id: toolId, name: 'mcp__vocs_merge__request_pr_merge', arguments: merge }
        ] }) } });
        await expect.poll(async () => (await invoke(win, 'sessions:transcript', { id })).filter(item => item.kind === 'turn').length,
          { timeout: 40_000 }).toBe(turns);
        const posted = await invoke(win, 'sessions:transcript', { id });
        expect(tool(posted, toolId).output).toContain('Not merged');
        return posted.filter(item => item.kind === 'info' && item.mergeRequest);
      };
      const original = await requestMerge('request-merge', 5);
      expect(original).toMatchObject([{ mergeRequest: { ...merge, source: 'tool', sessionId: id } }]);
      win = await restart();
      await win.getByTestId('session-row').filter({ hasText: 'Pi structured questions' }).click();
      expect(await requestMerge('repeat-merge', 6)).toEqual(original);
      const handoff = win.getByRole('region', { name: 'Pull request handoff' });
      await handoff.getByRole('button', { name: 'Dismiss' }).click();
      await handoff.getByText('Merge request dismissed').waitFor();
      expect(await requestMerge('request-again', 7)).toMatchObject([
        { mergeRequest: { outcome: 'dismissed' } }, { mergeRequest: { ...merge, sessionId: id } }
      ]);
      await handoff.getByRole('button', { name: 'Dismiss' }).waitFor();
    } finally {
      await app?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 240_000);
});
