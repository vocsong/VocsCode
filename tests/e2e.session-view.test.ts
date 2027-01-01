/**
 * Electron end-to-end for the session view's layout: a one-row header that carries the working
 * tree's changes, the compact context readout and options menus under the composer, a turn's work behind one
 * chip with its plan still on screen, the title bar's search and Vesta launcher, the sidebar's New
 * session entry, a header that sheds detail in a narrow split pane instead of overflowing it, and the
 * sidebar's activity tray reaching a session that finished unviewed in a collapsed folder, and the
 * sidebar's Recent view listing every folder's sessions in one recency order across a restart, picked
 * from a Projects | Recent switch at the top of the sidebar, with the Archived filter and the New
 * session icon beside it (Standard and Zen), and the bundled playbook skills: first-run install
 * into isolated harness homes, the one-time notice, and the per-harness switch across a restart.
 * Layout cases use seeded sessions and transcripts. The title refresh case runs Pi RPC against
 * a scripted loopback provider, as does Keep computer awake (with a stub power blocker).
 * No provider keys; screenshots land in tests/artifacts/session-view-*.png.
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { offlinePi } from './support/offline-pi';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, type TestContext } from 'vitest';
import { _electron as electron, type ElectronApplication, type Locator, type Page } from 'playwright-core';
import { EXCLUDED_VSTACK_SKILLS } from '../src/main/skill-pack-hash';
import { MCP_BUILTIN_IDS, type ProviderConfig, type SessionMeta, type TranscriptItem } from '../src/shared/types';
import { HARNESSES } from '../src/shared/harness-meta';
import type { PushPayloads } from '../src/shared/ipc';
import { expectQuietWindow, isolatedEnv, openAnalytics, openNewSession, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
let app: ElectronApplication | null = null;

afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = null;
});

const SID = 's_view_e2e';
const OTHER = 's_view_other';
const T = Date.now() - 600_000;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A committed project, then three uncommitted changes: one edit and two new files. */
async function seedProject(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'server.ts'), "export const port = 3000;\n");
  git(dir, 'init', '-q', '-b', 'main');
  // A throwaway fixture: commit under a local identity, whatever the machine has configured.
  git(dir, 'config', 'user.name', 'e2e');
  git(dir, 'config', 'user.email', 'e2e@example.invalid');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'checkout', '-q', '-b', 'feat/rate-limit');
  await fs.writeFile(path.join(dir, 'src', 'server.ts'), "export const port = 3000;\nexport const limit = 100;\n");
  await fs.writeFile(path.join(dir, 'src', 'rate-limit.ts'), 'export const windowMs = 60_000;\nexport const burst = 10;\n');
  await fs.writeFile(path.join(dir, 'src', 'rate-limit.test.ts'), 'export {};\n');
}

/** One finished turn whose work holds a plan update between its steps, edits with diffs and a command. */
function transcript(): TranscriptItem[] {
  return [
    { id: 'u1', kind: 'user', ts: T, text: 'Add rate limiting to the public API.' },
    { id: 'a1', kind: 'assistant', ts: T + 1, text: 'Reading the server first.' },
    { id: 't1', kind: 'tool', ts: T + 2, name: 'Read', hint: 'read', summary: 'src/server.ts', status: 'done', durationMs: 30 },
    { id: 'p1', kind: 'plan', ts: T + 3, entries: [{ content: 'Add the limiter', status: 'in_progress' }, { content: 'Wire it up', status: 'pending' }, { content: 'Test 429', status: 'pending' }] },
    { id: 't2', kind: 'tool', ts: T + 4, name: 'Write', hint: 'edit', summary: 'src/rate-limit.ts', status: 'done', changes: [{ path: 'src/rate-limit.ts', kind: 'add', diff: '--- /dev/null\n+++ b/src/rate-limit.ts\n@@ -0,0 +1,2 @@\n+export const windowMs = 60_000;\n+export const burst = 10;' }] },
    { id: 't3', kind: 'tool', ts: T + 5, name: 'Edit', hint: 'edit', summary: 'src/server.ts', status: 'done', changes: [{ path: 'src/server.ts', kind: 'update', diff: '--- a/src/server.ts\n+++ b/src/server.ts\n@@ -1 +1,2 @@\n export const port = 3000;\n+export const limit = 100;' }] },
    { id: 't4', kind: 'tool', ts: T + 6, name: 'Write', hint: 'edit', summary: 'src/rate-limit.test.ts', status: 'done', changes: [{ path: 'src/rate-limit.test.ts', kind: 'add' }] },
    { id: 'p2', kind: 'plan', ts: T + 7, entries: [{ content: 'Add the limiter', status: 'completed' }, { content: 'Wire it up', status: 'completed' }, { content: 'Test 429', status: 'completed' }] },
    { id: 't5', kind: 'tool', ts: T + 8, name: 'shell', hint: 'execute', summary: 'npm test -- rate-limit', status: 'done', exitCode: 0, durationMs: 4200, output: '6 passed' },
    { id: 'f1', kind: 'assistant', ts: T + 9, text: 'Rate limiting is in place on every `/v1` route.', phase: 'final' },
    { id: 'turn1', kind: 'turn', ts: T + 10, status: 'completed', durationMs: 154_000, costUsd: 0.61, usage: { inputTokens: 48_200, outputTokens: 6_100 } }
  ];
}

const usage = (patch: Partial<SessionMeta['usage']> = {}): SessionMeta['usage'] => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0, ...patch });

/** Overflow of an element's content past its own box, in px; 0 when everything fits. */
const overflowX = (win: Page, selector: string) => win.locator(selector).evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));

async function expectSessionLabel(container: Locator, expected: { harness: SessionMeta['config']['harness']; pill: string; project?: string; name: string }) {
  const label = container.locator('.session-label');
  const pill = label.locator(`:scope > .harness-pill[data-harness="${expected.harness}"]`);
  await pill.waitFor({ timeout: 10_000 });
  const parts = expected.project !== undefined ? [expected.pill, expected.project, '|', expected.name] : [expected.pill, expected.name];
  expect(await label.locator(':scope > span').allTextContents()).toEqual(parts);
  const logo = await pill.evaluate((el) => {
    const svg = el.querySelector<SVGSVGElement>(':scope > svg.harness-logo');
    const { backgroundColor } = getComputedStyle(el);
    const rect = svg?.getBoundingClientRect();
    return { logo: svg?.getAttribute('data-logo') ?? null, backgroundColor, rendered: !!rect && rect.width > 0 && rect.height > 0 };
  });
  expect(logo).toEqual({ logo: expected.harness, backgroundColor: 'rgba(0, 0, 0, 0)', rendered: true });
  return logo;
}

async function expectMenuLeft(menu: Locator, target: Locator): Promise<void> {
  await menu.waitFor();
  const [popup, edge] = await Promise.all([menu.boundingBox(), target.boundingBox()]);
  expect(Math.abs(popup!.x - edge!.x), 'popup aligns with its trigger’s left edge').toBeLessThanOrEqual(1);
  expect(popup!.y + popup!.height, 'popup opens above the trigger').toBeLessThanOrEqual(edge!.y + 1);
}

const desktopEntry = path.join(root, 'out', 'main', 'index.js');

async function launch(userData: string, entry = desktopEntry, extraEnv: Record<string, string> = {}): Promise<Page> {
  const home = path.join(userData, 'home');
  const env = isolatedEnv(userData, {
    HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: path.join(userData, 'claude'), CODEX_HOME: path.join(userData, 'codex'), PI_CODING_AGENT_DIR: path.join(userData, 'pi'),
    ...extraEnv
  });
  for (const key of ['ELECTRON_RENDERER_URL', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GOOGLE_API_KEY']) delete env[key];
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.PI_CODING_AGENT_DIR]) await fs.mkdir(dir, { recursive: true });
  app = await electron.launch({
    executablePath: require('electron') as string,
    // No real credentials: keep the isolated fixture off the macOS login Keychain.
    args: [entry, `--user-data-dir=${userData}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])],
    env,
    timeout: 60_000
  });
  const win = await app.firstWindow();
  await win.waitForSelector('.brand', { timeout: 60_000 });
  await expectQuietWindow(app);
  return win;
}

describe.runIf(enabled)('electron e2e: session view layout', () => {
  it('runs the built-in Housekeep command with a preview, a protected age window, and one checked archive batch', async ({ onTestFinished }) => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-housekeep-ui-')));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const worktrees = path.join(project, '.vocs-code', 'worktrees');
    const clean = path.join(worktrees, 'clean');
    const dirty = path.join(worktrees, 'dirty');
    const stranded = path.join(worktrees, 'stranded');
    const strandedFile = path.join(stranded, 'notes.txt');
    const strandedContents = 'Keep this stranded data.\n';
    const retainedBranch = 'vocscode/stranded';
    const stale = path.join(worktrees, 'stale');
    const staleBranch = 'vocscode/stale';
    onTestFinished(async () => {
      await app?.close().catch(() => undefined);
      app = null;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), 'Fixture.\n');
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.name', 'e2e');
    git(project, 'config', 'user.email', 'e2e@example.invalid');
    git(project, 'add', '--', 'README.md');
    git(project, 'commit', '-qm', 'fixture');
    await fs.mkdir(worktrees, { recursive: true });
    git(project, 'worktree', 'add', '-qb', 'vocscode/report', clean);
    git(project, 'worktree', 'add', '-qb', 'vocscode/draft', dirty);
    await fs.writeFile(path.join(dirty, 'draft.txt'), 'Keep this local file.\n');
    // Leave a real local ref and an ignored directory, but no Git checkout for that branch.
    git(project, 'branch', retainedBranch);
    await fs.mkdir(stranded);
    await fs.appendFile(path.join(project, '.git', 'info', 'exclude'), '\n/.vocs-code/worktrees/stranded/\n');
    await fs.writeFile(strandedFile, strandedContents);
    git(project, 'worktree', 'add', '-qb', staleBranch, stale);
    // Preserve the checkout and backlink bytes, but leave Git's recorded backlink path missing.
    const backlink = path.join(stale, '.git');
    const savedBacklink = path.join(stale, 'retained-backlink');
    const backlinkBytes = await fs.readFile(backlink);
    await fs.rename(backlink, savedBacklink);
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const old = T - 9 * 86_400_000;
    const make = (id: string, title: string, ts: number, cwd = project, worktreeBranch?: string): SessionMeta => ({
      id, title, cwd, worktreeBranch, status: 'idle', config: { projectRoot: project, harness: 'pi', permissionMode: 'ask' },
      createdAt: ts, updatedAt: ts + 3, lastUserMessageAt: ts, usage: usage(), harnessRef: {}
    });
    const archived = { ...make('s_housekeep_archived', 'Previously archived report', old, stranded, retainedBranch), archived: true };
    const rows = [
      make('s_housekeep_current', 'Current session', T),
      make('s_housekeep_recent', 'Recent report', T - 86_400_000),
      make('s_housekeep_five_days', 'Five-day report', T - 5 * 86_400_000),
      make('s_housekeep_old', 'Old finished report', old, clean, 'vocscode/report'),
      make('s_housekeep_dirty', 'Old local draft', old, dirty, 'vocscode/draft'),
      archived
    ];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(rows));
    for (const row of rows) {
      const dir = path.join(userData, 'sessions', row.id);
      const items: TranscriptItem[] = [
        { kind: 'user', id: 'u1', ts: row.createdAt, text: `Deliver ${row.title}.` },
        { kind: 'assistant', id: 'a1', ts: row.createdAt + 1, text: 'Delivered and verified.' },
        { kind: 'turn', id: 't1', ts: row.createdAt + 2, status: 'completed' }
      ];
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'transcript.jsonl'), items.map(item => JSON.stringify(item)).join('\n') + '\n');
    }
    const win = await launch(userData);
    // Exercise the actual Git staging/unregistration flow without littering the real system Trash.
    const trashFixture = path.join(tmp, 'trash-fixture');
    await app!.evaluate(({ shell }, target) => {
      shell.trashItem = original => process.getBuiltinModule('node:fs')!.promises.rename(original, target);
    }, trashFixture);
    await win.locator('[data-session-id="s_housekeep_current"]').click();
    const input = win.locator('.composer-box textarea');
    const dialog = win.getByRole('dialog', { name: 'Housekeep sessions', exact: true });
    const suggestion = win.getByRole('option', { name: /^\/housekeep\b/ });
    await input.pressSequentially('/');
    await suggestion.waitFor({ state: 'visible' });
    await input.pressSequentially('hou');
    await suggestion.waitFor({ state: 'visible' });
    await input.press('Tab');
    expect(await input.inputValue()).toBe('/housekeep ');
    await input.pressSequentially('sessions');
    await input.press('Enter');
    await dialog.getByText(/Activity within the last 7 days/).waitFor();

    const inventoryName = 'Stranded worktrees and branches';
    const inventory = dialog.getByRole('region', { name: inventoryName, exact: true });
    await inventory.getByRole('heading', { name: inventoryName, exact: true }).waitFor();
    const scan = inventory.getByRole('button', { name: 'Scan worktrees and branches', exact: true });
    expect(await scan.isEnabled()).toBe(true);
    await inventory.getByText('Read-only:', { exact: true }).waitFor();
    const findings = inventory.getByRole('list', { name: 'Inventory findings', exact: true });
    expect(await findings.count()).toBe(0);
    const listWorktrees = () => execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: project, encoding: 'utf8' });
    const registrationsBeforeScan = listWorktrees();
    const staleRegistration = registrationsBeforeScan.split('\0\0').map(record => record.split('\0'))
      .find(([entry]) => entry.startsWith('worktree ') && path.normalize(entry.slice('worktree '.length)) === stale);
    expect(staleRegistration, 'Git must mark the fixture registration at this path as prunable').toEqual(expect.arrayContaining([
      `branch refs/heads/${staleBranch}`, expect.stringMatching(/^prunable(?: |$)/)
    ]));
    await scan.click();
    const staleRow = findings.getByRole('listitem').filter({ has: win.getByText(stale, { exact: true }) });
    await staleRow.getByText('Stale registration', { exact: true }).waitFor();
    await staleRow.getByText('Folder on disk: present', { exact: true }).waitFor();
    await staleRow.getByText('Git marks this registration as stale.', { exact: true }).waitFor();
    expect(listWorktrees()).toBe(registrationsBeforeScan);
    expect(await fs.readFile(savedBacklink)).toEqual(backlinkBytes);
    git(project, 'show-ref', '--verify', `refs/heads/${staleBranch}`);
    const folderRow = findings.getByRole('listitem').filter({ has: win.getByText('Unregistered folder', { exact: true }) });
    await folderRow.getByText('Unregistered folder', { exact: true }).waitFor();
    await folderRow.getByText(stranded, { exact: true }).waitFor();
    const branchRow = findings.getByRole('listitem').filter({ has: win.getByText(retainedBranch, { exact: true }) });
    await branchRow.getByText('Retained branch', { exact: true }).waitFor();
    await branchRow.getByText(`Linked session: ${archived.title} (archived)`, { exact: true }).waitFor();
    expect(await inventory.getByRole('checkbox', { includeHidden: true }).count()).toBe(0);

    const archivedIds = async () => (await win.evaluate(() => window.harness.invoke('sessions:list', undefined)))
      .filter(row => row.archived).map(row => row.id).sort();
    const expectStrandedIntact = async () => {
      expect(await fs.readFile(strandedFile, 'utf8')).toBe(strandedContents);
      git(project, 'show-ref', '--verify', `refs/heads/${retainedBranch}`);
    };
    expect(await archivedIds()).toEqual([archived.id]);
    await expectStrandedIntact();

    const fiveDayRow = dialog.getByRole('listitem').filter({ has: win.getByText('Five-day report', { exact: true }) });
    const fiveDayProtected = fiveDayRow.getByText('Protected', { exact: true });
    await fiveDayProtected.waitFor();
    const eligible = dialog.getByRole('checkbox', { name: 'Select Old finished report' });
    expect(await dialog.getByRole('checkbox', { name: 'Select Recent report' }).isDisabled()).toBe(true);
    expect(await dialog.getByRole('checkbox', { name: 'Select Old local draft' }).isDisabled()).toBe(true);
    expect(await eligible.isChecked()).toBe(false);
    await dialog.getByLabel('Conversation excerpts for Old finished report').click();
    await dialog.getByText('Delivered and verified.', { exact: true }).waitFor();
    await eligible.check();
    await dialog.getByRole('button', { name: 'Review selected' }).click();
    await dialog.getByRole('heading', { name: 'Final archive review' }).waitFor();
    await dialog.getByRole('button', { name: 'Back to review' }).click();
    const originalReadme = await fs.readFile(path.join(clean, 'README.md')); // May use CRLF on Windows.
    await dialog.getByRole('button', { name: 'Review selected' }).click();
    await dialog.getByRole('button', { name: 'Confirm archive (1)' }).click();
    await dialog.getByText(/Old finished report.*Archived.*worktree removed/).waitFor();
    await expect(fs.stat(clean)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(trashFixture, 'README.md'))).toEqual(originalReadme);
    expect(await fs.readFile(path.join(dirty, 'draft.txt'), 'utf8')).toBe('Keep this local file.\n');
    git(project, 'show-ref', '--verify', 'refs/heads/vocscode/report');
    expect(await archivedIds()).toEqual([archived.id, 's_housekeep_old']);
    await expectStrandedIntact();
    const current = await fs.readFile(path.join(userData, 'sessions', 's_housekeep_current', 'transcript.jsonl'), 'utf8');
    expect(current).not.toContain('/housekeep');
    expect(await fs.readFile(path.join(userData, 'sessions', 's_housekeep_old', 'transcript.jsonl'), 'utf8')).toContain('Delivered and verified.');
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await input.fill('/housekeep settings');
    await input.press('Enter');
    const days = win.getByRole('spinbutton', { name: 'Protect sessions used in the last (days)' });
    expect(await days.inputValue()).toBe('7');
    await days.fill('14');
    await days.press('Enter');
    await expect.poll(async () => (await win.evaluate(() => window.harness.invoke('settings:get', undefined))).housekeepRecentDays).toBe(14);
    const settingsOnDisk = JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8'));
    expect(settingsOnDisk.housekeepRecentDays).toBe(14);
    await win.getByRole('button', { name: 'Back to workspace', exact: true }).click();

    // The shorter window applies only to this review, not the saved setting.
    await input.fill('/housekeep 3');
    await input.press('Enter');
    await dialog.getByText(/Activity within the last 3 days/).waitFor();
    await dialog.getByText('Age rule for this review only:', { exact: true }).waitFor();
    expect(await dialog.getByRole('checkbox', { name: 'Select Recent report' }).isDisabled()).toBe(true);
    await dialog.getByText(/No utility model is available for Housekeep/).waitFor();
    await fiveDayRow.getByLabel('Conversation excerpts for Five-day report').click();
    const fiveDayPick = fiveDayRow.getByRole('checkbox', { name: 'Select Five-day report' });
    await expect.poll(() => fiveDayPick.isEnabled()).toBe(true);
    expect(await fiveDayPick.isChecked()).toBe(false);
    expect(await dialog.getByRole('button', { name: 'Review selected', exact: true }).isDisabled()).toBe(true);
    expect((await win.evaluate(() => window.harness.invoke('settings:get', undefined))).housekeepRecentDays).toBe(14);
    const settingsAfterOverride = JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8'));
    expect(settingsAfterOverride.housekeepRecentDays).toBe(14);
    await fiveDayPick.check();
    await dialog.getByRole('button', { name: 'Review selected', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Final archive review' }).waitFor();
    await dialog.getByText(/Activity within the last 3 days/).waitFor();
    const closeReview = dialog.getByRole('button', { name: 'Close', exact: true });
    await closeReview.click();
    await dialog.waitFor({ state: 'hidden' });

    await input.fill('/housekeep');
    await input.press('Enter');
    await dialog.getByText(/Activity within the last 14 days/).waitFor();
    await fiveDayProtected.waitFor();
    await closeReview.click();
    await dialog.waitFor({ state: 'hidden' });
    await win.getByRole('button', { name: 'Skills', exact: true }).click();
    await win.getByRole('tab', { name: 'Native & built-in', exact: true }).click();
    await win.getByRole('button', { name: 'Run /housekeep', exact: true }).click();
    await dialog.getByText(/Activity within the last 14 days/).waitFor();
  }, 90_000);

  it('shows a project’s checks from its folder menu without running any, and keeps a corrected target', async ({ onTestFinished }) => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-verification-ui-')));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'shop');
    const mark = path.join(tmp, 'it-ran');
    onTestFinished(async () => {
      await app?.close().catch(() => undefined);
      app = null;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    });
    const trap = `node -e "require('fs').writeFileSync('${mark.replace(/\\/g, '/')}', 'ran')"`;
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'shop', workspaces: ['packages/*'], scripts: { preinstall: trap, prepare: trap, lint: `eslint . && ${trap}`, typecheck: `tsc --noEmit && ${trap}`, build: trap, test: `vitest run && ${trap}`, 'test:live': `vitest run live && ${trap}` } }),
      'package-lock.json': '{}', 'AGENTS.md': 'Rules.\n',
      '.github/workflows/ci.yml': 'name: Checks\non:\n  pull_request:\njobs:\n  all:\n    steps:\n      - run: npm run lint\n      - run: npm test\n',
      'packages/web/package.json': JSON.stringify({ name: '@shop/web', scripts: { e2e: 'playwright test' } }),
      'services/worker/Cargo.toml': '[package]\n'
    };
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(project, file)), { recursive: true });
      await fs.writeFile(path.join(project, file), text);
    }
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.name', 'e2e');
    git(project, 'config', 'user.email', 'e2e@example.invalid');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'fixture');
    git(project, 'branch', 'develop');
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const row: SessionMeta = { id: 's_shop', title: 'Shop session', cwd: project, status: 'idle', config: { projectRoot: project, harness: 'pi', permissionMode: 'ask' }, createdAt: T, updatedAt: T, lastUserMessageAt: T, usage: usage(), harnessRef: {} };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([row]));
    // A check whose program is missing is not suggested, so the list must not depend on this computer having Cargo.
    const bin = path.join(tmp, 'bin');
    await fs.mkdir(bin);
    if (process.platform === 'win32') await fs.writeFile(path.join(bin, 'cargo.cmd'), `@echo ran>"${mark}"\r\n`);
    else await fs.writeFile(path.join(bin, 'cargo'), `#!/bin/sh\necho ran > '${mark}'\n`, { mode: 0o755 });
    const win = await launch(userData, desktopEntry, { PATH: [bin, process.env.PATH].join(path.delimiter) });
    const open = async () => {
      await win.locator('.project-header', { hasText: 'shop' }).click({ button: 'right' });
      await win.getByRole('menuitem', { name: 'Verification' }).click();
      const view = win.getByTestId('project-verification');
      await view.getByTestId('project-checks').waitFor();
      return view;
    };
    const view = await open();
    expect(await view.getByTestId('project-mode').getAttribute('data-mode')).toBe('off');
    expect(await view.getByTestId('project-mode').textContent()).toContain('Advisory');
    expect(await view.getByTestId('project-policy').getAttribute('data-state')).toBe('none');
    expect(await view.getByTestId('project-starter').locator('li').allTextContents()).toEqual(['npm run lint', 'npm run typecheck', 'cargo check in services/worker', 'npm run build', 'npm run test', 'cargo test in services/worker']);
    expect(await view.getByTestId('project-part').evaluateAll((parts) => parts.map((part) => part.getAttribute('data-folder')))).toEqual(['', 'packages/web', 'services/worker']);
    expect(await view.locator('[data-testid="project-part"][data-folder="packages/web"]').textContent()).toContain('npm run e2e');
    const target = view.getByLabel('Likely target');
    expect(await target.inputValue()).toBe('develop');
    for (const [theme, width] of [['dark', 1280], ['light', 1280], ['light', 900]] as const) {
      await app!.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, 1000), width);
      await win.evaluate(async (value) => { await (window as unknown as { harness: { invoke(channel: string, request: unknown): Promise<unknown> } }).harness.invoke('settings:update', { theme: value }); }, theme);
      await win.locator(`html[data-theme='${theme}']`).waitFor({ state: 'attached' });
      await expect.poll(() => view.evaluate((el) => el.scrollWidth - el.clientWidth), { message: `no sideways overflow at ${width}` }).toBeLessThanOrEqual(1);
      await win.screenshot({ path: path.join(shots, `session-view-verification-${theme}-${width}.png`) });
    }
    await target.selectOption('main');
    await view.getByRole('button', { name: 'Use what was found' }).waitFor();
    await win.keyboard.press('Escape');
    await view.waitFor({ state: 'detached' });
    expect(await (await open()).getByLabel('Likely target').inputValue()).toBe('main');
    // Neither opening the project nor its view started anything of it, or changed it.
    expect(await fs.access(mark).then(() => true, () => false)).toBe(false);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: project, encoding: 'utf8' })).toBe('');
  });

  it('reopens setup from Home without creating a session or changing the returning user’s defaults', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-home-setup-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const win = await launch(userData);
    const before = await win.evaluate(() => window.harness.invoke('settings:get', undefined));
    const open = win.locator('.welcome').getByRole('button', { name: 'Setup guide', exact: true });
    await open.click();
    const guide = win.getByRole('dialog', { name: 'Welcome to Vocs Code', exact: true });
    await guide.getByRole('heading', { name: 'What would you like to use?', exact: true }).waitFor();
    await fs.mkdir(shots, { recursive: true });
    await win.screenshot({ path: path.join(shots, 'session-view-05-home-setup.png') });
    await guide.getByRole('button', { name: 'Close', exact: true }).click();
    await guide.waitFor({ state: 'hidden' });
    await expect.poll(() => open.evaluate((el) => el === document.activeElement)).toBe(true);
    const after = await win.evaluate(() => window.harness.invoke('settings:get', undefined));
    expect(after.onboardingDone).toBe(true);
    expect(after.defaultHarness).toBe(before.defaultHarness);
    expect(after.defaultModelByHarness).toEqual(before.defaultModelByHarness);
    expect(await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).toEqual([]);

    // The read-only inventory is also available when there are no sessions to archive.
    await win.getByRole('button', { name: 'Skills', exact: true }).click();
    await win.getByRole('tab', { name: 'Native & built-in', exact: true }).click();
    await win.getByRole('button', { name: 'Run /housekeep', exact: true }).click();
    const dialog = win.getByRole('dialog', { name: 'Housekeep sessions', exact: true });
    await dialog.getByText('No sessions to review.', { exact: true }).waitFor();
    const inventory = dialog.getByRole('region', { name: 'Stranded worktrees and branches', exact: true });
    expect(await inventory.getByRole('button', { name: 'Scan worktrees and branches', exact: true }).isEnabled()).toBe(true);
  }, 60_000);

  async function skillPackFixture(onTestFinished: TestContext['onTestFinished']) {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-skill-pack-')));
    onTestFinished(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const skills = { claude: path.join(userData, 'claude', 'skills'), codex: path.join(userData, 'codex', 'skills'), pi: path.join(userData, 'pi', 'skills') };
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    // The user's own skill that happens to share a bundled name: never overwritten.
    await fs.mkdir(path.join(skills.claude, 'vgrill'), { recursive: true });
    await fs.writeFile(path.join(skills.claude, 'vgrill', 'SKILL.md'), 'my own grill\n');
    return { userData, skills, launchSkills: () => launch(userData, desktopEntry, { VOCS_CODE_SKILL_SYNC: '1' }) };
  }

  it('defaults to Claude with its name clash when Manage opens populated Claude and Codex skill inventories', async ({ onTestFinished }) => {
    const { launchSkills } = await skillPackFixture(onTestFinished);
    const win = await launchSkills();
    const notice = win.getByRole('dialog', { name: 'Playbook skills added', exact: true });
    await notice.getByRole('button', { name: 'Manage', exact: true }).click();
    await notice.waitFor({ state: 'hidden' });
    const panel = win.getByRole('tabpanel', { name: 'Native & built-in', exact: true });
    for (const name of [/^Claude Agent SDK/, /^Codex/]) {
      await panel.getByRole('button', { name }).getByText(/^[1-9]\d*$/).waitFor();
    }
    // No harness click: assert the winner once the async inventory selects a tab.
    const selected = panel.locator('.skills-tabs .atab.active');
    await selected.waitFor();
    expect(await selected.textContent(), 'Manage defaults to Claude with both inventories populated').toMatch(/^Claude Agent SDK/);
    await panel.getByTestId('skill-pack-claude').getByText(/1 name clash \(left alone\)/).waitFor();
  }, 60_000);

  it('installs the playbook skills into isolated harness homes, announces them once, and switches a harness off and on', async ({ onTestFinished }) => {
    const { userData, skills, launchSkills } = await skillPackFixture(onTestFinished);
    const exists = (p: string) => fs.stat(p).then(() => true, () => false);

    let win = await launchSkills();
    const notice = win.getByRole('dialog', { name: 'Playbook skills added', exact: true });
    await notice.waitFor();
    for (const label of ['Claude Agent SDK', 'Codex', 'Pi']) await notice.getByText(label, { exact: false }).first().waitFor();
    await fs.mkdir(shots, { recursive: true });
    await win.screenshot({ path: path.join(shots, 'session-view-07-skill-pack-notice.png') });
    expect(await fs.readFile(path.join(skills.claude, 'vfeature', 'SKILL.md'), 'utf8')).toContain('name: vfeature');
    expect(await exists(path.join(skills.codex, 'vverify', 'benchmark.md'))).toBe(true);
    expect(await exists(path.join(skills.pi, 'vcore', 'CREDITS.md'))).toBe(true);
    expect(await fs.readFile(path.join(skills.claude, 'vgrill', 'SKILL.md'), 'utf8')).toBe('my own grill\n');

    // Click Codex on the first paint of the asynchronous inventory, before a stale default-tab
    // effect can steal the click. A Playwright click after the panel settles misses that race.
    await win.evaluate(() => {
      const observer = new MutationObserver(() => {
        const codex = [...document.querySelectorAll<HTMLButtonElement>('.skills-library-panel .skills-tabs button')]
          .find((button) => button.textContent?.startsWith('Codex'));
        if (!codex) return;
        observer.disconnect();
        codex.click();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    // Manage → Skills, native library; the notice is gone for good.
    await notice.getByRole('button', { name: 'Manage', exact: true }).click();
    await notice.waitFor({ state: 'hidden' });
    expect(await win.getByRole('tab', { name: 'Native & built-in', exact: true }).getAttribute('aria-selected')).toBe('true');
    await expect.poll(async () => JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')).skillPack?.noticeSeen).toBe(true);
    const codexTab = win.getByRole('tabpanel', { name: 'Native & built-in', exact: true }).getByRole('button', { name: /^Codex/ });
    const claudePack = win.getByTestId('skill-pack-claude');
    const codexPack = win.getByTestId('skill-pack-codex');
    await codexPack.or(claudePack).waitFor(); // A switch must have loaded whichever tab won.
    expect(await codexTab.evaluate((tab) => tab.classList.contains('active')), 'the first inventory response keeps the Codex click').toBe(true);
    const codexSwitch = codexPack.getByRole('checkbox', { name: 'Vocs playbooks for Codex', exact: true });
    expect(await codexSwitch.isChecked()).toBe(true);
    await codexPack.locator('label.toggle').click();
    await expect.poll(() => codexSwitch.isChecked()).toBe(false);
    await codexPack.getByText(/Off — Vocs Code keeps no playbook skills here/).waitFor();
    // The count changes only after the saved switch triggers a second inventory response.
    await codexTab.getByText('0', { exact: true }).waitFor();
    expect(await codexTab.evaluate((tab) => tab.classList.contains('active')), 'the late inventory refresh keeps Codex selected').toBe(true);
    expect(await codexSwitch.isChecked()).toBe(false);
    expect(await exists(path.join(skills.codex, 'vfeature'))).toBe(false);
    expect(JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')).skillPack.disabled).toEqual(['codex']);
    expect(await exists(path.join(skills.claude, 'vfeature', 'SKILL.md'))).toBe(true);
    await win.screenshot({ path: path.join(shots, 'session-view-08-skill-pack-switch.png') });

    // Restart without the early click: Claude still opens by default and shows the name clash.
    // Startup sync skips the disabled Codex pack and the notice stays dismissed.
    await app?.close();
    win = await launchSkills();
    await win.getByRole('button', { name: 'Skills', exact: true }).click();
    await win.getByRole('tab', { name: 'Native & built-in', exact: true }).click();
    await win.getByTestId('skill-pack-claude').getByText(/1 name clash \(left alone\)/).waitFor();
    await win.locator('.skills-tabs .atab', { hasText: 'Codex' }).click();
    const again = win.getByTestId('skill-pack-codex');
    expect(await again.getByRole('checkbox', { name: 'Vocs playbooks for Codex', exact: true }).isChecked()).toBe(false);
    expect(await exists(path.join(skills.codex, 'vfeature'))).toBe(false);
    expect(await win.getByRole('dialog', { name: 'Playbook skills added', exact: true }).count()).toBe(0);
    await again.locator('label.toggle').click();
    const packSize = (await fs.readdir(path.join(root, 'node_modules', 'vstack', 'skills')))
      .filter((n) => /^v[a-z]+$/.test(n) && !EXCLUDED_VSTACK_SKILLS.has(n)).length;
    await again.getByText(`${packSize} of ${packSize} installed`).waitFor();
    expect(await exists(path.join(skills.codex, 'vfeature', 'SKILL.md'))).toBe(true);
  }, 120_000);

  it('refreshes the automatic session title after each successful Pi turn using the utility model', async ({ onTestFinished }) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-session-title-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const providerId = 'title-fixture';
    const chatModel = 'fixture-chat';
    const utilityModel = 'fixture-utility';
    type Completion = { model: string; stream?: boolean; messages: { role: string; content: string }[] };
    const requests: { body: Completion; response: ServerResponse }[] = [];
    // Hold replies until the test has observed the state that precedes each one.
    const server = createServer((req, response) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        response.writeHead(404).end();
        return;
      }
      let json = '';
      req.setEncoding('utf8').on('data', (chunk: string) => { json += chunk; });
      req.on('end', () => {
        try {
          requests.push({ body: JSON.parse(json) as Completion, response });
        } catch {
          response.writeHead(400).end();
        }
      });
    });
    onTestFinished(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Title fixture did not bind a TCP address');
    const provider: ProviderConfig = {
      id: providerId, kind: 'lmstudio', name: 'Scripted title fixture', enabled: true, hasApiKey: false,
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      models: [chatModel, utilityModel].map((id) => ({ id, provider: providerId, displayName: id }))
    };
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      defaultHarness: 'pi', defaultModelByHarness: { pi: { provider: providerId, model: chatModel } },
      binaries: await offlinePi(userData, [provider.models[0]], address.port),
      providers: [provider], utilityModel: { provider: providerId, model: utilityModel },
      agent: { enabled: false }, knowledge: { prime: false, autoDistill: false }, mcpDisabledBuiltins: MCP_BUILTIN_IDS,
      // The 1024x768 screen of GitHub's Windows runners: the header title must stay visible when squeezed.
      windowBounds: { x: 0, y: 0, width: 1024, height: 728 }
    }));
    const win = await launch(userData);
    const row = win.getByTestId('session-row');
    const header = win.getByTestId('session-title');
    const expectTitle = async (title: string) => {
      await header.and(win.getByText(title, { exact: true })).waitFor({ timeout: 10_000 });
      await row.getByText(title, { exact: true }).waitFor({ timeout: 10_000 });
    };
    const request = async (model: string, count: number) => {
      const matching = () => requests.filter(({ body }) => body.model === model);
      await expect.poll(() => matching().length, { timeout: 10_000, message: `${model} request ${count}` }).toBe(count);
      return matching()[count - 1]!;
    };
    const reply = ({ body, response }: (typeof requests)[number], text: string) => {
      if (body.stream) {
        const chunk = (delta: Record<string, string>, finish_reason: 'stop' | null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
      }
    };

    const firstPrompt = 'Please investigate the settings panel rendering issue';
    const openingTitle = 'Investigate settings rendering';
    await openNewSession(win);
    await win.getByPlaceholder('What should the agent do?').fill(firstPrompt);
    await win.getByRole('button', { name: /^Start session/ }).click({ timeout: 20_000 });
    await expectTitle('Please investigate the settings panel rendering…');
    const id = await row.getAttribute('data-session-id');
    if (!id) throw new Error('New session row has no session id');
    const opening = await request(utilityModel, 1);
    expect(opening.body.stream).not.toBe(true);
    expect(opening.body.messages).toContainEqual({ role: 'user', content: firstPrompt });
    reply(opening, openingTitle);
    await expectTitle(openingTitle);

    const turns = [
      { prompt: firstPrompt, replyText: 'The orange badge uses the wrong color.', title: 'Fix orange badge color' },
      { prompt: 'Now look at the banner', replyText: 'The green banner needs a visual test.', title: 'Test green banner' }
    ];
    let previousTitle = openingTitle;
    for (const [i, turn] of turns.entries()) {
      if (i > 0) {
        await win.getByPlaceholder(/^Message the agent/).fill(turn.prompt);
        await win.getByRole('button', { name: 'Send', exact: true }).click();
      }
      const chat = await request(chatModel, i + 1);
      expect(chat.body.stream).toBe(true);
      expect(chat.body.messages.at(-1)).toEqual({ role: 'user', content: turn.prompt });
      // No refresh can have been requested while this turn is still waiting for its assistant reply.
      expect(requests.filter(({ body }) => body.model === utilityModel)).toHaveLength(i + 1);
      reply(chat, turn.replyText);

      // A held utility response must not delay the turn's transition to idle.
      await expect.poll(() => win.evaluate(async (sessionId) => {
        const meta = await window.harness.invoke('sessions:get', { id: sessionId });
        const items = await window.harness.invoke('sessions:transcript', { id: sessionId });
        return {
          status: meta?.status,
          turns: items.flatMap((item) => item.kind === 'turn' ? [item.status] : []),
          replies: items.flatMap((item) => item.kind === 'assistant' ? [item.text] : [])
        };
      }, id), { timeout: 10_000 }).toEqual({
        status: 'idle', turns: turns.slice(0, i + 1).map(() => 'completed'),
        replies: turns.slice(0, i + 1).map(({ replyText }) => replyText)
      });
      const refresh = await request(utilityModel, i + 2);
      expect(refresh.body.stream).not.toBe(true);
      expect(refresh.body.messages.find(({ role }) => role === 'system')?.content).toMatch(/\btitle\b.*\b(?:concise|short|\d+ words)\b|\b(?:concise|short)\b.*\btitle\b/i);
      expect(refresh.body.messages).toContainEqual({
        role: 'user', content: `Current title: ${previousTitle}\nLatest assistant reply: ${turn.replyText}`
      });
      await expectTitle(previousTitle);
      reply(refresh, turn.title);
      await expectTitle(turn.title);
      previousTitle = turn.title;
    }
    expect(requests.map(({ body }) => body.model)).toHaveLength(5);
  }, 90_000);

  it('keeps the host awake only for opted-in work and resets on quit/relaunch (stub power API)', async ({ onTestFinished }) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-keep-awake-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const entry = path.join(tmp, 'main.mjs');
    const trace = path.join(tmp, 'power.jsonl');
    const requests: ServerResponse[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Working"},"finish_reason":null}]}\n\n');
        requests.push(res);
      });
    });
    onTestFinished(async () => {
      await app?.close().catch(() => undefined);
      app = null;
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Keep-awake fixture did not bind a TCP address');

    // Replace both methods before importing the real app: even a startup regression cannot reach
    // the workstation's power API. The trace survives app.quit() and records actual main calls.
    await fs.writeFile(entry, `
import { powerSaveBlocker } from 'electron';
import { appendFileSync } from 'node:fs';
let id = 0;
const append = (...entry) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(entry) + '\\n');
const start = (type) => { append('start', ++id, type); return id; };
const stop = (blockerId) => append('stop', blockerId);
powerSaveBlocker.start = start;
powerSaveBlocker.stop = stop;
if (powerSaveBlocker.start !== start || powerSaveBlocker.stop !== stop) throw Error('Power blocker was not stubbed');
await import(${JSON.stringify(pathToFileURL(desktopEntry).href)});
`);
    await fs.writeFile(trace, '');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    const model = { provider: 'awake-fixture', model: 'fixture-chat' };
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      binaries: await offlinePi(userData, [{ provider: model.provider, id: model.model, displayName: 'Fixture' }], address.port),
      providers: [{ id: model.provider, kind: 'lmstudio', name: 'Power fixture', enabled: true, hasApiKey: false,
        baseUrl: `http://127.0.0.1:${address.port}/v1`, models: [{ provider: model.provider, id: model.model, displayName: 'Fixture' }] }],
      agent: { enabled: false }, knowledge: { prime: false, autoDistill: false }, mcpDisabledBuiltins: MCP_BUILTIN_IDS
    }));
    const session: SessionMeta = {
      id: 's_keep_awake', title: 'Power fixture', createdAt: T, updatedAt: T, cwd: project, status: 'idle', harnessRef: {},
      config: { harness: 'pi', projectRoot: project, permissionMode: 'ask', model, useWorktree: false }, usage: usage()
    };
    const index = path.join(userData, 'sessions.json');
    await fs.writeFile(index, JSON.stringify([session]));
    const calls = async (): Promise<(['start', number, string] | ['stop', number])[]> =>
      (await fs.readFile(trace, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const held = async () => {
      const live = new Set<number>();
      for (const [action, id, type] of await calls()) {
        if (action === 'start') {
          expect(type).toBe('prevent-app-suspension');
          expect(live.size).toBe(0);
          live.add(id);
        } else expect(live.delete(id)).toBe(true);
      }
      return [...live];
    };
    const open = async (relaunch = false) => {
      const win = await launch(userData, entry);
      // Zen starts with the sidebar collapsed, and restores the already-open session by itself.
      if (!relaunch) await win.locator('[data-session-id="s_keep_awake"]').click();
      const toggle = win.locator('.run-controls').getByRole('switch', { name: 'Keep computer awake' });
      await toggle.waitFor();
      await expect.poll(() => toggle.isEnabled()).toBe(true);
      expect(await win.locator('.header').getByRole('switch', { name: 'Keep computer awake' }).count()).toBe(0);
      return { win, toggle };
    };
    let { win, toggle } = await open();
    const choice = () => toggle.getAttribute('aria-checked');
    const status = () => win.evaluate(async id => (await window.harness.invoke('sessions:get', { id }))?.status, session.id);
    const send = async (text: string, count: number) => {
      await win.getByPlaceholder(/^(Message the agent|Ask anything)/).fill(text);
      await win.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(count);
      await expect.poll(status).toBe('running');
    };
    const finish = async (count: number) => {
      requests[count - 1]!.end('data: {"choices":[{"index":0,"delta":{"content":" done."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      await expect.poll(status).toBe('idle');
      await expect.poll(held).toEqual([]);
    };

    expect(await choice()).toBe('false');
    await toggle.click();
    await expect.poll(choice).toBe('true');
    expect(await calls()).toEqual([]);
    await send('First turn', 1);
    await expect.poll(async () => (await held()).length).toBe(1);
    await finish(1);
    expect(await choice()).toBe('true');

    await send('Second turn', 2);
    await expect.poll(async () => (await held()).length).toBe(1);
    await toggle.click();
    await expect.poll(choice).toBe('false');
    await expect.poll(held).toEqual([]);
    expect(await status()).toBe('running');
    await finish(2);

    await toggle.click();
    await expect.poll(choice).toBe('true');
    await send('Quit while working', 3);
    const [quitId] = await held();
    expect(quitId).toBeDefined();
    const beforeQuit = await calls();
    await app!.close();
    app = null;
    expect(await calls()).toEqual([...beforeQuit, ['stop', quitId]]);
    expect(JSON.parse(await fs.readFile(index, 'utf8'))[0]).not.toHaveProperty('keepAwake');

    // Exercise the same switch in Zen on process relaunch.
    const settingsFile = path.join(userData, 'settings.json');
    const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    await fs.writeFile(settingsFile, JSON.stringify({ ...saved, uiMode: 'zen' }));
    ({ win, toggle } = await open(true));
    expect(await win.locator('html').getAttribute('data-ui')).toBe('zen');
    expect(await choice()).toBe('false');
    const beforeUnarmedTurn = await calls();
    await send('After restart', 4);
    await finish(4);
    expect(await calls()).toEqual(beforeUnarmedTurn);
  }, 90_000);

  it('carries changes, run controls, plan, search, Vesta and New session where the redesign puts them, and fits a narrow pane', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-session-view-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await seedProject(project);
    // A deliberately small window, like a CI runner's display (a window cannot outgrow its screen):
    // the page size is pinned after launch, so the layout under test never depends on the machine.
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { theme: 'dark', windowBounds: { width: 1024, height: 768 }, agent: { enabled: true, collapsed: true } }));
    const sessions: SessionMeta[] = [
      {
        id: SID,
        title: 'Add rate limiting to the public API',
        createdAt: T,
        updatedAt: T + 10,
        lastUserMessageAt: T,
        config: { harness: 'claude', projectRoot: project, permissionMode: 'accept-edits', model: { provider: 'anthropic', model: 'claude-opus-5-5' } },
        cwd: project,
        status: 'idle',
        harnessRef: {},
        usage: usage({ inputTokens: 48_200, outputTokens: 6_100, costUsd: 0.84, turns: 1, contextTokens: 64_000, contextWindow: 200_000 })
      },
      {
        id: OTHER,
        title: 'Fix flaky auth refresh test',
        createdAt: T - 1000,
        updatedAt: T - 1000,
        lastUserMessageAt: T - 1000,
        config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
        cwd: project,
        status: 'idle',
        harnessRef: {},
        usage: usage()
      }
    ];
    for (const { id, name } of HARNESSES) {
      if (id === 'claude' || id === 'native') continue;
      sessions.push({
        ...sessions[1]!,
        id: `s_view_${id}`,
        title: `Existing ${name} session`,
        updatedAt: T - 2000,
        lastUserMessageAt: T - 2000,
        config: { harness: id, projectRoot: project, permissionMode: 'ask' }
      });
    }
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
    for (const s of sessions) {
      await fs.mkdir(path.join(userData, 'sessions', s.id), { recursive: true });
      const items = s.id === SID ? transcript() : [{ id: 'u1', kind: 'user', ts: T - 1000, text: s.title } as TranscriptItem];
      await fs.writeFile(path.join(userData, 'sessions', s.id, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
    }

    const win = await launch(userData);
    // Wide enough for every header item: 1600 − sidebar − side panel leaves the pane ~900px.
    await win.setViewportSize({ width: 1600, height: 1000 });
    await fs.mkdir(shots, { recursive: true });
    const claude = { harness: 'claude', pill: 'Claude', project: 'project', name: sessions[0]!.title } as const;
    const native = { harness: 'native', pill: 'Native', project: 'project', name: sessions[1]!.title } as const;
    const claudeRow = win.locator(`[data-session-id="${SID}"]`);
    const nativeRow = win.locator(`[data-session-id="${OTHER}"]`);
    await claudeRow.click();
    await win.locator('.work-head').waitFor({ timeout: 30_000 });
    const claudeColors = await expectSessionLabel(claudeRow, { harness: claude.harness, pill: claude.pill, name: claude.name });
    const nativeColors = await expectSessionLabel(nativeRow, { harness: native.harness, pill: native.pill, name: native.name });
    expect(await claudeRow.locator('.session-label-project, .session-label-separator').count()).toBe(0);
    const logos = await win.locator('.session-row .harness-pill').evaluateAll((pills) => pills.map((pill) => {
      const svg = pill.querySelector<SVGSVGElement>(':scope > svg.harness-logo');
      const { backgroundColor } = getComputedStyle(pill);
      const pillRect = pill.getBoundingClientRect();
      const rect = svg?.getBoundingClientRect();
      const markup = (svg?.innerHTML ?? '').replace(/id="[^"]+"/g, 'id="X"').replace(/url\(#[^)]+\)/g, 'url(#X)');
      return {
        harness: pill.getAttribute('data-harness'),
        logo: svg?.getAttribute('data-logo') ?? null,
        backgroundColor,
        slotWidth: Math.round(pillRect.width),
        rendered: !!rect && rect.width > 0 && rect.height > 0,
        markup
      };
    }));
    expect(logos.map((pill) => pill.harness).sort((a, b) => ((a ?? '') < (b ?? '') ? -1 : (a ?? '') > (b ?? '') ? 1 : 0))).toEqual([...HARNESSES.map((harness) => harness.id), 'native'].sort());
    expect(logos.every((pill) => pill.backgroundColor === 'rgba(0, 0, 0, 0)' && pill.rendered && pill.logo === pill.harness)).toBe(true);
    expect(new Set(logos.map((pill) => pill.slotWidth)).size, 'all harness logos align on one column').toBe(1);
    expect(new Set(logos.map((pill) => pill.markup)).size).toBe(HARNESSES.length + 1);

    // One header row: identity on the left, the working tree's changes and the actions on the right.
    const head = win.locator('.pane.active .header');
    const titleRow = head.locator('.header-title');
    expect(await expectSessionLabel(titleRow, claude)).toEqual(claudeColors);
    const projectClipping = await titleRow.locator('.session-label-project').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(projectClipping, 'project stays readable in the header with a long session name').toBeLessThanOrEqual(1);
    // innerText reads a hidden element's text too, so every header item is first waited on as visible.
    const crumbs = titleRow.locator('.header-crumbs');
    await crumbs.waitFor({ state: 'visible', timeout: 30_000 });
    // The folder crumb renders first; the branch arrives with the session's git summary, which
    // loads asynchronously, so wait for it rather than reading the crumbs once.
    await crumbs.getByText('feat/rate-limit', { exact: true }).waitFor({ timeout: 30_000 });
    expect(await crumbs.innerText()).toContain('feat/rate-limit');
    expect(await head.locator('.header-controls').count()).toBe(0);
    expect(await head.getAttribute('data-width')).toBe('wide');
    const changes = titleRow.locator('.header-changes');
    await changes.waitFor({ state: 'visible', timeout: 30_000 });
    await expect.poll(() => changes.innerText(), { timeout: 30_000 }).toContain('3 files');
    expect(await changes.locator('.add').innerText()).toBe('+4'); // +1 in server.ts, +2 and +1 in the new files
    expect(await changes.locator('.del').innerText()).toBe('−0');
    await win.screenshot({ path: path.join(shots, 'session-view-01-default.png') });
    await win.evaluate(() => window.harness.invoke('settings:update', { theme: 'light' }));
    await expect.poll(() => win.locator('html').getAttribute('data-scheme')).toBe('light');
    await win.screenshot({ path: path.join(shots, 'session-view-01-default-light.png') });
    await win.evaluate(() => window.harness.invoke('settings:update', { theme: 'dark' }));
    await expect.poll(() => win.locator('html').getAttribute('data-scheme')).toBe('dark');

    // The turn's work is one chip with its tally, and the latest plan stays on screen while collapsed.
    const work = win.locator('.work-head');
    expect(await work.innerText()).toMatch(/Worked for 2m 34s[\s\S]*5 steps[\s\S]*3 files changed/);
    expect(await win.locator('.plan-card').count()).toBe(1);
    expect(await win.locator('.plan-progress').innerText()).toBe('3 of 3 done');
    expect(await win.locator('.tool-card').count()).toBe(0);
    await work.click();
    expect(await win.locator('.plan-card').count()).toBe(1);
    expect(await win.locator('.tool-card').count()).toBe(5);
    expect(await win.locator('.tool-card .badge').count()).toBe(0); // every step succeeded
    expect(await win.locator('.tool-card', { hasText: 'src/server.ts' }).filter({ has: win.locator('.diff-stat') }).locator('.add').innerText()).toBe('+1');
    await win.screenshot({ path: path.join(shots, 'session-view-02-work.png') });
    await work.click();

    // The changes chip opens Changes; the provider/model and context stay visible, spend lives in options.
    await changes.click();
    await win.locator('.panel-tab.active', { hasText: 'Changes' }).waitFor({ timeout: 10_000 });
    await win.locator('.changes').waitFor({ timeout: 10_000 });
    const composer = win.locator('.pane.active .composer');
    const model = composer.getByRole('button', { name: /^Model:/ });
    expect(await model.locator('.pill-text').innerText()).toMatch(/^anthropic\/(claude-opus-5-5|Opus 5\.5)/i);
    expect(await model.locator('.pill-effort').innerText()).toBe('default');
    expect(await model.getAttribute('aria-label')).toContain('anthropic/claude-opus-5-5');
    const meter = composer.getByRole('button', { name: 'Session usage' });
    expect(await meter.innerText()).toBe('32%');
    expect(await composer.getByRole('button', { name: 'More session controls' }).count()).toBe(0);
    const permission = composer.getByRole('button', { name: 'Permission mode: Edits' });
    for (const pill of [model, permission]) {
      const endGap = await pill.evaluate((el) => el.getBoundingClientRect().right - el.lastElementChild!.getBoundingClientRect().right);
      expect(endGap, 'only padding follows the chevron on a wide composer').toBeLessThanOrEqual(12);
    }
    const menu = composer.getByRole('menu');
    await model.click();
    await expectMenuLeft(menu, model);
    // The wider model panel still starts at the pill and opens its search for typing.
    expect(await menu.getByRole('textbox', { name: 'Search models' }).evaluate((el) => el === document.activeElement)).toBe(true);
    await win.screenshot({ path: path.join(shots, 'session-view-08-model-menu.png') });
    await win.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await permission.click();
    await expectMenuLeft(menu, permission);
    await win.screenshot({ path: path.join(shots, 'session-view-05-permission.png') });
    await composer.getByRole('menuitem', { name: /Ask before acting/ }).click();
    await expect.poll(async () => (await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).find((s: SessionMeta) => s.id === SID)?.config.permissionMode).toBe('ask');
    await composer.getByRole('button', { name: 'Permission mode: Ask' }).waitFor({ timeout: 10_000 });
    await composer.getByRole('button', { name: 'Composer options', exact: true }).click();
    const usageItem = win.getByRole('menuitem', { name: /Session usage/ });
    expect(await usageItem.innerText()).toContain('$0.84');
    await usageItem.click();
    await win.locator('.panel-tab.active', { hasText: 'Usage' }).waitFor({ timeout: 10_000 });
    await win.keyboard.press('Escape');

    // The title bar and the palette it opens use the same labels as the sidebar.
    const search = win.locator('.titlebar-search');
    expect(await expectSessionLabel(search, claude)).toEqual(claudeColors);
    await search.click();
    await win.getByPlaceholder('Type a command or session name…').waitFor({ timeout: 10_000 });
    expect(await expectSessionLabel(win.locator('.palette-item', { hasText: claude.name }), claude)).toEqual(claudeColors);
    expect(await expectSessionLabel(win.locator('.palette-item', { hasText: native.name }), native)).toEqual(nativeColors);
    await win.screenshot({ path: path.join(shots, 'session-view-palette.png') });
    await win.keyboard.press('Escape');
    await expect.poll(() => win.locator('.palette').count()).toBe(0);

    // The sidebar's New session opens the Ctrl+Shift+N dialog on the open session's folder. That the
    // dialog mounts at all proves no native folder picker was raised (it would block app:pickFolder).
    await win.locator('.sidebar-new').click();
    await win.waitForSelector('.ns-root', { timeout: 10_000 });
    expect((await win.locator('.ns-root').innerText()).replace(/\\/g, '/')).toBe(project.replace(/\\/g, '/'));
    expect(await win.locator('.palette').count()).toBe(0);
    await win.locator('.modal').getByRole('button', { name: 'Cancel' }).click();
    await win.waitForSelector('.modal', { state: 'detached', timeout: 10_000 });

    // Replace only the OS chooser; the shortcut, IPC handler and New Session dialog are real.
    await app!.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await win.keyboard.press('ControlOrMeta+n');
    await win.waitForSelector('.ns-root', { timeout: 10_000 });
    expect((await win.locator('.ns-root').innerText()).replace(/\\/g, '/')).toBe(project.replace(/\\/g, '/'));
    await win.screenshot({ path: path.join(shots, 'session-view-09-new-session-shortcut.png') });
    await win.locator('.modal').getByRole('button', { name: 'Cancel' }).click();
    await win.waitForSelector('.modal', { state: 'detached', timeout: 10_000 });

    // Vesta opens from, and minimizes back to, the title bar; nothing of it floats while minimized.
    const launcher = win.locator('.titlebar-vesta');
    await win.getByRole('button', { name: 'Open Vox Bot' }).click();
    await win.getByRole('dialog', { name: 'Vox Bot' }).waitFor({ timeout: 10_000 });
    await expect.poll(() => launcher.getAttribute('aria-pressed')).toBe('true');
    await win.screenshot({ path: path.join(shots, 'session-view-03-vesta.png') });
    await win.getByRole('button', { name: 'Minimize Vox Bot' }).click();
    await expect.poll(() => win.getByRole('dialog', { name: 'Vox Bot' }).count()).toBe(0);
    expect(await win.locator('.vesta').count()).toBe(0);

    // The split picker and narrow pane headers keep session labels as the folder and branch controls fold away.
    await win.getByRole('button', { name: 'Split right' }).click();
    await win.locator('.pane-picker').waitFor({ timeout: 10_000 });
    const pickNative = win.locator('.pane-picker-item', { hasText: native.name });
    expect(await expectSessionLabel(pickNative, native)).toEqual(nativeColors);
    await pickNative.click();
    const paneHeaders = win.locator('.pane .header');
    await expect.poll(() => paneHeaders.count()).toBe(2);
    await expect.poll(async () => (await paneHeaders.evaluateAll((els) => els.map((el) => el.getAttribute('data-width')))).every((w) => w !== 'wide')).toBe(true);
    expect(await expectSessionLabel(paneHeaders.filter({ hasText: claude.name }), claude)).toEqual(claudeColors);
    expect(await expectSessionLabel(paneHeaders.filter({ hasText: native.name }), native)).toEqual(nativeColors);
    expect(await win.locator('.pane .header-crumbs:visible').count()).toBe(0);
    await expect.poll(async () => (await overflowX(win, '.pane .header-title')).every((over) => over <= 1)).toBe(true);
    await expect.poll(async () => (await overflowX(win, '.pane .composer-actions')).every((over) => over <= 1)).toBe(true);
    expect(await win.locator('.pane.active .header').getByRole('button', { name: 'Close pane' }).count()).toBe(1);
    await win.screenshot({ path: path.join(shots, 'session-view-04-split.png') });

    // Drive the actual session-list push with a renderer fixture, without live GitHub or a turn.
    const pr = { url: 'https://github.com/example/project/pull/42', number: 42, checks: 'running', merge: 'blocked' } as const;
    const list = await win.evaluate(() => window.harness.invoke('sessions:list', undefined));
    const publish = (pullRequest: NonNullable<SessionMeta['pullRequest']> | undefined) => app!.evaluate(({ BrowserWindow }, payload) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send('push:sessionsChanged', payload);
    }, list.map((session) => session.id === SID ? { ...session, pullRequest } : session));
    const prPane = win.getByTestId('session-pane').filter({ has: win.locator('.header-title').getByText(claude.name, { exact: true }) });
    const prTranscript = prPane.locator('.transcript-wrap > .transcript');
    const transcriptRows = prTranscript.locator(':scope > .transcript-row');
    const transcriptBefore = await transcriptRows.allInnerTexts();
    const card = prTranscript.locator(':scope > .ongoing-stack > .ongoing-strip.pull-request-status');
    const status = card.getByRole('status', { name: 'Pull request status' });
    const expectPrPlacement = async (mode: 'standard' | 'zen') => {
      expect(await prPane.locator('.composer .pull-request-status').count()).toBe(0);
      const [cardRect, boxRect] = await Promise.all([card.boundingBox(), prPane.locator('.composer-box').boundingBox()]);
      if (!cardRect || !boxRect) throw new Error(`${mode}: PR card and prompt box must both be visible`);
      expect(cardRect.y + cardRect.height, `${mode}: PR card ends above the prompt box`).toBeLessThanOrEqual(boxRect.y);
      expect(Math.abs(cardRect.x - boxRect.x), `${mode}: PR card shares the prompt gutter`).toBeLessThanOrEqual(1);
      expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    };
    await publish(pr);
    await status.getByText('Checks running', { exact: true }).waitFor();
    expect(await status.getByText('Blocked', { exact: true }).isVisible()).toBe(true);
    expect(await card.getByRole('button', { name: 'Open PR #42 on GitHub' }).isVisible()).toBe(true);
    expect(await win.getByRole('status', { name: 'Pull request status' }).count()).toBe(1);
    await publish({ ...pr, checks: 'passed' });
    await status.getByText('Checks passed', { exact: true }).waitFor();
    expect(await status.getByText('Blocked', { exact: true }).isVisible()).toBe(true);
    expect(await transcriptRows.allInnerTexts()).toEqual(transcriptBefore);
    await expectPrPlacement('standard');

    const settings = await win.evaluate(() => window.harness.invoke('settings:get', undefined));
    const zen: PushPayloads['push:settingsChanged'] = { ...settings, uiMode: 'zen' };
    await app!.evaluate(({ BrowserWindow }, payload) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send('push:settingsChanged', payload);
    }, zen);
    await expect.poll(() => win.locator('html').getAttribute('data-ui')).toBe('zen');
    // Zen hides some transcript metadata; compare text before and after the push in the same mode.
    const zenTranscriptBefore = await transcriptRows.allInnerTexts();
    await publish({ ...pr, checks: 'passed', merge: 'ready' });
    await status.getByText('Ready to merge', { exact: true }).waitFor();
    expect(await transcriptRows.allInnerTexts()).toEqual(zenTranscriptBefore);
    await expectPrPlacement('zen');
    await publish(undefined);
    await card.waitFor({ state: 'detached' });
    expect(await transcriptRows.allInnerTexts()).toEqual(zenTranscriptBefore);
  }, 180_000);

  it('follows new PR activity only at the end of the transcript and stacks it after background work', async ({ onTestFinished }) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pr-activity-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    onTestFinished(async () => {
      await app?.close().catch(() => undefined);
      app = null;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    });
    await seedProject(project);
    const folder = path.join(userData, 'sessions', SID);
    await fs.mkdir(folder, { recursive: true });
    await fs.mkdir(shots, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      theme: 'dark', uiMode: 'standard', windowBounds: { width: 1440, height: 680 }, agent: { enabled: false }
    }));
    const session: SessionMeta = {
      id: SID, title: 'Add rate limiting to the public API', createdAt: T, updatedAt: T + 10, lastUserMessageAt: T,
      config: { harness: 'claude', projectRoot: project, permissionMode: 'accept-edits', model: { provider: 'anthropic', model: 'claude-opus-5-5' } },
      cwd: project, status: 'idle', harnessRef: {}, usage: usage()
    };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    const items: TranscriptItem[] = [
      ...Array.from({ length: 16 }, (_, i): TranscriptItem => ({ id: `history-${i}`, kind: 'assistant', ts: T - 16 + i, text: `Earlier progress update ${i + 1}.` })),
      ...transcript(),
      { id: 'u2', kind: 'user', ts: T + 11, text: 'Open the PR and check that the integration suite starts.' },
      { id: 'a2', kind: 'assistant', ts: T + 12, text: 'Opened PR #789. The local dev server is still running, and a subagent is reviewing the integration coverage.', phase: 'final' }
    ];
    await fs.writeFile(path.join(folder, 'transcript.jsonl'), items.map((item) => JSON.stringify(item)).join('\n') + '\n');
    const win = await launch(userData);
    await win.setViewportSize({ width: 1440, height: 680 });
    await win.locator(`[data-session-id="${SID}"]`).click();
    const pane = win.getByTestId('session-pane');
    const transcriptView = pane.locator('.transcript-wrap > .transcript');
    const stack = transcriptView.locator(':scope > .ongoing-stack');
    const card = stack.locator(':scope > .ongoing-strip.pull-request-status');
    const jump = pane.getByRole('button', { name: 'Jump to latest' });
    const distanceFromBottom = () => transcriptView.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    // Feed the real preload pushes with fixtures, without contacting GitHub or starting a process.
    const pr = { url: 'https://github.com/example/project/pull/789', number: 789, checks: 'running', merge: 'blocked' } as const;
    const publish = (sample: SessionMeta, summary?: PushPayloads['push:processSummary']) => app!.evaluate(({ BrowserWindow }, { sample, summary }) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      contents.send('push:sessionsChanged', [sample]);
      if (summary) contents.send('push:processSummary', summary);
    }, { sample, summary });
    await transcriptView.getByText('Open the PR and check that the integration suite starts.').waitFor();
    if (await win.locator('.panel-tab.active').isVisible()) await win.getByRole('button', { name: 'Toggle panel', exact: true }).click();
    await win.locator('.work-head').click();
    await transcriptView.evaluate((el) => { el.scrollTop = 0; });
    await jump.waitFor();
    const before = await transcriptView.evaluate((el) => el.scrollTop);
    await publish({ ...session, pullRequest: pr });
    await card.waitFor();
    expect(await transcriptView.evaluate((el) => el.scrollTop)).toBe(before);
    expect(await jump.isVisible()).toBe(true);
    await publish(session);
    await card.waitFor({ state: 'detached' });
    await jump.click();
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
    await publish({ ...session, pullRequest: pr });
    await card.waitFor();
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

    await publish({ ...session, pullRequest: pr, ongoing: [
      { id: 'subagent:review', kind: 'subagent', label: 'Review integration coverage', runId: 'review', agent: 'Explore', startedAt: 0, toolUses: 5, canStop: true }
    ] }, { count: 1, orphaned: 0, bySession: { [SID]: [{ pid: 4242, startedAt: 0, name: 'node.exe', label: 'npm run dev', detached: true }] } });
    await stack.getByTestId('ongoing-autonomous').getByText('Review integration coverage').waitFor();
    await stack.getByTestId('ongoing-processes').getByText('npm run dev').waitFor();
    expect(await stack.locator(':scope > .ongoing-strip').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') ?? el.querySelector('.ongoing-headline')?.textContent)))
      .toEqual(['ongoing-autonomous', 'ongoing-processes', 'PR #789']);
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
    await win.screenshot({ path: path.join(shots, 'session-view-pr-activity-standard-dark.png'), animations: 'disabled', scale: 'css' });
  }, 90_000);

  it('keeps a crowded busy composer on one row with every action reachable at wide and narrow widths', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-composer-crowded-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await seedProject(project);
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { theme: 'dark', agent: { enabled: false } }));
    const model = { provider: 'anthropic', model: 'claude-opus-4-6[1m]' };
    const displayName = 'Claude Opus 4.6 · Extended context (1M tokens)';
    const session: SessionMeta = {
      id: SID, title: 'Crowded composer regression', createdAt: T, updatedAt: T + 10, lastUserMessageAt: T,
      config: { harness: 'claude', projectRoot: project, permissionMode: 'full-auto', model, effort: 'high', fastMode: true },
      cwd: project, status: 'idle', harnessRef: {},
      usage: usage({ inputTokens: 482_000, outputTokens: 61_000, costUsd: 12.34, turns: 1, contextTokens: 640_000, contextWindow: 1_000_000 })
    };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', SID), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', SID, 'transcript.jsonl'), transcript().map((item) => JSON.stringify(item)).join('\n') + '\n');
    const win = await launch(userData);
    await win.setViewportSize({ width: 1600, height: 1000 });
    await win.locator(`[data-session-id="${SID}"]`).click();
    await win.locator('.work-head').waitFor({ timeout: 30_000 });
    const settings = await win.evaluate(() => window.harness.invoke('settings:get', undefined));
    const composer = win.locator('.pane.active .composer');
    const box = composer.locator('.composer-box');
    const footer = composer.locator('.composer-actions');
    await composer.locator('textarea').fill('Keep the public API compatible while completing the rate limiter.');
    await fs.mkdir(shots, { recursive: true });

    // Startup intentionally resets saved running sessions. Push through the real typed preload
    // bridge after transcript loading instead: status/meta events do not replace renderer session
    // metadata, but sessionsChanged does. Main stays idle, so no harness or provider is started.
    // A visible local run must not let the viewing dwell publish main's deliberately idle
    // fixture back over this renderer-only busy state while screenshots/menus are exercised.
    await app!.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.emit('blur'); });
    const busy: PushPayloads['push:sessionsChanged'] = [{ ...session, status: 'running', queued: 3, fastModeStatus: { state: 'on' } }];
    const models: PushPayloads['push:sessionEvent'] = {
      sessionId: SID, ts: Date.now(),
      event: { type: 'models', models: [{ provider: model.provider, id: model.model, displayName, supportedEfforts: ['low', 'medium', 'high'] }] }
    };
    for (const theme of ['dark', 'light'] as const) {
      const themed: PushPayloads['push:settingsChanged'] = { ...settings, theme };
      await app!.evaluate(({ BrowserWindow }, payload) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents;
        contents.send('push:settingsChanged', payload.themed);
        contents.send('push:sessionsChanged', payload.busy);
        contents.send('push:sessionEvent', payload.models);
      }, { themed, busy, models });
      await expect.poll(() => win.locator('html').getAttribute('data-theme')).toBe(theme);
      const modelPill = footer.locator('.pill[title="Model"]');
      await expect.poll(() => modelPill.locator('.pill-text').innerText()).toBe(`${model.provider}/${displayName}`);
      expect(await modelPill.locator('.pill-effort').innerText()).toBe('high');
      expect(await modelPill.getAttribute('aria-label')).toBe(`Model: ${model.provider}/${model.model} · Effort: high · Fast on`);
      const electric = box.locator(':scope > svg.fast-mode-electric');
      const boltCount = 3;
      const movingStrokes = electric.locator('path:is(.fast-mode-electric-trace, .fast-mode-electric-head)');
      const playingStrokes = () => movingStrokes.evaluateAll((paths) => paths.filter((el) => el.getAnimations().some((a) => a.playState === 'running')).length);
      await box.evaluate((el) => {
        if (el.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
      });
      expect(await box.evaluate((el) => el.matches(':focus-within'))).toBe(false);
      expect(await modelPill.locator('svg.fast-mode-electric').count()).toBe(0);
      await win.emulateMedia({ reducedMotion: 'no-preference' });
      await electric.waitFor({ state: 'visible' });
      expect(await electric.evaluate((el) => [getComputedStyle(el).pointerEvents, getComputedStyle(el).filter])).toEqual(['none', 'none']);
      expect(await electric.locator('defs, mask, [mask]').count()).toBe(0);
      await expect.poll(playingStrokes).toBe(boltCount * 2);

      const readBolts = (animated: boolean) => electric.evaluate(async (el, animated) => {
        const svg = el as SVGSVGElement;
        // The viewBox follows a ResizeObserver. Wait for its commit, which also repaints the paths
        // in a layout effect, then take the initial sample without yielding again.
        const sized = () => svg.viewBox.baseVal.width === svg.clientWidth && svg.viewBox.baseVal.height === svg.clientHeight;
        const settleBy = performance.now() + 5000;
        while (!sized() && performance.now() < settleBy) await new Promise((resolve) => setTimeout(resolve, 16));
        const rim = svg.querySelector<SVGRectElement>('rect')!;
        const bounds = rim.getBBox();
        const radius = rim.rx.baseVal.value;
        if (!sized() || getComputedStyle(rim).visibility !== 'hidden') {
          throw new Error('Fast rim sampler must be hidden and measured in CSS pixels');
        }
        // Where the rim sits against the composer's visible border line, in CSS pixels per side.
        const host = svg.parentElement!.getBoundingClientRect();
        const frame = svg.getBoundingClientRect();
        const line = Number.parseFloat(getComputedStyle(svg.parentElement!).borderTopWidth) / 2;
        const rimOffBorder = Math.max(
          Math.abs(frame.left + bounds.x - (host.left + line)),
          Math.abs(frame.top + bounds.y - (host.top + line)),
          Math.abs(frame.left + bounds.x + bounds.width - (host.right - line)),
          Math.abs(frame.top + bounds.y + bounds.height - (host.bottom - line))
        );
        const overflow = getComputedStyle(svg).overflow;
        const groups = [...svg.querySelectorAll('g.fast-mode-electric-bolt')].map((group) => {
          const trunks = group.querySelectorAll<SVGPathElement>('path.fast-mode-electric-trace');
          const heads = group.querySelectorAll<SVGPathElement>('path.fast-mode-electric-head');
          if (trunks.length !== 1 || heads.length !== 1) throw new Error(`Expected one trunk and head per Fast bolt, found ${trunks.length} and ${heads.length}`);
          return { group, trunk: trunks[0], head: heads[0] };
        });
        const readStroke = (style: CSSStyleDeclaration) => ({
          offset: Number.parseFloat(style.strokeDashoffset),
          opacity: Number(style.opacity) * Number(style.strokeOpacity),
          width: Number.parseFloat(style.strokeWidth)
        });
        // A shared, evenly spaced clock exposes pauses and speed changes between keyframes.
        const sweepTimes = Array.from({ length: 51 }, (_, i) => i / 50);
        const readPath = (path: SVGPathElement, sampleTimes?: number[]) => {
          const d = path.getAttribute('d') ?? '';
          const style = getComputedStyle(path);
          const dash = style.strokeDasharray === 'none' ? [] : style.strokeDasharray.split(/[,\s]+/).map(Number.parseFloat);
          const stroke = readStroke(style);
          const geometry = {
            d, length: d ? path.getTotalLength() : 0, normalized: Number(path.getAttribute('pathLength')) === 100,
            open: /^[Mm]/.test(d.trimStart()) && !/[MmZz]/.test(d.trimStart().slice(1)),
            crisp: style.stroke !== 'none' && style.strokeLinecap === 'butt' && style.fill === 'none' && style.filter === 'none' &&
              path.checkVisibility({ visibilityProperty: true }),
            dash,
            stillVisible: (dash.length === 0 || (dash[0] >= 100 && Math.abs(stroke.offset) < 0.01)) &&
              stroke.opacity > 0 && path.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
            stroke
          };
          if (!animated) return { ...geometry, growth: null };
          const [animation, extra] = path.getAnimations();
          const effect = animation?.effect;
          if (extra || !(effect instanceof KeyframeEffect)) throw new Error(`Expected one Fast animation on ${path.getAttribute('class')}`);
          const { delay = 0, duration } = effect.getTiming();
          if (typeof duration !== 'number' || duration <= 0) throw new Error('Fast bolt has no positive duration');
          const offsets = effect.getKeyframes().map(({ computedOffset }) => computedOffset);
          const times = sampleTimes ?? offsets.flatMap((offset, i) => i === 0 ? [offset] : [(offsets[i - 1] + offset) / 2, offset]);
          // Probe computed styles on a copy so live strikes still finish naturally.
          const probe = new Animation(new KeyframeEffect(effect));
          try {
            const samples = times.map((time) => {
              probe.currentTime = delay + Math.min(time, 0.999999) * duration;
              return readStroke(getComputedStyle(path));
            });
            return { ...geometry, growth: { delay, duration, samples } };
          } finally {
            probe.cancel();
          }
        };
        const snapshot = () => groups.map(({ group, trunk, head }) => {
          const main = readPath(trunk, sweepTimes);
          const points = Array.from({ length: Math.ceil(main.length) + 1 }, (_, i) => trunk.getPointAtLength(Math.min(i, main.length)));
          // On the long straight sides, the Y excursion is the bolt's zigzag, not a corner turn.
          const straight = points.filter(({ x }) => x > bounds.x + radius + 1 && x < bounds.x + bounds.width - radius - 1);
          const middle = bounds.y + bounds.height / 2;
          const excursion = Math.max(...[true, false].map((top) => {
            const ys = straight.filter(({ y }) => (y < middle) === top).map(({ y }) => y);
            return ys.length ? Math.max(...ys) - Math.min(...ys) : 0;
          }));
          // Signed distance from the border line on the long sides: positive is inside the composer.
          const across = straight.map(({ y }) => y < middle ? y - bounds.y : bounds.y + bounds.height - y);
          const slots = [...group.querySelectorAll<SVGPathElement>('path.fast-mode-electric-fork')];
          const twigs = slots.filter((path) => path.hasAttribute('d')).map((path) => {
            const root = path.getPointAtLength(0);
            const distances = points.map(({ x, y }) => Math.hypot(x - root.x, y - root.y));
            const nearest = Math.min(...distances);
            return { ...readPath(path), attached: nearest <= 0.55, joint: Math.min(distances.indexOf(nearest), main.length) };
          });
          return { main, head: readPath(head, sweepTimes), twigs, slots: slots.length, excursion, rimOffBorder, overflow,
            inside: across.length ? Math.max(...across) : 0, outside: across.length ? -Math.min(...across) : 0,
            start: Number.parseFloat(group.getAttribute('data-rim-start') ?? ''),
            extent: Number.parseFloat(group.getAttribute('data-rim-extent') ?? '') };
        });
        if (!animated) return [snapshot()];
        const current = () => groups.map(({ trunk }) => trunk.getAnimations()[0]);
        const initial = current();
        const first = snapshot();
        let finished = false;
        let cancelled = false;
        void Promise.all(initial.map((animation) => animation.finished)).then(
          () => { finished = true; }, () => { cancelled = true; }
        );
        const deadline = performance.now() + 4000;
        while (!cancelled && performance.now() < deadline) {
          const next = current();
          if (finished && next.every((a, i) => a?.playState === 'running' && a !== initial[i])) return [first, snapshot()];
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('All three Fast trunks must finish naturally and renew');
      }, animated);

      const cycles = await readBolts(true);
      await win.emulateMedia({ reducedMotion: 'reduce' });
      await expect.poll(() => electric.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
      cycles.push(...await readBolts(false));
      // Corner turns and one-pixel sampling can undercount the widest bend in a strike.
      const excursion = Math.max(...cycles.flatMap((bolts) => bolts.map((bolt) => bolt.excursion)));
      expect(excursion, `${theme}: straight-edge zigzag in CSS pixels`).toBeGreaterThanOrEqual(5.5);
      expect(excursion, `${theme}: straight-edge zigzag in CSS pixels`).toBeLessThanOrEqual(9.5);
      // The current rides the composer's border: centred on its line, crossing out and back in.
      const all = cycles.flat();
      expect(all.every(({ overflow }) => overflow === 'visible'), `${theme}: strikes can leave the box`).toBe(true);
      expect(Math.max(...all.map(({ rimOffBorder }) => rimOffBorder)), `${theme}: rim on the border line`).toBeLessThan(0.05);
      expect(Math.max(...all.map(({ inside }) => inside)), `${theme}: no deeper than the band inside`).toBeLessThanOrEqual(3.5);
      expect(Math.max(...all.map(({ outside }) => outside)), `${theme}: no further than the band outside`).toBeLessThanOrEqual(3.5);
      expect(Math.max(...all.map(({ inside }) => inside)), `${theme}: crosses into the box`).toBeGreaterThanOrEqual(2);
      expect(Math.max(...all.map(({ outside }) => outside)), `${theme}: crosses out of the box`).toBeGreaterThanOrEqual(2);
      const speed = 1.35;
      for (const [cycle, bolts] of cycles.entries()) {
        const state = `${theme}: ${['live', 'renewed', 'reduced motion'][cycle]} bolts`;
        expect(bolts, state).toHaveLength(boltCount);
        const spans = [...bolts].sort((a, b) => a.start - b.start);
        for (const [i, { start, extent }] of spans.entries()) {
          expect(start, state).toBeGreaterThanOrEqual(0);
          expect(start, state).toBeLessThan(100);
          expect(extent, state).toBeGreaterThanOrEqual(11);
          expect(extent, state).toBeLessThanOrEqual(20);
          // Checking each neighbor on the circle covers all pairs, including across the SVG seam.
          const next = spans[i + 1]?.start ?? spans[0].start + 100;
          expect(next - (start + extent), `${state}: reservation ${i + 1} keeps its gap`).toBeGreaterThanOrEqual(2.49);
        }
        if (cycle < 2) expect(new Set(bolts.map(({ main }) => main.growth?.duration)).size, `${state}: varied strike lifetimes`).toBeGreaterThan(1);
        for (const [i, { main, head, twigs, slots }] of bolts.entries()) {
          const label = `${state}, bolt ${i + 1}`;
          expect(main.length, label).toBeGreaterThan(0);
          expect(head.d, `${label}: head follows exactly the trunk geometry`).toBe(main.d);
          expect(head.open && head.normalized && head.crisp, `${label}: one open normalized head stroke`).toBe(true);
          expect(head.dash, `${label}: short head dash with no repeat on the path`).toEqual([28, 100]);
          expect(head.stroke.width, `${label}: head and trunk use the same hairline`).toBeCloseTo(0.95, 2);
          expect(slots, label).toBeLessThanOrEqual(10);
          expect(twigs.length, label).toBeGreaterThanOrEqual(2);
          expect(twigs.every(({ attached, length }) => attached && length >= 1.25 && length <= 11), `${label}: short attached twigs`).toBe(true);
          const trail = main.growth;
          const front = head.growth;
          if (trail && front) {
            expect(trail.duration, label).toBeGreaterThanOrEqual(680 / speed - 1);
            expect(trail.duration, label).toBeLessThanOrEqual(1040 / speed + 1);
            if (cycle === 1) {
              expect(main.d, `${label}: new geometry after natural finish`).not.toBe(cycles[0][i].main.d);
              expect(trail.delay, label).toBeGreaterThanOrEqual(90 / speed - 1);
              expect(trail.delay, label).toBeLessThanOrEqual(250 / speed + 1);
            }
            expect(front.duration, `${label}: synchronized duration`).toBeCloseTo(trail.duration, 2);
            expect(front.delay, `${label}: synchronized delay`).toBeCloseTo(trail.delay, 2);
            expect(front.samples[0].offset, `${label}: head starts with no exposed dash`).toBeCloseTo(28, 2);
            expect(front.samples.at(-1)!.offset, `${label}: head reaches the tip`).toBeCloseTo(-72, 2);
            expect(front.samples.every(({ width }) => Math.abs(width - 0.95) < 0.01), `${label}: head stays hairline`).toBe(true);

            const paired = trail.samples.map((trunk, k) => ({ trunk, head: front.samples[k] }));
            expect(paired.every(({ trunk, head }) => Math.abs(trunk.offset - head.offset - 72) < 0.1), `${label}: head stays on the revealed tip`).toBe(true);
            const advancing = paired.filter(({ trunk }) => trunk.offset > 10 && trunk.offset < 90);
            const strides = advancing.slice(1).map(({ trunk }, k) => advancing[k].trunk.offset - trunk.offset);
            expect(strides.length, `${label}: sampled mid-reveal`).toBeGreaterThanOrEqual(4);
            expect(Math.min(...strides), `${label}: no pauses during reveal`).toBeGreaterThan(0.01);
            expect(Math.max(...strides), `${label}: no jumps during reveal`).toBeLessThan(2 * Math.min(...strides));
            expect(strides.at(-1)! - strides[0], `${label}: gently accelerates`).toBeGreaterThan(0.05);
            expect(advancing.every(({ trunk, head }) => head.opacity > trunk.opacity + 0.05), `${label}: bright head over a dim trail`).toBe(true);
            const complete = paired.filter(({ trunk }) => Math.abs(trunk.offset) < 0.01 && trunk.opacity > 0.2);
            expect(complete.some(({ head }) => head.opacity > 0.01 && head.opacity < 0.7), `${label}: head fades while the trunk is fully drawn`).toBe(true);
            expect(complete.some(({ head }) => head.opacity < 0.01), `${label}: full trunk outlasts the head`).toBe(true);
            expect(front.samples.at(-1)!.opacity, `${label}: head finishes dark`).toBeLessThan(0.01);
          } else {
            expect(head.stroke.opacity, `${label}: static bolt hides its head`).toBe(0);
          }
          for (const [j, path] of [main, ...twigs].entries()) {
            const part = `${label}, ${j === 0 ? 'trunk' : `twig ${j}`}`;
            const { growth } = path;
            const width = j === 0 ? 0.95 : 0.55;
            expect(path.open && path.normalized && path.crisp, `${part}: one open normalized stroke`).toBe(true);
            if (!growth) {
              expect(path.stillVisible, `${part}: visible without animation`).toBe(true);
              expect(path.stroke.width, part).toBeCloseTo(width, 2);
              continue;
            }
            expect(path.dash, `${part}: a dash and gap covering the path`).toEqual([100, 100]);
            if (j > 0) {
              expect(growth.delay, `${part}: sprouts after the trunk starts`).toBeGreaterThan(trail!.delay);
              expect(growth.delay, `${part}: sprouts during the strike`).toBeLessThan(trail!.delay + trail!.duration);
              // Interpolate the already-sampled reveal at the twig's start; its root was measured to about half a pixel.
              const sample = (growth.delay - trail!.delay) / trail!.duration * (trail!.samples.length - 1);
              const before = trail!.samples[Math.floor(sample)].offset;
              const after = trail!.samples[Math.ceil(sample)].offset;
              const offset = before + (after - before) * (sample % 1);
              expect(main.length * (1 - offset / 100), `${part}: trunk reaches the joint before it sprouts`).toBeGreaterThanOrEqual(twigs[j - 1].joint - 0.55);
              expect(growth.samples[0].opacity, `${part}: sprout starts dark`).toBeCloseTo(0, 2);
            }
            const { samples } = growth;
            const offsets = samples.map(({ offset }) => offset);
            expect(offsets[0], part).toBeCloseTo(100, 2);
            expect(offsets.at(-1), part).toBeCloseTo(0, 2);
            expect(offsets.every((offset, k) => k === 0 || offset <= offsets[k - 1] + 0.01), `${part}: grows without retreating`).toBe(true);
            const partial = samples.filter(({ offset, opacity }) => offset > 0.01 && offset < 99.99 && opacity > 0.1);
            expect(new Set(partial.map(({ offset }) => offset)).size, `${part}: lit at partial lengths`).toBeGreaterThanOrEqual(j === 0 ? 2 : 1);
            expect(samples.some(({ offset, opacity }) => Math.abs(offset) < 0.01 && opacity > 0.2), `${part}: fully grown before fading`).toBe(true);
            expect(samples.at(-1)!.opacity, `${part}: fades out`).toBeLessThan(0.01);
            expect(samples.every((sample) => Math.abs(sample.width - width) < 0.01), `${part}: fixed hairline width`).toBe(true);
          }
        }
      }
      await win.emulateMedia({ reducedMotion: 'no-preference' });
      await expect.poll(playingStrokes).toBe(boltCount * 2);
      const permission = footer.getByRole('button', { name: 'Permission mode: Full', exact: true });
      await permission.waitFor();

      for (const width of [780, 520, 440, 320]) {
        // Exercise the real container-query layout, independently of the CI screen's maximum size.
        const strokes = await electric.evaluate((el, w) => {
          const svg = el as SVGSVGElement;
          const host = svg.parentElement!;
          const paths = [...svg.querySelectorAll('path:is(.fast-mode-electric-trace, .fast-mode-electric-head)')];
          const previous = new Set(paths.flatMap((path) => path.getAnimations()));
          // Sample on the first matching viewBox mutation, not on a later frame after passive effects.
          return new Promise<{ fresh: number; stale: number }>((resolve, reject) => {
            const observer = new MutationObserver((records) => {
              if (!records.some(({ target }) => target === svg) ||
                svg.viewBox.baseVal.width !== svg.clientWidth || svg.viewBox.baseVal.height !== svg.clientHeight) return;
              observer.disconnect();
              clearTimeout(deadline);
              const running = (path: Element) => path.getAnimations().filter((animation) => animation.playState === 'running');
              resolve({
                fresh: paths.filter((path) => records.some(({ target }) => target === path) &&
                  running(path).some((animation) => !previous.has(animation))).length,
                stale: paths.filter((path) => running(path).some((animation) => previous.has(animation))).length
              });
            });
            const deadline = setTimeout(() => {
              observer.disconnect();
              reject(new Error('Fast rim did not resize with the composer'));
            }, 5000);
            observer.observe(svg, { subtree: true, attributeFilter: ['viewBox', 'd'] });
            host.style.width = `${w}px`;
            host.style.maxWidth = 'none';
          });
        }, width);
        expect(strokes, `${theme}: all Fast trunks and heads repaint and restart with the ${width}px resize`)
          .toEqual({ fresh: boltCount * 2, stale: 0 });
        await expect.poll(async () => Math.round((await box.boundingBox())!.width)).toBe(width);
        const steer = footer.getByRole('button', { name: 'Steer', exact: true });
        const sendOptions = footer.getByRole('button', { name: 'Send options', exact: true });
        await steer.waitFor();
        await sendOptions.waitFor();
        await footer.getByRole('button', { name: 'Interrupt (Esc)', exact: true }).waitFor();
        expect(await footer.getByRole('button', { name: 'Queue', exact: true }).count()).toBe(0);
        const meter = footer.locator('.session-meter');
        await expect.poll(() => meter.isVisible()).toBe(width > 440);
        if (width > 440) expect(await meter.innerText()).toBe('64%');
        expect(await footer.innerText()).not.toContain('$12.34');

        // Not just scrollWidth: a wrapped row can have no horizontal overflow. Every visible
        // button must share the same centre line, remain inside the footer, and not overlap a neighbour.
        await expect.poll(() => footer.evaluate((el) => {
          const row = el.getBoundingClientRect();
          const buttons = [...el.querySelectorAll('button')].filter((button) => button.getBoundingClientRect().width > 0 && getComputedStyle(button).visibility !== 'hidden');
          const rects = buttons.map((button) => button.getBoundingClientRect()).sort((a, b) => a.left - b.left);
          return {
            nowrap: getComputedStyle(el).flexWrap === 'nowrap',
            overflow: el.scrollWidth <= el.clientWidth + 1,
            centred: rects.length > 0 && rects.every((r) => Math.abs((r.top + r.bottom - rects[0].top - rects[0].bottom) / 2) <= 1),
            contained: rects.every((r) => r.left >= row.left - 1 && r.right <= row.right + 1 && r.top >= row.top - 1 && r.bottom <= row.bottom + 1),
            separate: rects.every((r, i) => i === 0 || r.left >= rects[i - 1].right - 1)
          };
        }), { message: `${theme} composer at ${width}px` }).toEqual({ nowrap: true, overflow: true, centred: true, contained: true, separate: true });
        await box.screenshot({ path: path.join(shots, `session-view-07-crowded-${theme}-${width}.png`) });

        if (theme === 'dark' && width === 320) {
          // Full-width menus must not overflow a split pane just to keep their left edges aligned.
          const menu = footer.getByRole('menu');
          await permission.click();
          await menu.waitFor();
          const [popup, row, button] = await Promise.all([menu.boundingBox(), footer.boundingBox(), permission.boundingBox()]);
          expect(popup!.x).toBeGreaterThanOrEqual(row!.x - 1);
          expect(popup!.x).toBeLessThan(button!.x);
          expect(Math.abs((popup!.x + popup!.width) - (row!.x + row!.width))).toBeLessThanOrEqual(1);
          await win.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });

          // The model panel is deliberately wider than a split pane: it floats above the pill, from
          // its left edge, and stays inside the window rather than the pane.
          await modelPill.click();
          await menu.waitFor();
          const [panel, pill] = await Promise.all([menu.boundingBox(), modelPill.boundingBox()]);
          const view = win.viewportSize()!;
          expect(panel!.width).toBeGreaterThan(row!.width);
          expect(panel!.x).toBeGreaterThanOrEqual(0);
          expect(panel!.x + panel!.width).toBeLessThanOrEqual(view.width);
          expect(panel!.y).toBeGreaterThanOrEqual(0);
          expect(panel!.y + panel!.height).toBeLessThanOrEqual(pill!.y);
          if (pill!.x + panel!.width <= view.width - 12) expect(Math.abs(panel!.x - pill!.x)).toBeLessThanOrEqual(1);
          await win.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });
        }

        await sendOptions.click();
        const queue = win.getByRole('menuitem', { name: /Queue/ });
        await queue.waitFor();
        expect(await queue.innerText()).toContain('After the current turn');
        expect(await queue.isEnabled()).toBe(true);
        // Do not submit: this fixture models renderer state, not a running provider turn.
        await win.keyboard.press('Escape');
        await queue.waitFor({ state: 'hidden' });

        await footer.getByRole('button', { name: 'Composer options', exact: true }).click();
        const usageItem = win.getByRole('menuitem', { name: /Session usage/ });
        expect(await usageItem.innerText()).toContain('$12.34');
        expect(await usageItem.innerText()).toContain('64% context');
        expect(await win.getByRole('status').filter({ hasText: '3 messages waiting for the current turn' }).count()).toBe(1);
        const attach = win.getByRole('menuitem', { name: 'Attach files', exact: true });
        await attach.waitFor();
        // Reach the real file input from the menu even when the inline attach button is hidden.
        const chooser = win.waitForEvent('filechooser');
        await attach.click();
        await (await chooser).setFiles([]);
        await footer.getByRole('button', { name: 'Composer options', exact: true }).click();
        await usageItem.click();
        await win.locator('.panel-tab.active', { hasText: 'Usage' }).waitFor();
        await usageItem.waitFor({ state: 'hidden' });
        // The active meter remains a direct way to close Usage even in a narrow busy composer.
        await expect.poll(() => meter.isVisible()).toBe(true);
        expect(await footer.getByRole('switch', { name: 'Keep computer awake' }).isVisible()).toBe(true);
        await expect.poll(() => footer.evaluate((el) => el.scrollWidth - el.clientWidth), { message: `${theme} composer at ${width}px with Usage open` }).toBeLessThanOrEqual(1);
        await win.locator('.panel-top').getByRole('button', { name: 'Changes', exact: true }).click();
      }
    }
    // Zen hides the model control outside the composer, but Fast stays visible on the box.
    await win.mouse.move(600, 80);
    await box.evaluate((el) => {
      if (el.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    });
    const zen: PushPayloads['push:settingsChanged'] = { ...settings, theme: 'dark', uiMode: 'zen' };
    await app!.evaluate(({ BrowserWindow }, payload) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send('push:settingsChanged', payload);
    }, zen);
    await expect.poll(() => footer.locator('.pill[title="Model"]').evaluate((el) => Number(getComputedStyle(el.closest('.dropdown')!).opacity))).toBe(0);
    const zenElectric = box.locator(':scope > svg.fast-mode-electric');
    expect(await box.evaluate((el) => el.matches(':focus-within'))).toBe(false);
    await expect.poll(() => zenElectric.locator('path.fast-mode-electric-head').evaluateAll((paths) => paths.some((el) => {
      const style = getComputedStyle(el);
      const offset = Number.parseFloat(style.strokeDashoffset);
      return el.getAnimations().some((a) => a.playState === 'running') &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        Number(style.opacity) * Number(style.strokeOpacity) > 0.05 && offset < 27 && offset > -71;
    }))).toBe(true);
    await box.screenshot({ path: path.join(shots, 'session-view-fast-unfocused-zen.png') });
    const saved = await win.evaluate(() => window.harness.invoke('sessions:list', undefined));
    expect(saved).toHaveLength(1);
    expect(saved[0].status).toBe('idle');
    expect(saved[0].queued ?? 0).toBe(0);
  }, 180_000);

  it('finds a session that finished unviewed in a collapsed folder from the activity tray, and clears it once viewed', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-activity-'));
    const userData = path.join(tmp, 'userData');
    const alpha = path.join(tmp, 'alpha');
    const beta = path.join(tmp, 'beta');
    for (const dir of [userData, alpha, beta]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(alpha, { folders: [alpha, beta], recentProjects: [alpha, beta], collapsedFolders: [beta] }));
    const meta = (id: string, title: string, projectRoot: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
      id, title, createdAt: T, updatedAt: T, lastUserMessageAt: T,
      config: { harness: 'native', projectRoot, permissionMode: 'ask' }, cwd: projectRoot, status: 'idle', harnessRef: {}, usage: usage(), ...patch
    });
    const DONE = 's_activity_done';
    // The first row opens on boot; the unviewed one sits in the folded-away folder.
    const sessions = [meta('s_activity_here', 'Current work', alpha), meta(DONE, 'Migrate the billing tables', beta, { unseenAt: Date.now() - 12 * 60_000 })];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
    for (const s of sessions) {
      await fs.mkdir(path.join(userData, 'sessions', s.id), { recursive: true });
      await fs.writeFile(path.join(userData, 'sessions', s.id, 'transcript.jsonl'), JSON.stringify({ id: 'u1', kind: 'user', ts: T, text: s.title }) + '\n');
    }

    const win = await launch(userData);
    await win.setViewportSize({ width: 1280, height: 800 });
    const trigger = win.getByTestId('activity-trigger');
    await expect.poll(() => trigger.textContent()).toContain('1 done');
    // The collapsed folder says it holds something unviewed even though its rows are hidden.
    await expect.poll(() => win.getByTestId('project-unseen').textContent()).toBe('●1');
    await expect.poll(() => win.locator(`[data-session-id="${DONE}"]`).count()).toBe(0);

    await trigger.hover();
    const tray = win.getByTestId('activity-tray');
    await tray.waitFor();
    expect(await tray.locator('.activity-section-label').allTextContents()).toEqual(['Done · not viewed']);
    const row = tray.getByTestId('activity-row');
    const done = { harness: 'native', pill: 'Native', project: 'beta', name: 'Migrate the billing tables' } as const;
    const trayColors = await expectSessionLabel(row, done);
    await fs.mkdir(shots, { recursive: true });
    await win.screenshot({ path: path.join(shots, 'session-view-06-activity-tray.png') });

    // As main sees it, the window is behind another app (a quiet run never focuses it; a visible
    // run might, so say so explicitly).
    const setFocused = (focused: boolean) => app!.evaluate(({ BrowserWindow }, f) => { BrowserWindow.getAllWindows()[0]!.emit(f ? 'focus' : 'blur'); }, focused);
    await setFocused(false);
    await row.click();
    await tray.waitFor({ state: 'hidden' });
    // The folder unfolded and the session is open in the active pane.
    const listRow = win.locator(`[data-session-id="${DONE}"]`);
    expect(await expectSessionLabel(listRow, { harness: done.harness, pill: done.pill, name: done.name })).toEqual(trayColors);
    expect(await expectSessionLabel(win.locator('.pane.active .header'), done)).toEqual(trayColors);

    // On screen alone is not viewed: with the window unfocused the mark stays.
    await win.waitForTimeout(2_500);
    expect(await listRow.getByTestId('session-unseen-dot').count()).toBe(1);
    expect(await trigger.textContent()).toContain('1 done');

    // Bring the window to the front (as main sees it); after the dwell the mark clears everywhere.
    await setFocused(true);
    await expect.poll(() => listRow.getByTestId('session-unseen-dot').count(), { timeout: 10_000 }).toBe(0);
    await expect.poll(() => win.getByTestId('activity-trigger').getAttribute('aria-label')).toBe('Recent sessions');
    await expect.poll(async () => {
      const saved = JSON.parse(await fs.readFile(path.join(userData, 'sessions.json'), 'utf8')) as SessionMeta[];
      const done = saved.find((s) => s.id === DONE)!;
      return { unseen: 'unseenAt' in done, viewed: typeof done.lastViewedAt };
    }, { timeout: 10_000 }).toEqual({ unseen: false, viewed: 'number' });
  }, 120_000);

  it('switches the sidebar to one Recent list across folders from the top switch, names each row’s folder, and keeps the view after a restart', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-recent-'));
    const userData = path.join(tmp, 'userData');
    const alpha = path.join(tmp, 'alpha');
    const beta = path.join(tmp, 'beta');
    for (const dir of [userData, alpha, beta]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(alpha, { folders: [alpha, beta], recentProjects: [alpha, beta], folderOrder: [alpha, beta] }));
    // Recency interleaves the two folders; the folder view groups them, the Recent view must not.
    const meta = (id: string, title: string, projectRoot: string, at: number): SessionMeta => ({
      id, title, createdAt: T, updatedAt: T, lastUserMessageAt: at,
      config: { harness: 'native', projectRoot, permissionMode: 'ask' }, cwd: projectRoot, status: 'idle', harnessRef: {}, usage: usage()
    });
    const sessions = [
      meta('s_recent_a_old', 'Alpha oldest', alpha, T + 1_000),
      meta('s_recent_b_new', 'Beta newest', beta, T + 4_000),
      meta('s_recent_a_new', 'Alpha newer', alpha, T + 3_000),
      meta('s_recent_b_mid', 'Beta middle', beta, T + 2_000)
    ];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
    for (const s of sessions) {
      await fs.mkdir(path.join(userData, 'sessions', s.id), { recursive: true });
      await fs.writeFile(path.join(userData, 'sessions', s.id, 'transcript.jsonl'), JSON.stringify({ id: 'u1', kind: 'user', ts: T, text: s.title }) + '\n');
    }
    const rowIds = (win: Page) => win.locator('.sidebar-list [data-testid="session-row"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')));
    const projectsBetweenPillAndTitle = (win: Page) => win.locator('.sidebar-list [data-testid="session-row"]').evaluateAll((rows) => rows.map((row) => {
      const [pill, project, title] = ['.harness-pill', '[data-testid="session-folder"]', '.session-label-name'].map((sel) => row.querySelector(sel)?.getBoundingClientRect());
      return !!(pill && project && title && project.width > 0 && pill.right <= project.left && project.right <= title.left && Math.abs(pill.top + pill.height / 2 - (project.top + project.height / 2)) < 1);
    }));

    let win = await launch(userData);
    await win.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(() => rowIds(win)).toEqual(['s_recent_a_new', 's_recent_a_old', 's_recent_b_new', 's_recent_b_mid']);
    const toggle = win.getByTestId('sidebar-recent');
    expect(await toggle.getAttribute('aria-pressed')).toBe('false');
    await toggle.click();
    await expect.poll(() => rowIds(win)).toEqual(['s_recent_b_new', 's_recent_a_new', 's_recent_b_mid', 's_recent_a_old']);
    expect(await win.locator('.sidebar-list .project-header').count()).toBe(0);
    expect(await win.locator('.sidebar-list .session-label-project, .sidebar-list .session-label-separator').count()).toBe(0);
    expect(await win.locator('.sidebar-list [data-testid="session-folder"]').allTextContents()).toEqual(['beta', 'alpha', 'beta', 'alpha']);
    await expect.poll(() => projectsBetweenPillAndTitle(win)).toEqual([true, true, true, true]);
    await fs.mkdir(shots, { recursive: true });
    await win.screenshot({ path: path.join(shots, 'session-view-07-sidebar-recent.png') });
    await expect.poll(async () => (JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')) as { sidebarView?: string }).sidebarView).toBe('recent');

    // Ctrl+ArrowDown follows the Recent order, crossing folders on every step.
    await win.locator(`[data-session-id="s_recent_b_new"]`).click();
    await win.keyboard.press('Control+ArrowDown');
    await expect.poll(() => win.locator('.pane.active .header').textContent()).toContain('Alpha newer');

    // Relaunch in Zen, where the nav links stack at the bottom of the rail: the switch must stay on top.
    await app!.close();
    app = null;
    const saved = JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')) as Record<string, unknown>;
    await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({ ...saved, uiMode: 'zen' }));
    win = await launch(userData);
    await win.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(() => rowIds(win)).toEqual(['s_recent_b_new', 's_recent_a_new', 's_recent_b_mid', 's_recent_a_old']);
    expect(await win.getByTestId('sidebar-recent').getAttribute('aria-pressed')).toBe('true');
    await win.locator('.sidebar').hover();
    const box = async (sel: string) => (await win.locator(sel).first().boundingBox())!;
    await expect.poll(async () => {
      const [brand, sw, list, analytics, archived, fresh] = await Promise.all(['.brand', '.sidebar-viewswitch', '.sidebar-list', '.sidebar-views', '[data-testid="sidebar-archived"]', '[data-testid="sidebar-new"]'].map(box));
      // Archived and the New session icon share the switch's row, right under the brand and above the
      // list and the nav links; New session ends the row.
      const inRow = (b: { y: number; height: number }) => b.y >= sw.y && b.y + b.height <= sw.y + sw.height;
      return brand.y < sw.y && sw.y < list.y && list.y < analytics.y && inRow(archived) && inRow(fresh) && fresh.x > archived.x;
    }).toBe(true);
    // The rail opens on hover after a short delay; shoot it open so the review image shows the switch.
    await expect.poll(async () => (await win.locator('.sidebar').boundingBox())!.width, { timeout: 5_000 }).toBeGreaterThan(200);
    await expect.poll(() => projectsBetweenPillAndTitle(win)).toEqual([true, true, true, true]);
    await win.screenshot({ path: path.join(shots, 'session-view-08-sidebar-recent-zen.png') });

    // Archived filters the same list from that row, and a second press returns to live sessions.
    const archivedToggle = win.getByTestId('sidebar-archived');
    expect(await archivedToggle.getAttribute('aria-pressed')).toBe('false');
    await archivedToggle.click();
    await expect.poll(() => win.locator('.sidebar-empty').textContent()).toBe('No archived sessions.');
    expect(await archivedToggle.getAttribute('aria-pressed')).toBe('true');
    await archivedToggle.click();
    await expect.poll(() => rowIds(win)).toEqual(['s_recent_b_new', 's_recent_a_new', 's_recent_b_mid', 's_recent_a_old']);

    // And back to folders.
    await win.getByTestId('sidebar-folders').click();
    await expect.poll(() => rowIds(win)).toEqual(['s_recent_a_new', 's_recent_a_old', 's_recent_b_new', 's_recent_b_mid']);
  }, 180_000);

  it('switches a worktree session harness in place without creating a second session or worktree, persists across restart, and delivers or skips handoff once against a loopback Pi fixture', async ({ onTestFinished }) => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-switch-e2e-')));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const wtPath = path.join(project, '.vocs-code', 'worktrees', 'shared-wt');
    const noShareWtPath = path.join(project, '.vocs-code', 'worktrees', 'noshare-wt');
    const providerId = 'switch-fixture';
    const chatModel = 'fixture-switch-chat';
    type Completion = { model: string; stream?: boolean; messages: { role: string; content: unknown }[] };
    const requests: { body: Completion; response: ServerResponse }[] = [];
    const server = createServer((req, response) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        response.writeHead(404).end();
        return;
      }
      let json = '';
      req.setEncoding('utf8').on('data', (chunk: string) => { json += chunk; });
      req.on('end', () => {
        try {
          requests.push({ body: JSON.parse(json) as Completion, response });
        } catch {
          response.writeHead(400).end();
        }
      });
    });
    onTestFinished(async () => {
      await app?.close().catch(() => undefined);
      app = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Switch fixture did not bind a TCP address');

    const textOf = (content: unknown): string =>
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : '')).join('\n')
          : '';
    const waitForRequest = async (count: number) => {
      await expect.poll(() => requests.length, { timeout: 15_000, message: `Pi request ${count}` }).toBe(count);
      return requests[count - 1]!;
    };
    const reply = ({ body, response }: (typeof requests)[number], text: string) => {
      if (body.stream) {
        const chunk = (delta: Record<string, string>, finish_reason: 'stop' | null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
      }
    };
    const waitForIdle = async (page: Page, sessionId: string) => {
      await expect.poll(() => page.evaluate(async (id) => {
        const meta = await window.harness.invoke('sessions:get', { id });
        return meta?.status;
      }, sessionId), { timeout: 15_000 }).toBe('idle');
    };
    const branchOf = (cwd: string) => execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim();

    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), 'Initial.\n');
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.name', 'e2e');
    git(project, 'config', 'user.email', 'e2e@example.invalid');
    git(project, 'add', '--', 'README.md');
    git(project, 'commit', '-qm', 'init');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    git(project, 'worktree', 'add', '-qb', 'vocscode/shared-wt', wtPath);
    git(project, 'worktree', 'add', '-qb', 'vocscode/noshare-wt', noShareWtPath);
    await fs.writeFile(path.join(wtPath, 'uncommitted.txt'), 'keep me in place\n');
    await fs.writeFile(path.join(noShareWtPath, 'local-edit.txt'), 'stay dirty without handoff\n');
    await fs.mkdir(userData, { recursive: true });
    const provider: ProviderConfig = {
      id: providerId, kind: 'lmstudio', name: 'Scripted switch fixture', enabled: true, hasApiKey: false,
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      models: [{ id: chatModel, provider: providerId, displayName: chatModel }]
    };
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
      defaultModelByHarness: { pi: { provider: providerId, model: chatModel } },
      binaries: await offlinePi(userData, [provider.models[0]], address.port),
      providers: [provider],
      agent: { enabled: false }, knowledge: { prime: false, autoDistill: false }, mcpDisabledBuiltins: MCP_BUILTIN_IDS
    }));

    const seededHandoff: SessionMeta = {
      id: 's_switch_e2e',
      title: 'Continue in same worktree',
      createdAt: T,
      updatedAt: T + 10,
      lastUserMessageAt: T,
      config: { harness: 'claude', projectRoot: project, permissionMode: 'ask', useWorktree: true },
      cwd: wtPath,
      worktreeBranch: 'vocscode/shared-wt',
      status: 'idle',
      harnessRef: { claudeSessionId: 'claude_old_1' },
      usage: usage({ costUsd: 1.25, turns: 1 })
    };
    const seededNoShare: SessionMeta = {
      id: 's_switch_noshare',
      title: 'Skip handoff in same worktree',
      createdAt: T,
      updatedAt: T,
      lastUserMessageAt: T,
      config: { harness: 'claude', projectRoot: project, permissionMode: 'ask', useWorktree: true },
      cwd: noShareWtPath,
      worktreeBranch: 'vocscode/noshare-wt',
      status: 'idle',
      harnessRef: { claudeSessionId: 'claude_old_2' },
      usage: usage({ costUsd: 0.75, turns: 1 })
    };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([seededHandoff, seededNoShare]));
    const sDir = path.join(userData, 'sessions', seededHandoff.id);
    const noShareDir = path.join(userData, 'sessions', seededNoShare.id);
    await fs.mkdir(sDir, { recursive: true });
    await fs.mkdir(noShareDir, { recursive: true });
    await fs.writeFile(
      path.join(sDir, 'transcript.jsonl'),
      [
        { id: 'u1', kind: 'user', ts: T, text: 'Started on Claude' },
        { id: 'a1', kind: 'assistant', ts: T + 1, text: 'Edited uncommitted.txt' },
        { id: 't1', kind: 'turn', ts: T + 2, status: 'completed' }
      ].map((item) => JSON.stringify(item)).join('\n') + '\n'
    );
    // The previous app logged this turn live but had not yet replayed the transcript at startup.
    await fs.writeFile(path.join(userData, 'analytics-executions.jsonl'), JSON.stringify({
      k: 't', v: 3, id: `${seededHandoff.id}:turn:1`, sessionId: seededHandoff.id, turn: 1,
      harness: 'claude', projectRoot: project, startTs: T, endTs: T + 3, status: 'completed', ingest: 'live'
    }) + '\n');
    await fs.writeFile(
      path.join(noShareDir, 'transcript.jsonl'),
      [
        { id: 'u2', kind: 'user', ts: T, text: 'Private Claude notes' },
        { id: 'a2', kind: 'assistant', ts: T + 1, text: 'Kept local-edit.txt dirty' }
      ].map((item) => JSON.stringify(item)).join('\n') + '\n'
    );

    let win = await launch(userData);
    await win.setViewportSize({ width: 1280, height: 800 });

    // 1. Switch s_switch_e2e in place (keeping prior-chat handoff pending).
    await win.locator('[data-session-id="s_switch_e2e"]').click();
    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'claude', pill: 'Claude', project: 'project', name: 'Continue in same worktree' });
    await win.locator('.pane.active [title="Model"]').click();
    await win.getByRole('group', { name: 'Harness', exact: true }).getByRole('menuitemradio', { name: /^Pi\b/ }).click();

    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'pi', pill: 'Pi', project: 'project', name: 'Continue in same worktree' });
    const handoffBanner = win.locator('.pane.active [data-testid="composer-handoff-banner"]');
    await handoffBanner.waitFor({ timeout: 10_000 });
    expect(await handoffBanner.textContent()).toContain('Pi');
    await expect.poll(() => win.locator('.pane.active .transcript').textContent()).toContain('Switched harness from Claude Agent SDK to Pi in the same workspace.');

    // 2. Switch s_switch_noshare in place, then opt out with "Continue without prior chat".
    await win.locator('[data-session-id="s_switch_noshare"]').click();
    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'claude', pill: 'Claude', project: 'project', name: 'Skip handoff in same worktree' });
    await win.locator('.pane.active [title="Model"]').click();
    await win.getByRole('group', { name: 'Harness', exact: true }).getByRole('menuitemradio', { name: /^Pi\b/ }).click();
    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'pi', pill: 'Pi', project: 'project', name: 'Skip handoff in same worktree' });
    await handoffBanner.waitFor({ timeout: 10_000 });
    await handoffBanner.getByRole('button', { name: 'Continue without prior chat', exact: true }).click();
    await handoffBanner.waitFor({ state: 'detached', timeout: 10_000 });
    await expect.poll(() => win.locator('.pane.active .transcript').textContent()).toContain('Continuing without sending prior chat context.');

    // Switching alone (and discarding handoff) must make zero provider requests and create no extra sessions or worktrees.
    expect(requests).toHaveLength(0);
    expect(await win.locator('.sidebar-list [data-testid="session-row"]').count()).toBe(2);
    expect((await fs.readdir(path.join(project, '.vocs-code', 'worktrees'))).sort()).toEqual(['noshare-wt', 'shared-wt']);
    expect(await fs.readFile(path.join(wtPath, 'uncommitted.txt'), 'utf8')).toBe('keep me in place\n');
    expect(await fs.readFile(path.join(noShareWtPath, 'local-edit.txt'), 'utf8')).toBe('stay dirty without handoff\n');

    // 3. Cold restart with the same userData proves persistence of both switched sessions and handoff choices.
    await app!.close();
    app = null;
    const persistedBeforeSend = JSON.parse(await fs.readFile(path.join(userData, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(persistedBeforeSend).toHaveLength(2);
    const savedHandoff = persistedBeforeSend.find((s) => s.id === 's_switch_e2e')!;
    const savedNoShare = persistedBeforeSend.find((s) => s.id === 's_switch_noshare')!;
    expect(savedHandoff.config.harness).toBe('pi');
    expect(savedHandoff.cwd).toBe(wtPath);
    expect(savedHandoff.worktreeBranch).toBe('vocscode/shared-wt');
    expect(savedHandoff.pendingForkContext).toBe(true);
    expect(await fs.readFile(path.join(sDir, 'fork-context.md'), 'utf8')).toContain('Started on Claude');
    expect(savedNoShare.config.harness).toBe('pi');
    expect(savedNoShare.cwd).toBe(noShareWtPath);
    expect(savedNoShare.worktreeBranch).toBe('vocscode/noshare-wt');
    expect(savedNoShare.pendingForkContext).toBeFalsy();
    await expect(fs.access(path.join(noShareDir, 'fork-context.md'))).rejects.toThrow();

    win = await launch(userData);
    await win.setViewportSize({ width: 1280, height: 800 });

    // 4. Send two turns on the handoff session: request 1 carries the switch handoff exactly once; request 2 has no second handoff prefix.
    await win.locator('[data-session-id="s_switch_e2e"]').click();
    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'pi', pill: 'Pi', project: 'project', name: 'Continue in same worktree' });
    await win.locator('.pane.active [data-testid="composer-handoff-banner"]').waitFor({ timeout: 10_000 });
    expect(requests).toHaveLength(0);

    await win.getByPlaceholder(/^Message the agent/).fill('First turn after switch');
    await win.getByRole('button', { name: 'Send', exact: true }).click();
    const req1 = await waitForRequest(1);
    const req1Last = req1.body.messages.at(-1);
    expect(req1Last?.role).toBe('user');
    const req1Text = textOf(req1Last?.content);
    expect(req1Text.split('# Handoff from Claude Agent SDK to Pi').length - 1).toBe(1);
    expect(req1Text).toContain('Started on Claude');
    expect(req1Text).toContain('Edited uncommitted.txt');
    expect(req1Text.endsWith('First turn after switch')).toBe(true);
    reply(req1, 'Acknowledged handoff.');
    await waitForIdle(win, 's_switch_e2e');
    await win.locator('.pane.active [data-testid="composer-handoff-banner"]').waitFor({ state: 'detached', timeout: 10_000 });
    await expect.poll(async () => {
      const list = JSON.parse(await fs.readFile(path.join(userData, 'sessions.json'), 'utf8')) as SessionMeta[];
      return list.find((s) => s.id === 's_switch_e2e')?.pendingForkContext ?? false;
    }, { timeout: 10_000 }).toBe(false);

    await win.getByPlaceholder(/^Message the agent/).fill('Second turn after switch');
    await win.getByRole('button', { name: 'Send', exact: true }).click();
    const req2 = await waitForRequest(2);
    const req2Last = req2.body.messages.at(-1);
    expect(req2Last?.role).toBe('user');
    const req2Text = textOf(req2Last?.content);
    expect(req2Text).toBe('Second turn after switch');
    expect(req2Text).not.toContain('# Handoff from');
    reply(req2, 'Second turn done.');
    await waitForIdle(win, 's_switch_e2e');

    // 5. Send a turn on the no-share session after restart: zero handoff prefix or prior Claude transcript is sent.
    await win.locator('[data-session-id="s_switch_noshare"]').click();
    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'pi', pill: 'Pi', project: 'project', name: 'Skip handoff in same worktree' });
    expect(await win.locator('.pane.active [data-testid="composer-handoff-banner"]').count()).toBe(0);
    await win.getByPlaceholder(/^Message the agent/).fill('Fresh turn without prior chat');
    await win.getByRole('button', { name: 'Send', exact: true }).click();
    const req3 = await waitForRequest(3);
    const req3Last = req3.body.messages.at(-1);
    expect(req3Last?.role).toBe('user');
    expect(textOf(req3Last?.content)).toBe('Fresh turn without prior chat');
    const req3AllText = req3.body.messages.map((m) => textOf(m.content)).join('\n');
    expect(req3AllText).not.toContain('# Handoff from');
    expect(req3AllText).not.toContain('Private Claude notes');
    reply(req3, 'Clean start confirmed.');
    await waitForIdle(win, 's_switch_noshare');

    // Both worktrees keep their exact branch and uncommitted edits throughout.
    expect(branchOf(wtPath)).toBe('vocscode/shared-wt');
    expect(await fs.readFile(path.join(wtPath, 'uncommitted.txt'), 'utf8')).toBe('keep me in place\n');
    expect(branchOf(noShareWtPath)).toBe('vocscode/noshare-wt');
    expect(await fs.readFile(path.join(noShareWtPath, 'local-edit.txt'), 'utf8')).toBe('stay dirty without handoff\n');
    expect((await fs.readdir(path.join(project, '.vocs-code', 'worktrees'))).sort()).toEqual(['noshare-wt', 'shared-wt']);
    expect(await win.locator('.sidebar-list [data-testid="session-row"]').count()).toBe(2);

    // Cursor needs no turn or account connection to verify that earlier spend remains visible.
    await win.locator(`[data-session-id="${seededHandoff.id}"]`).click();
    await win.evaluate((id) => window.harness.invoke('sessions:switchHarness', { id, harness: 'cursor' }), seededHandoff.id);
    await expectSessionLabel(win.locator('.pane.active .header'), { harness: 'cursor', pill: 'Cursor', project: 'project', name: 'Continue in same worktree' });
    await win.locator('aside.panel').getByRole('button', { name: 'Usage', exact: true }).click();
    await expect.poll(() => win.locator('.usage-hero-value').innerText()).toBe('$1.25 recorded');
    const analytics = await win.evaluate(() => window.harness.invoke('analytics:summary', { days: 0 }));
    const tracked = analytics.sessions.find((s) => s.id === seededHandoff.id);
    expect(tracked?.harness).toBe('cursor');
    expect(tracked?.byHarness?.claude?.usage).toMatchObject({ costUsd: 1.25, turns: 1 });
    expect(tracked?.byHarness?.pi?.usage).toMatchObject({ costUsd: 0, turns: 2 });
    expect(tracked?.byHarness?.cursor).toBeUndefined();
    expect(analytics.reliability.turns.completed).toBe(4);
    await openAnalytics(win);
    await win.getByRole('tab', { name: 'Sessions', exact: true }).click();
    const analyticsRow = win.getByRole('row', { name: /Continue in same worktree/ });
    await expect.poll(() => analyticsRow.locator('.slist-cost').innerText()).toMatch(/^\$1\.25\s+recorded$/);
    expect(requests).toHaveLength(3);
  }, 180_000);
});
