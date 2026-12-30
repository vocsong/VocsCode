/**
 * End-to-end test for the text-only-model warning and the capability override, driven through the
 * real UI. Requires `npm run build` first. Gated by VOCS_CODE_E2E_UI=1.
 *
 * Deliberately runs with every provider key stripped from the environment and a fresh userData
 * directory. The offline Pi peer publishes its catalog but never sends a provider request.
 * The one exception to offline operation is the harness update
 * check the Providers section drives below, which asks the npm registry what each installed CLI's
 * package publishes — that is the flow under test, and it settles either way when offline.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { newSessionHarness, openAnalytics, openNewSession, pickModel, seedSettings } from './e2e-ui';
import { AnalyticsStore } from '../src/main/analytics';
import { SessionStore } from '../src/main/store';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import { offlinePi } from './support/offline-pi';
import { DEEPSEEK_STATIC_MODELS } from '../src/main/models/static-models';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
const packaged = process.env.HARNESS_E2E_EXE;
const launchOptions = { executablePath: packaged || require('electron') as string, args: packaged ? [] : [path.join(root, 'out', 'main', 'index.js')] };
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

/** 1x1 transparent PNG. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function isolatedEnv(userData: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'CURSOR_BACKEND_URL' || k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) continue;
    if (/^(ANTHROPIC|OPENAI|DEEPSEEK|OPENROUTER|OPENCODE|GEMINI|GROQ|XAI|MISTRAL)_API_KEY$/.test(k)) continue;
    env[k] = v;
  }
  env.VOCS_CODE_USER_DATA = userData;
  env.CLAUDE_CONFIG_DIR = path.join(userData, 'claude');
  env.CODEX_HOME = path.join(userData, 'codex');
  env.PI_CODING_AGENT_DIR = path.join(userData, 'pi');
  env.HOME = env.USERPROFILE = path.join(userData, 'home');
  env.APPDATA = path.join(env.USERPROFILE, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(env.USERPROFILE, 'AppData', 'Local');
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.PI_CODING_AGENT_DIR]) mkdirSync(dir, { recursive: true });
  for (const key of ['ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GOOGLE_API_KEY']) env[key] = '';
  return env;
}

describe.runIf(enabled)('vision capability UI', () => {
  it('warns on a text-only model and lets the user override it', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-vision-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const imageFile = path.join(tmp, 'shot.png');
    const textFile = path.join(tmp, 'notes.txt');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), '# vision e2e\n');
    await fs.writeFile(imageFile, Buffer.from(PNG_BASE64, 'base64'));
    await fs.writeFile(textFile, 'attachment contents');
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { binaries: await offlinePi(userData, DEEPSEEK_STATIC_MODELS.filter(model => model.id === 'deepseek-v4-flash')) }));
    await fs.mkdir(shots, { recursive: true });

    const env = isolatedEnv(userData);

    app = await electron.launch({ ...launchOptions, env, timeout: 60_000 });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });

    // A DeepSeek model: the built-in catalog marks the whole provider text-only.
    await openNewSession(win);
    await newSessionHarness(win, 'Pi (CLI / RPC)').click();
    await pickModel(win, 'deepseek/deepseek-v4-flash');
    await win.fill('textarea[placeholder="What should the agent do?"]', 'hello');
    await win.click('button:has-text("Start session")');
    await win.waitForSelector('.header', { timeout: 30_000 });
    // The offline peer publishes the model list but rejects the turn. The pill shows
    // provider/display name and keeps the provider-first ref the picker used as its title.
    await win.waitForSelector('.pill-model .pill-text[title="deepseek/deepseek-v4-flash"]', { timeout: 30_000 });
    expect(await win.locator('.pill-model .pill-text').innerText()).toBe('deepseek/DeepSeek V4 Flash');

    // Files can be picked without triggering an image-capability warning.
    expect(await win.locator('.composer-warn').count()).toBe(0);
    await win.setInputFiles('.composer-actions input[type=file]', textFile);
    await win.getByText('notes.txt', { exact: true }).waitFor();
    expect(await win.locator('.composer-warn').count()).toBe(0);
    await win.getByRole('button', { name: 'Remove notes.txt' }).click();
    expect(await win.getByText('notes.txt', { exact: true }).count()).toBe(0);

    // A file dragged from the OS and dropped anywhere on the session attaches the same way.
    const dropped = await win.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['dropped contents'], 'dropped.txt', { type: 'text/plain' }));
      return dt;
    });
    await win.dispatchEvent('.transcript', 'dragover', { dataTransfer: dropped });
    await win.getByTestId('file-drop-overlay').waitFor();
    await win.dispatchEvent('.transcript', 'drop', { dataTransfer: dropped });
    await win.getByText('dropped.txt', { exact: true }).waitFor();
    expect(await win.getByTestId('file-drop-overlay').count()).toBe(0);
    await win.getByRole('button', { name: 'Remove dropped.txt' }).click();

    await win.setInputFiles('.composer-actions input[type=file]', imageFile);
    const warn = win.locator('.composer-warn');
    await warn.waitFor({ timeout: 10_000 });
    // The warning names the model the same qualified way, so it says which provider is text-only.
    expect(await warn.innerText()).toContain('deepseek/deepseek-v4-flash');
    expect(await warn.innerText()).toContain('text-only');
    expect(await warn.innerText()).toContain('Pi strips the attachment before it reaches the model');
    await win.screenshot({ path: path.join(shots, 'vision-01-warning.png') });

    // Overriding the model clears the warning without dropping the attachment.
    await warn.locator('button:has-text("It does accept images")').click();
    await warn.waitFor({ state: 'detached', timeout: 10_000 });
    expect(await win.locator('.attachment').count()).toBe(1);

    // The override is persisted and listed in settings, where it can be removed again.
    const stored = JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')) as { modelOverrides: Record<string, { supportsImages?: boolean }> };
    expect(stored.modelOverrides['deepseek/deepseek-v4-flash']).toEqual({ supportsImages: true });

    await win.click('.sidebar-bottom .sidebar-link:has-text("Settings")');
    await win.locator('.settings-link:has-text("Providers & keys")').click({ timeout: 20_000 });
    const row = win.locator('.override-row', { hasText: 'deepseek/deepseek-v4-flash' });
    await row.waitFor({ timeout: 10_000 });
    await row.scrollIntoViewIfNeeded();
    expect(await row.innerText()).toContain('accepts images');
    await win.screenshot({ path: path.join(shots, 'vision-02-settings.png') });

    await row.locator('button[title="Remove override"]').click();
    await row.waitFor({ state: 'detached', timeout: 10_000 });
    const after = JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')) as { modelOverrides: Record<string, unknown> };
    expect(after.modelOverrides).toEqual({});

    // The Harness logins card carries the CLI update check. Drive it and require it to settle into
    // one of its own outcomes — an offered update, something newer held back with a reason, the
    // all-clear, or the registry reported as unreachable — instead of leaving the card spinning.
    const card = '.provider-card:has-text("Harness logins")';
    await win.locator(card).getByRole('button', { name: 'Sign in to Codex (app-server)', exact: true }).click();
    const setup = win.getByRole('dialog', { name: 'Welcome to Vocs Code', exact: true });
    await setup.getByRole('heading', { name: 'Connect Codex (app-server)', exact: true }).waitFor();
    await setup.getByRole('button', { name: 'Close', exact: true }).click();
    // Drive the real desktop owner IPC and SDK up to polling, without launching the OS browser
    // or contacting Cursor. A rejected fixture poll can never mint or persist vendor credentials.
    await app.evaluate(({ shell }) => {
      const original = globalThis.fetch;
      const gate = Promise.withResolvers<void>();
      Reflect.set(globalThis, '__releaseOfflineCursorPoll', gate.resolve);
      Reflect.set(globalThis, '__offlineCursorOpens', 0);
      if (!Reflect.set(shell, 'openExternal', async () => {
        Reflect.set(globalThis, '__offlineCursorOpens', Reflect.get(globalThis, '__offlineCursorOpens') + 1);
      })) throw new Error('Could not stub the system browser');
      globalThis.fetch = async (input, options) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === 'api2.cursor.sh' || url.hostname === 'cursor.com') {
          Reflect.set(globalThis, '__offlineCursorPollReached', url.pathname === '/auth/poll' && options?.method === 'POST');
          await gate.promise;
          return new Response('offline fixture', { status: 403 });
        }
        return original(input, options);
      };
    });
    await win.locator(card).getByRole('button', { name: 'Sign in to Cursor', exact: true }).click();
    await setup.getByLabel(/Cursor API key/).waitFor();
    const cursorSignIn = setup.getByRole('button', { name: 'Sign in with Cursor', exact: true });
    await cursorSignIn.click();
    await setup.getByText(/Complete Cursor sign-in in your browser/).waitFor();
    expect(await cursorSignIn.isDisabled()).toBe(true);
    await expect.poll(() => app?.evaluate(() => Reflect.get(globalThis, '__offlineCursorPollReached'))).toBe(true);
    expect(await app.evaluate(() => Reflect.get(globalThis, '__offlineCursorOpens'))).toBe(1);
    await win.screenshot({ path: path.join(shots, 'vision-03-cursor-sign-in.png') });
    await app.evaluate(() => { Reflect.apply(Reflect.get(globalThis, '__releaseOfflineCursorPoll'), null, []); });
    await setup.getByRole('alert').filter({ hasText: 'Cursor sign-in did not complete.' }).waitFor({ timeout: 15_000 });
    expect(await cursorSignIn.isEnabled()).toBe(true);
    expect(await setup.getByText('offline fixture').count()).toBe(0);

    await app.evaluate(() => { process.env.CURSOR_BACKEND_URL = 'https://private-backend.example.invalid'; });
    await cursorSignIn.click();
    await setup.getByRole('alert').filter({ hasText: 'Remove the CURSOR_BACKEND_URL override and restart Vocs Code' }).waitFor({ timeout: 15_000 });
    expect(await app.evaluate(() => Reflect.get(globalThis, '__offlineCursorOpens'))).toBe(1);
    await app.evaluate(() => { delete process.env.CURSOR_BACKEND_URL; });
    await setup.getByRole('button', { name: 'Close', exact: true }).click();

    await win.locator(card).locator('button', { hasText: 'Check for updates' }).click();
    await win.waitForSelector(
      [
        `${card} button:has-text("Update to")`,
        `${card} .badge:has-text("available")`,
        `${card} p:has-text("is newer, but")`,
        `${card} p:has-text("harness CLIs are up to date")`,
        `${card} p:has-text("Could not reach npm")`
      ].join(', '),
      { timeout: 30_000 }
    );
  }, 180_000);
});

describe.runIf(enabled)('analytics harness/tool reliability UI', () => {
  it('compares same-model harness calls, failures and denials across exact selected dates', async () => {
    await app?.close();
    app = null;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-code-analytics-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const now = Date.now();
    const dayMs = 86_400_000;
    const dateOf = (ago: number) => new Date(now - ago * dayMs).toISOString().slice(0, 10);
    const sessions: SessionMeta[] = (['claude', 'pi'] as const).map((harness) => ({
      id: harness, title: `${harness} same-model workload`, createdAt: now - 40 * dayMs, updatedAt: now,
      config: { harness, projectRoot: project, permissionMode: 'ask' }, cwd: project, status: 'idle', harnessRef: {},
      activeModel: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    }));
    // Seed through the production store; no sessions are started and no providers are contacted.
    const store = new AnalyticsStore(userData, { log: () => undefined });
    await store.load(sessions);
    let id = 0;
    const call = (session: string, name: string, status: Extract<TranscriptItem, { kind: 'tool' }>['status'], daysAgo: number) => {
      const ts = now - daysAgo * dayMs;
      store.recordToolCall(session, { id: String(++id), kind: 'tool', name, status, ts }, ts);
    };
    call('claude', 'Read', 'error', 40);
    call('claude', 'Read', 'done', 40);
    call('claude', 'Read', 'done', 10);
    call('claude', 'Read', 'done', 1);
    call('claude', 'read', 'error', 1);
    call('claude', 'Read', 'declined', 1);
    call('pi', 'read', 'done', 1);
    call('pi', 'Read', 'declined', 1);
    call('pi', 'bash', 'declined', 1);
    // Closing also saves. An open store keeps its database locked, so Windows can't remove the folder.
    await store.close();

    try {
      app = await electron.launch({
        ...launchOptions,
        env: isolatedEnv(userData), timeout: 60_000
      });
      const win = await app.firstWindow();
      await openAnalytics(win);
      await win.getByRole('tab', { name: 'Tools & files' }).click();
      const table = win.getByRole('table', { name: 'Raw error rate by harness' });
      const rows = () => table.getByRole('row').evaluateAll((els) => els.slice(1).map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent)));
      const expected = (claude: string[]) => [claude, ['Pi', '(0/1) 0%', '(0/1) 0%', '—']];
      await table.waitFor();
      expect(await table.getByRole('columnheader').allTextContents()).toEqual(['Harness', 'Total', 'read', 'bash']);
      expect(await rows()).toEqual(expected(['Claude', '(1/3) 33%', '(1/3) 33%', '—']));
      expect(await win.getByText(/Recorded since update/).innerText()).toContain('same model and workload');
      expect(await win.getByText(/Raw error rate = harness-flagged errors/).innerText()).toContain('executed calls (calls − declined)');
      expect(await win.getByText(`last 30 days · ${dateOf(29)} – ${dateOf(0)}`).count()).toBe(1);

      await win.getByRole('radio', { name: '7 days', exact: true }).click();
      await win.getByText(`last 7 days · ${dateOf(6)} – ${dateOf(0)}`).waitFor();
      await expect.poll(rows).toEqual(expected(['Claude', '(1/2) 50%', '(1/2) 50%', '—']));
      expect(await win.getByRole('radio', { name: '7 days', exact: true }).getAttribute('aria-checked')).toBe('true');

      await win.getByRole('radio', { name: 'All time' }).click();
      await win.getByText(`all time · ${dateOf(40)} – ${dateOf(0)}`).waitFor();
      await expect.poll(rows).toEqual(expected(['Claude', '(2/5) 40%', '(2/5) 40%', '—']));
      await win.getByRole('radio', { name: '30 days', exact: true }).click();
      await win.getByText(`last 30 days · ${dateOf(29)} – ${dateOf(0)}`).waitFor();
      await expect.poll(rows).toEqual(expected(['Claude', '(1/3) 33%', '(1/3) 33%', '—']));
      // A bounded range rebuilds its model rows from the stored day slices, whose labels were just
      // rewritten to the bare id: both matrices still name the model by its qualified key.
      const modelTable = win.locator('.atable').filter({ has: win.getByRole('columnheader', { name: 'Model', exact: true }) });
      await expect.poll(() => modelTable.locator('tbody tr').first().locator('td').first().innerText()).toBe('anthropic/claude-sonnet-4-6');
      const harnessModelTable = win.locator('.atable').filter({ has: win.getByRole('columnheader', { name: 'Harness · model' }) });
      await expect.poll(() => harnessModelTable.locator('tbody tr').first().locator('td').first().innerText()).toBe('Claude · anthropic/claude-sonnet-4-6');
      // A real process restart with the same userData must preserve exact counters.
      await app.close();
      app = await electron.launch({ ...launchOptions, env: isolatedEnv(userData), timeout: 60_000 });
      const restarted = await app.firstWindow();
      await openAnalytics(restarted);
      await restarted.getByRole('tab', { name: 'Tools & files' }).click();
      await restarted.getByRole('radio', { name: 'All time' }).click();
      const restored = restarted.getByRole('table', { name: 'Raw error rate by harness' });
      await restored.waitFor();
      await expect.poll(() => restored.getByRole('row').evaluateAll((els) => els.slice(1).map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent))))
        .toEqual(expected(['Claude', '(2/5) 40%', '(2/5) 40%', '—']));
    } finally {
      await app?.close();
      app = null;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  it('separates raw harness errors into real failures, informational exits and unknowns, then drills into a signature', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-reliability-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const now = Date.now();
    const sessions: SessionMeta[] = (['claude', 'pi'] as const).map((harness) => ({
      id: harness, title: `${harness} reliability workload`, createdAt: now - 40 * 86_400_000, updatedAt: now,
      config: { harness, projectRoot: project, permissionMode: 'ask' }, cwd: project, status: 'idle', harnessRef: {},
      activeModel: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    }));
    // Seed through the production store: four executed shell calls with real exit codes, one denial.
    const store = new AnalyticsStore(userData, { log: () => undefined });
    await store.load(sessions);
    let id = 0;
    const call = (session: string, item: Partial<Extract<TranscriptItem, { kind: 'tool' }>> & { name: string; status: Extract<TranscriptItem, { kind: 'tool' }>['status'] }) => {
      const ts = now - 1_000;
      store.recordToolCall(session, { id: String(++id), kind: 'tool', ts, ...item } as Extract<TranscriptItem, { kind: 'tool' }>, ts);
    };
    // A real failure: non-zero exit with a program error in the output.
    call('claude', { name: 'Bash', status: 'error', exitCode: 1, input: { command: 'node build.js' }, output: 'Error: Cannot find module ./missing\n' });
    // A non-zero exit that is not a failure: a search that matched nothing.
    call('claude', { name: 'Bash', status: 'error', exitCode: 1, input: { command: 'rg needle src' }, output: '' });
    call('claude', { name: 'Bash', status: 'done', exitCode: 0, input: { command: 'npm test' }, output: 'ok\n' });
    // A second harness: a non-zero exit the rules cannot attribute.
    call('pi', { name: 'bash', status: 'error', exitCode: 2, input: { command: 'git push origin main' }, output: 'fatal: could not read from remote\n' });
    call('pi', { name: 'read', status: 'declined' });
    // Closing also saves. An open store keeps its database locked, so Windows can't remove the folder.
    await store.close();

    try {
      app = await electron.launch({ ...launchOptions, env: isolatedEnv(userData), timeout: 60_000 });
      const win = await app.firstWindow();
      await openAnalytics(win);
      await win.getByRole('tab', { name: 'Reliability' }).click();
      const kpi = (label: string) => win.locator('.kpi').filter({ has: win.locator('.kpi-label', { hasText: new RegExp(`^${label}$`) }) }).locator('.kpi-value');
      // Three raw errors out of four executed calls are not three failures: one failure, one
      // informational exit (the empty search), one the rules refuse to name.
      await expect.poll(() => kpi('Raw error status').innerText()).toBe('75% (3/4)');
      await expect.poll(() => kpi('Unexpected failures').innerText()).toBe('25% (1/4)');
      await expect.poll(() => kpi('Executed calls').innerText()).toBe('4');

      const byHarness = win.getByRole('table', { name: 'Reliability by harness', exact: true });
      const claudeRow = byHarness.getByRole('row').filter({ hasText: 'Claude' });
      expect(await byHarness.getByRole('columnheader').allTextContents()).toEqual(['Harness', 'Executed', 'Raw error status', 'Unexpected failures', 'Informational', 'Diagnostic', 'Unknown', 'Incidents', 'Recovered', 'Unrecovered', 'Turns completed', 'Sample']);
      expect(await claudeRow.getByRole('cell').allTextContents()).toEqual(['Claude', '3', '67% (2/3) n<20', '33% (1/3) n<20', '33% (1/3) n<20', '0% (0/3) n<20', '0% (0/3) n<20', '33% (1/3) n<20', '0% (0/1) n<20', '33% (1/3) n<20', '—', 'n<20']);

      // Each pattern sorts into its own signature; the informational exit is labelled as such, not as a failure.
      const signatures = win.getByRole('table', { name: 'Failure signatures', exact: true });
      const search = signatures.getByRole('row').filter({ hasText: 'search_no_match' });
      await search.waitFor();
      expect(await search.innerText()).toContain('Informational non-zero');
      const unknown = signatures.getByRole('row').filter({ hasText: 'process_nonzero_unknown' });
      expect(await unknown.innerText()).toContain('Unknown');
      const failure = signatures.getByRole('button', { name: 'bash | program_error | node' });
      await failure.waitFor();

      // Drilling into the signature fetches the real execution: its command and exit code.
      await failure.click();
      const drill = win.getByTestId('signature-drilldown');
      await drill.waitFor();
      const row = drill.getByTestId('execution-row');
      await expect.poll(() => row.count()).toBe(1);
      const text = await row.innerText();
      expect(text).toContain('node build.js');
      expect(text).toContain('exit 1');
      expect(text).toContain('Program raised an error');
    } finally {
      await app?.close();
      app = null;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 180_000);
});

describe.runIf(enabled)('analytics user input UI', () => {
  it('keeps exact user-input estimates separate from provider tokens across ranges and an Electron restart', async () => {
    await app?.close();
    app = null;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-user-input-ui-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const now = Date.now();
    const dayMs = 86_400_000;
    const dateOf = (ago: number) => new Date(now - ago * dayMs).toISOString().slice(0, 10);
    const dateLabel = (ago: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
      .format(new Date(`${dateOf(ago)}T00:00:00Z`)).replace(/, (\d{4})$/, ' $1');
    const meta: SessionMeta = {
      id: 'user-input', title: 'User input accounting', createdAt: now - 40 * dayMs, updatedAt: now,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' }, cwd: project, status: 'idle', harnessRef: {},
      activeModel: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    };
    // Both stores are production persistence: Electron replays these receipts on each launch.
    // No adapter starts and no provider is contacted. Provider usage deliberately dwarfs user text.
    const sessions = new SessionStore(userData);
    await sessions.load();
    await sessions.upsert(meta);
    const analytics = new AnalyticsStore(userData, { log: () => undefined });
    await analytics.load(sessions.list(), (id) => sessions.readTranscript(id));
    await analytics.whenBackfilled();
    for (const [ago, text, tokens, input, output, cacheRead, cacheWrite] of [
      [40, 'a'.repeat(52), 13, 100, 20, 200, 30],
      [10, 'b'.repeat(20), 5, 50, 10, 100, 15],
      [1, '🙂🙂🙂🙂a', 2, 20, 4, 40, 6]
    ] as const) {
      const ts = now - ago * dayMs;
      const item: Extract<TranscriptItem, { kind: 'user' }> = {
        id: `user-${ago}`, kind: 'user', ts, text,
        userInput: { id: `submission-${ago}`, sessionId: meta.id, ts, tokens }
      };
      await sessions.appendTranscript(meta.id, item);
      analytics.recordUserMessage(meta, item, ts);
      analytics.recordUserMessage(meta, item, now); // Replay cannot move the submission to today.
      meta.usage = {
        ...meta.usage,
        inputTokens: meta.usage.inputTokens + input,
        outputTokens: meta.usage.outputTokens + output,
        cacheReadTokens: meta.usage.cacheReadTokens + cacheRead,
        cacheWriteTokens: meta.usage.cacheWriteTokens + cacheWrite,
        turns: meta.usage.turns + 1
      };
      analytics.recordUsage(meta, meta.usage, ts);
    }
    await sessions.appendTranscript(meta.id, { id: 'legacy', kind: 'user', ts: now, text: 'An unmarked old or generated prompt. '.repeat(100) });
    await sessions.upsert(meta);
    // Closing also saves. An open store keeps its database locked, so Windows can't remove the folder.
    await analytics.close();

    const checkMetrics = async (win: Page, user: string, provider: string, input: string) => {
      const metric = (label: string) => win.locator('.kpi').filter({ has: win.getByText(label, { exact: true }) }).locator('.kpi-value');
      await expect.poll(() => metric('User input (est.)').innerText()).toBe(user);
      await expect.poll(() => metric('Total tokens').innerText()).toBe(provider);
      await expect.poll(() => metric('Input').innerText()).toBe(input);
    };
    const chart = (win: Page) => win.locator('section.acard').filter({ has: win.getByText('User input per day (est.)', { exact: true }) });
    const inputRows = (win: Page) => chart(win).getByRole('table').locator('tbody tr').evaluateAll((rows) => rows
      .map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent))
      .filter((cells) => cells[1] !== '0'));
    try {
      app = await electron.launch({ ...launchOptions, env: isolatedEnv(userData), timeout: 60_000 });
      const win = await app.firstWindow();
      await openAnalytics(win);
      await win.getByRole('tab', { name: 'Tokens', exact: true }).click();
      await checkMetrics(win, '7', '245', '70');
      await expect.poll(() => win.getByRole('radio', { name: '30 days', exact: true }).getAttribute('aria-checked')).toBe('true');
      await win.getByRole('img', { name: 'User input per day (est.)', exact: true }).waitFor();
      expect(await win.getByText(/User input tracking starts with this update/).innerText()).toContain('legacy unmarked messages are not reconstructed');
      expect(await win.getByText(/one token per four Unicode characters/).innerText()).toContain('separate from provider token totals');
      expect(await win.getByText(/original submitted text is counted once/).innerText()).toContain('It excludes attachments, system/context content, tool output and automated prompts');
      await chart(win).getByTitle('Show as table', { exact: true }).click();
      expect(await chart(win).getByRole('columnheader').allTextContents()).toEqual(['Day', 'User input (est.)']);
      await expect.poll(() => inputRows(win)).toEqual([[dateLabel(1), '2'], [dateLabel(10), '5']]);

      await win.getByRole('radio', { name: '7 days', exact: true }).click();
      await checkMetrics(win, '2', '70', '20');
      await expect.poll(() => inputRows(win)).toEqual([[dateLabel(1), '2']]);
      await win.getByRole('radio', { name: 'All time', exact: true }).click();
      await expect.poll(() => win.getByRole('radio', { name: 'All time', exact: true }).getAttribute('aria-checked')).toBe('true');
      await checkMetrics(win, '20', '595', '170');
      await expect.poll(() => inputRows(win)).toEqual([[dateLabel(1), '2'], [dateLabel(10), '5'], [dateLabel(40), '13']]);

      await app.close();
      app = await electron.launch({ ...launchOptions, env: isolatedEnv(userData), timeout: 60_000 });
      const restarted = await app.firstWindow();
      await openAnalytics(restarted);
      await restarted.getByRole('tab', { name: 'Tokens', exact: true }).click();
      await restarted.getByRole('radio', { name: 'All time', exact: true }).click();
      await checkMetrics(restarted, '20', '595', '170');
      await chart(restarted).getByTitle('Show as table', { exact: true }).click();
      await expect.poll(() => inputRows(restarted)).toEqual([[dateLabel(1), '2'], [dateLabel(10), '5'], [dateLabel(40), '13']]);
      await restarted.getByRole('radio', { name: '7 days', exact: true }).click();
      await checkMetrics(restarted, '2', '70', '20');
      await expect.poll(() => inputRows(restarted)).toEqual([[dateLabel(1), '2']]);
    } finally {
      await app?.close();
      app = null;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 180_000);
});

describe.runIf(enabled)('analytics code output UI', () => {
  it('rates lines written per token for turns that wrote code, and shows what it could not measure', async () => {
    await app?.close();
    app = null;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-code-output-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const now = Date.now();
    const session = (id: string, harness: 'claude' | 'cursor'): SessionMeta => ({
      id,
      title: `${harness} code workload`,
      createdAt: now - 40 * 86_400_000,
      updatedAt: now,
      config: { harness, projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      activeModel: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    });
    const claude = session('code-claude', 'claude');
    const cursor = session('code-cursor', 'cursor');
    // Seed through the production store: a turn that writes 150 lines over 900k tokens, one that
    // writes code without reporting tokens, and a harness that reports no diff at all.
    const store = new AnalyticsStore(userData, { log: () => undefined });
    await store.load([claude, cursor]);
    const ts = now - 60_000;
    const diff = `--- a.ts\n+++ a.ts\n@@ -0,0 +1,150 @@\n${Array.from({ length: 150 }, (_, i) => `+line ${i}`).join('\n')}\n`;
    const tool = (id: string, changes: Extract<TranscriptItem, { kind: 'tool' }>['changes']): Extract<TranscriptItem, { kind: 'tool' }> => ({ id, kind: 'tool', ts, name: 'Edit', hint: 'edit', input: {}, status: 'done', changes });

    store.recordUserMessage(claude, { id: 'u1', kind: 'user', ts, text: 'write it' }, ts);
    store.recordToolCall('code-claude', tool('a', [{ path: 'a.ts', kind: 'update', diff }]), ts);
    store.recordTurn(claude, { id: 'turn1', kind: 'turn', ts, status: 'completed', durationMs: 20_000, costUsd: 3, usage: { inputTokens: 1000, outputTokens: 5000, cacheReadTokens: 894_000, cacheWriteTokens: 0 } }, ts);

    store.recordUserMessage(claude, { id: 'u2', kind: 'user', ts: ts + 1, text: 'again' }, ts + 1);
    store.recordToolCall('code-claude', tool('b', [{ path: 'b.ts', kind: 'update', diff }]), ts + 1);
    // Wrote lines, but the harness reported no counters: nothing to divide them by.
    store.recordTurn(claude, { id: 'turn2', kind: 'turn', ts: ts + 1, status: 'completed', durationMs: 20_000 }, ts + 1);

    store.recordUserMessage(cursor, { id: 'u3', kind: 'user', ts: ts + 2, text: 'edit it' }, ts + 2);
    store.recordToolCall('code-cursor', tool('c', [{ path: 'c.ts', kind: 'update' }]), ts + 2);
    store.recordTurn(cursor, { id: 'turn3', kind: 'turn', ts: ts + 2, status: 'completed', durationMs: 20_000, usage: { inputTokens: 500, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } }, ts + 2);
    // Closing also saves. An open store keeps its database locked, so Windows can't remove the folder.
    await store.close();

    try {
      app = await electron.launch({ ...launchOptions, env: isolatedEnv(userData), timeout: 60_000 });
      const win: Page = await app.firstWindow();
      await openAnalytics(win);
      await win.getByRole('tab', { name: 'Code output' }).click();

      // 150 lines over 900k tokens is 167 lines per million; the cost-only and diff-less turns are out.
      await expect.poll(() => win.locator('.hero-value').innerText()).toBe('167 lines / M tokens');
      const kpi = (label: string) => win.locator('.kpi').filter({ has: win.locator('.kpi-label', { hasText: new RegExp(`^${label}$`) }) }).locator('.kpi-value');
      await expect.poll(() => kpi('Lines written').innerText()).toBe('150');
      await expect.poll(() => kpi('Tokens behind them').innerText()).toBe('900k');
      await expect.poll(() => kpi('Cost per 1k lines').innerText()).toBe('$20.00 / 1k lines');

      const byHarness = win.getByRole('table', { name: 'Code output by harness', exact: true });
      await byHarness.waitFor();
      // Only the harness that wrote code and reported its tokens is rated; Cursor has no rows at all.
      expect(await byHarness.getByRole('columnheader').allTextContents()).toEqual(['Harness', 'Turns with code', 'Lines written', 'Tokens', 'Lines / M tokens', '$ / 1k lines', 'Written by subagents', 'Sample']);
      expect(await byHarness.getByRole('row').filter({ hasText: 'Claude' }).getByRole('cell').allTextContents()).toEqual(['Claude', '1', '150', '900k', '166.7', '$20.00 / 1k lines', '0%', 'n<3']);
      expect(await byHarness.getByRole('row').filter({ hasText: 'Cursor' }).count()).toBe(0);

      // Every turn in range is accounted for, including the two that stayed out of the rate.
      const coverage = win.getByRole('table', { name: 'Code output coverage', exact: true });
      const bucket = (label: string) => coverage.getByRole('row').filter({ hasText: label });
      expect(await bucket('Wrote code and reported tokens').getByRole('cell').allTextContents()).toEqual(['Wrote code and reported tokens', '1', '150', '900k', 'yes']);
      expect(await bucket('Wrote code, reported no tokens').getByRole('cell').allTextContents()).toEqual(['Wrote code, reported no tokens', '1', '150', '—', 'no']);
      expect(await bucket('Changed files without a diff (Cursor)').getByRole('cell').allTextContents()).toEqual(['Changed files without a diff (Cursor)', '1', '0', '—', 'no']);
    } finally {
      await app?.close();
      app = null;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 180_000);
});
