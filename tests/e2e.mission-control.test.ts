/**
 * Electron end-to-end for Mission Control (docs/ASSIGNMENTS.md): Assignments seeded on disk (no
 * harness or provider involved) appear grouped by who acts next; the sidebar entry carries the
 * needs-you count (on Zen's closed rail too); the inspector shows the pipeline, the next step, the
 * review, the app-run checks and the audit timeline of the selected one; and the New assignment
 * form reports the host's policy refusal without starting anything. Issue creation choices are
 * checked at the IPC boundary without calling GitHub.
 * Review screenshots land in tests/artifacts/mission-control-*.png.
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { AssignmentEvent } from '../src/shared/assignments';
import type { SessionMeta } from '../src/shared/types';
import { expectQuietWindow, isolatedEnv, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
let app: ElectronApplication | null = null;
let page: Page | null = null;

afterEach(async ({ task }) => {
  if (task.result?.state === 'fail' && page) {
    await fs.mkdir(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, 'e2e-fail-mission-control.png') }).catch(() => undefined);
  }
  await app?.close().catch(() => undefined);
  app = null;
  page = null;
});

const NOW = Date.now();
const MIN = 60_000;
const SHA = (c: string) => c.repeat(40);

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** One Assignment record as the host keeps it (`<userData>/assignments/records/<id>.json`). */
function record(id: string, over: Record<string, unknown>, project: string) {
  return {
    v: 1, id, rev: 3, title: 'Untitled', source: { kind: 'mission' }, preset: { id: 'classic', version: 1 }, status: 'running', projectRoot: project,
    baseBranch: 'develop', branch: `mission/${id.slice(2)}`, runs: [{ missionId: `m_${id.slice(2)}`, leadId: `s_lead_${id.slice(2)}`, startedAt: NOW - 90 * MIN }],
    createdAt: NOW - 90 * MIN, updatedAt: NOW - 30 * MIN, ...over
  };
}

async function seed(tmp: string, settings: Record<string, unknown>): Promise<{ userData: string; project: string }> {
  const userData = path.join(tmp, 'userData');
  const project = path.join(tmp, 'webshop');
  await fs.mkdir(userData, { recursive: true });
  await fs.mkdir(project, { recursive: true });
  git(project, 'init', '-q');
  git(project, 'checkout', '-qb', 'develop');
  git(project, 'config', 'user.email', 'test@example.com');
  git(project, 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(project, 'README.md'), '# webshop\n');
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'init');
  await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { windowBounds: { width: 1280, height: 860 }, ...settings }));
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };
  const sessions: SessionMeta[] = [{ id: 's_plain', title: 'Tidy the checkout flow', createdAt: NOW - 5 * MIN, updatedAt: NOW - 5 * MIN, config: { harness: 'native', projectRoot: project, permissionMode: 'ask' }, cwd: project, status: 'idle', harnessRef: {}, usage }];
  await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
  await fs.mkdir(path.join(userData, 'sessions', 's_plain'), { recursive: true });
  await fs.writeFile(path.join(userData, 'sessions', 's_plain', 'transcript.jsonl'), '');

  const checks = { runId: 'cr_1', sha: SHA('a'), policyDigest: SHA('d').slice(0, 64), startedAt: NOW - 40 * MIN, finishedAt: NOW - 36 * MIN, outcome: 'pass', results: [
    { id: 'typecheck', required: true, status: 'PASS', durationMs: 41_000, exitCode: 0 },
    { id: 'unit', required: true, status: 'PASS', durationMs: 128_000, exitCode: 0 },
    { id: 'e2e', required: false, status: 'FAIL', durationMs: 95_000, exitCode: 1 }
  ] };
  const records = [
    record('a_ready', { title: 'Fix the login redirect for signed-in users', brief: 'Signed-in users who open /login are sent back to /login instead of /home.', source: { kind: 'request', issueUrl: 'https://github.com/acme/webshop/issues/42' }, preset: { id: 'issue_pr', version: 1, variant: 'bug' }, criteria: ['Signed-in users land on /home', 'Signed-out users still see /login'], status: 'pr_open', stage: 'ready', review: { status: 'approved', sha: SHA('a'), changesRounds: 1, blocking: 0, suggestions: 1 }, checks, pr: { url: 'https://github.com/acme/webshop/pull/57' }, rev: 9, updatedAt: NOW - 2 * MIN }, project),
    record('a_interrupted', { title: 'Split the order parser into modules', brief: 'Split src/orders/parse.ts into one module per format.', status: 'interrupted', updatedAt: NOW - 20 * MIN }, project),
    record('a_review', { title: 'Add CSV export to the sales report', brief: 'Add a CSV download next to the sales report table.', source: { kind: 'request' }, preset: { id: 'issue_pr', version: 1, variant: 'feature' }, status: 'running', stage: 'reviewing', review: { status: 'requested', sha: SHA('b'), changesRounds: 0, blocking: 0, suggestions: 0 }, updatedAt: NOW - 4 * MIN }, project),
    record('a_ci', { title: 'Tighten the settings layout on small screens', brief: 'The settings form overflows below 900px.', source: { kind: 'request' }, preset: { id: 'issue_pr', version: 1, variant: 'ui' }, status: 'pr_open', stage: 'ci', checks: { ...checks, runId: 'cr_2', sha: SHA('c'), results: checks.results.slice(0, 2) }, review: { status: 'approved', sha: SHA('c'), changesRounds: 0, blocking: 0, suggestions: 0 }, pr: { url: 'https://github.com/acme/webshop/pull/58' }, updatedAt: NOW - 6 * MIN }, project),
    record('a_notes', { title: 'Write the release notes for 2.4', brief: 'Draft the 2.4 release notes from the merged PRs.', status: 'running', updatedAt: NOW - 8 * MIN }, project),
    record('a_merged', { title: 'Cache product thumbnails', source: { kind: 'request' }, preset: { id: 'issue_pr', version: 1, variant: 'feature' }, status: 'merged', stage: 'ready', pr: { url: 'https://github.com/acme/webshop/pull/51', outcome: 'merged', mergeSha: SHA('e') }, runs: [{ missionId: 'm_merged', leadId: 's_gone', startedAt: NOW - 600 * MIN, endedAt: NOW - 300 * MIN }], updatedAt: NOW - 300 * MIN }, project),
    record('a_stopped', { title: 'Try a new search index', status: 'stopped', updatedAt: NOW - 900 * MIN }, project)
  ];
  await fs.mkdir(path.join(userData, 'assignments', 'records'), { recursive: true });
  for (const r of records) await fs.writeFile(path.join(userData, 'assignments', 'records', `${r.id}.json`), JSON.stringify(r));

  const at = (minAgo: number) => NOW - minAgo * MIN;
  const ev = (n: number, minAgo: number, e: Partial<AssignmentEvent>): AssignmentEvent => ({ v: 1, id: `ae_${n}`, at: at(minAgo), assignmentId: 'a_ready', rev: n, actor: { kind: 'app' }, type: 'assignment.status', ...e });
  const events = [
    ev(1, 90, { type: 'assignment.created', actor: { kind: 'owner' }, to: 'running' }),
    ev(1, 90, { type: 'run.started', actor: { kind: 'owner' }, missionId: 'm_ready' }),
    ev(2, 60, { type: 'review.requested', sha: SHA('9') }),
    ev(3, 55, { type: 'review.returned', sha: SHA('9'), verdict: 'changes' }),
    ev(4, 45, { type: 'review.requested', sha: SHA('a') }),
    ev(5, 42, { type: 'review.returned', sha: SHA('a'), verdict: 'approve' }),
    ev(6, 36, { type: 'checks.recorded', sha: SHA('a'), outcome: 'pass' }),
    ev(7, 34, { type: 'pr.linked', prUrl: 'https://github.com/acme/webshop/pull/57' }),
    ev(8, 34, { type: 'assignment.status', from: 'running', to: 'pr_open' })
  ];
  const month = new Date(NOW);
  const segment = `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
  await fs.mkdir(path.join(userData, 'assignments', 'audit'), { recursive: true });
  await fs.writeFile(path.join(userData, 'assignments', 'audit', segment), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { userData, project };
}

async function launch(userData: string): Promise<Page> {
  const home = path.join(userData, 'home');
  const env = isolatedEnv(userData, {
    HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: path.join(userData, 'claude'), CODEX_HOME: path.join(userData, 'codex'), PI_CODING_AGENT_DIR: path.join(userData, 'pi')
  });
  for (const key of ['ELECTRON_RENDERER_URL', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GOOGLE_API_KEY']) delete env[key];
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.PI_CODING_AGENT_DIR]) await fs.mkdir(dir, { recursive: true });
  app = await electron.launch({
    executablePath: require('electron') as string,
    args: [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])],
    env,
    timeout: 60_000
  });
  const win = await app.firstWindow();
  await win.waitForSelector('.shell > .app', { timeout: 60_000 });
  await expectQuietWindow(app);
  await win.setViewportSize({ width: 1280, height: 860 });
  page = win;
  return win;
}

async function shot(win: Page, name: string): Promise<void> {
  // Over the page header: no row, rail or drawer reacts to the pointer there.
  await win.mouse.move(1000, 70);
  await win.waitForTimeout(400);
  await fs.mkdir(shots, { recursive: true });
  await win.screenshot({ path: path.join(shots, `mission-control-${name}.png`) });
}

const BLUEPRINT = { theme: 'light', palette: 'midnight' };

describe.runIf(enabled)('electron e2e: Mission Control', () => {
  it('groups every Assignment by who acts next and inspects one: pipeline, next step, review, checks and timeline', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mc-'));
    const { userData } = await seed(tmp, BLUEPRINT);
    const win = await launch(userData);

    // The sidebar entry, at the top, counts what needs you.
    await expect.poll(() => win.getByTestId('sidebar-missions-count').textContent()).toBe('2');
    await win.getByTestId('sidebar-missions').click();
    await win.getByTestId('mission-control').waitFor();
    // The title bar says where you are.
    await expect.poll(() => win.locator('.titlebar-search-text').textContent()).toBe('Mission Control');

    const group = (id: string) => win.getByTestId(`mc-group-${id}`).getByTestId('mc-row');
    expect(await group('needs_you').count()).toBe(2);
    expect(await group('running').count()).toBe(3);
    expect(await group('done').count()).toBe(2);
    // A draft waiting on CI is running, not waiting on you.
    expect(await win.getByTestId('mc-group-running').locator('[data-assignment-id="a_ci"]').count()).toBe(1);

    // The first one that needs you is open: ready to merge after a review and passing checks.
    const inspector = win.getByTestId('mc-inspector');
    await expect.poll(() => inspector.locator('.mc-detail-title').textContent()).toBe('Fix the login redirect for signed-in users');
    expect(await inspector.getByTestId('mc-decision').textContent()).toContain('Next: You');
    expect(await inspector.getByTestId('mc-decision').textContent()).toContain('Review the PR and merge it on GitHub.');
    expect(await inspector.locator('.mc-step-current .mc-step-label').textContent()).toBe('Ready');
    expect(await inspector.getByTestId('mc-review').textContent()).toContain('Approved');
    expect(await inspector.getByTestId('mc-checks').locator('tr').count()).toBe(3);
    expect(await inspector.getByTestId('mc-checks').textContent()).toContain('(optional)');
    await expect.poll(() => inspector.getByTestId('mc-timeline').locator('li').count()).toBe(9);
    expect(await inspector.getByTestId('mc-timeline').locator('li').first().textContent()).toContain('Running → PR open');
    await shot(win, 'blueprint');

    // Other rows: waiting on CI, and in review.
    await win.locator('[data-assignment-id="a_ci"]').click();
    await expect.poll(() => inspector.getByTestId('mc-decision').textContent()).toContain('Next: GitHub CI');
    await win.locator('[data-assignment-id="a_review"]').click();
    await expect.poll(() => inspector.locator('.mc-step-current .mc-step-label').textContent()).toBe('Review');
    await win.locator('[data-assignment-id="a_interrupted"]').click();
    await expect.poll(() => inspector.getByTestId('mc-decision').textContent()).toContain('Resume it when you are ready');

    // Even with issue creation requested, a repo with no policy or origin fails on policy first.
    const before = await win.locator('.sidebar .session-row').count();
    await win.getByTestId('mc-new').click();
    // The issue picker reads issues through a session in the project, which this one has.
    expect(await win.getByTestId('mc-load-issues').isEnabled()).toBe(true);
    expect(await win.getByRole('checkbox', { name: 'Create a GitHub issue on Start' }).isChecked()).toBe(true);
    await win.getByTestId('mc-brief').fill('Add a coupon field to the checkout');
    await win.getByTestId('mc-create').click();
    await expect.poll(() => win.locator('.mc-form-error').textContent()).toMatch(/needs the repository's check policy.*A GitHub issue is not required/);
    await shot(win, 'new-blueprint');
    expect(await win.locator('.sidebar .session-row').count()).toBe(before);
  });

  it('explains publishing and sends issue creation only when checked and eligible', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mc-issue-'));
    const { userData } = await seed(tmp, BLUEPRINT);
    const win = await launch(userData);
    const electronApp = app!;
    await electronApp.evaluate(({ ipcMain }) => {
      const requests: unknown[] = [];
      Object.assign(globalThis, { assignmentCreateRequests: requests });
      ipcMain.removeHandler('assignments:create');
      ipcMain.handle('assignments:create', (_event, request: unknown) => {
        requests.push(request);
        throw new Error('Offline fixture: request captured');
      });
    });
    const requests = () => electronApp.evaluate(() => (globalThis as typeof globalThis & { assignmentCreateRequests: unknown[] }).assignmentCreateRequests);

    await win.getByTestId('sidebar-missions').click();
    await win.getByTestId('mc-new').click();
    const form = win.locator('.mc-form');
    expect(await form.textContent()).toContain('committed .github/vocs-code-policy.json with at least one required check');
    expect(await form.textContent()).toContain('Investigations stay local and don’t require this policy');
    const issue = win.getByRole('textbox', { name: 'Existing GitHub issue URL (optional)' });
    const createIssue = win.getByRole('checkbox', { name: 'Create a GitHub issue on Start' });
    const start = win.getByTestId('mc-create');
    expect(await createIssue.isChecked()).toBe(true);
    expect(await form.textContent()).toContain('sends the brief and acceptance criteria to GitHub');
    expect(await form.textContent()).toContain('the project’s origin repository');
    await win.getByTestId('mc-brief').fill('Add CSV export');
    await win.getByRole('textbox', { name: /Acceptance criteria/ }).fill('- Export includes headers');

    const submit = async (count: number) => {
      await start.click();
      await expect.poll(async () => (await requests()).length).toBe(count);
      await expect.poll(() => start.isEnabled()).toBe(true);
      return (await requests())[count - 1];
    };
    const checked = await submit(1);
    expect(checked).toMatchObject({ variant: 'feature', brief: 'Add CSV export', criteria: ['Export includes headers'], createIssue: true });
    expect(checked).not.toHaveProperty('issueUrl');

    const url = 'https://github.com/acme/webshop/issues/42';
    await issue.fill(url);
    expect(await createIssue.count()).toBe(0);
    const linked = await submit(2);
    expect(linked).toMatchObject({ issueUrl: url });
    expect(linked).not.toHaveProperty('createIssue');

    await issue.clear();
    expect(await createIssue.isChecked()).toBe(true);
    await win.getByTestId('mc-variant').selectOption('investigate');
    expect(await createIssue.count()).toBe(0);
    const investigation = await submit(3);
    expect(investigation).toMatchObject({ variant: 'investigate' });
    expect(investigation).not.toHaveProperty('createIssue');

    await win.getByTestId('mc-variant').selectOption('feature');
    await createIssue.uncheck();
    const noIssue = await submit(4);
    expect(noIssue).not.toHaveProperty('createIssue');
    expect(noIssue).not.toHaveProperty('issueUrl');
  });

  it('looks right in Dark', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mc-dark-'));
    const { userData } = await seed(tmp, { theme: 'dark' });
    const win = await launch(userData);
    await win.getByTestId('sidebar-missions').click();
    await win.getByTestId('mc-inspector').waitFor();
    await shot(win, 'dark');
  });

  it('puts a mark with the count at the top of Zen’s rail, readable while the rail is closed', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mc-zen-'));
    const { userData } = await seed(tmp, { ...BLUEPRINT, uiMode: 'zen' });
    const win = await launch(userData);
    await expect.poll(() => win.evaluate(() => document.documentElement.getAttribute('data-ui'))).toBe('zen');
    await win.mouse.move(900, 400);
    const count = win.getByTestId('sidebar-missions-count');
    await expect.poll(() => count.textContent()).toBe('2');
    // On the closed rail: inside its 52px, and the first mark under the brand.
    const box = await count.boundingBox();
    expect(box && box.x + box.width).toBeLessThanOrEqual(52);
    const markTop = (await win.getByTestId('sidebar-missions').boundingBox())!.y;
    const listTop = (await win.locator('.sidebar-viewswitch').boundingBox())!.y;
    expect(markTop).toBeLessThan(listTop);
    await shot(win, 'zen-rail');
    // The closed rail clips the row to its mark: click the mark itself.
    const mark = (await win.getByTestId('sidebar-missions').locator('.icon').boundingBox())!;
    await win.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
    await win.getByTestId('mission-control').waitFor();
    await win.mouse.move(900, 400);
    await shot(win, 'zen');
  });
});
