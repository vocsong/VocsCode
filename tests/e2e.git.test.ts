/**
 * End-to-end Git panel flow: a real repository whose GitHub data comes from a fake `gh` on PATH.
 * Clicking a PR row opens the same kind of detail dialog issues already have, with GitHub's
 * markdown body and metadata; the issue dialog keeps working, comment counts included. Both previews
 * pull the conversation's comments on open and render them below the description. The PR
 * table keeps the number in its own column at the default panel width and when the panel is wide.
 * A transcript link opens the Git panel in Standard and Zen and shows a merged PR outside the recent list.
 * The sidebar also finds that merge without opening the Git panel or mistaking an older open PR for it.
 * The row's New session action confirms first in a dialog carrying the review template, editable
 * before the session starts on the repo; the issue row does the same with the fix template. That
 * turn is not asserted, since no provider key is configured.
 * The Branches view runs against a real bare remote: a branch pushed and then deleted server-side
 * reads as live until Refresh re-syncs remote-tracking refs, and says "Deleted on origin" after.
 * Switching sessions keeps loaded Git rows visible and tracks the current linked worktree.
 * Sessions are seeded on disk so no harness and no provider key is involved in switching. Requires
 * `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import type { UiModeId } from '../src/shared/ui-modes';
import { expectQuietWindow, RUNNER_WINDOW, seedSettings } from './e2e-ui';
import { offlinePi } from './support/offline-pi';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const isWin = process.platform === 'win32';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
const launched: ElectronApplication[] = [];

afterAll(async () => {
  await Promise.all(launched.map((a) => a.close().catch(() => undefined)));
});

const PR_JSON =
  '[{"number":7,"title":"Ship the widget","state":"OPEN","headRefName":"feature/widget","baseRefName":"main","url":"https://github.com/acme/repo/pull/7",' +
  '"author":{"login":"octocat"},"body":"Adds the **widget** to the panel.","labels":[{"name":"enhancement","color":"00ff00"}],"comments":[{"body":"looks good"}],' +
  '"reviewDecision":"APPROVED","additions":24,"deletions":3}]';
const ISSUE_JSON =
  '[{"number":12,"title":"Widget is wobbly","state":"OPEN","url":"https://example.com/acme/repo/issues/12","author":{"login":"octocat"},' +
  '"body":"It **wobbles** badly.","labels":[{"name":"bug","color":"ff0000"}],"comments":[{"body":"me too"}]}]';
const PR_VIEW_JSON =
  '{"comments":[{"author":{"login":"reviewer"},"body":"Looks **good** to me.","createdAt":"2024-01-02T03:04:05Z",' +
  '"url":"https://example.com/acme/repo/pull/7#issuecomment-1","authorAssociation":"MEMBER"}]}';
const ISSUE_VIEW_JSON =
  '{"comments":[{"author":{"login":"octocat"},"body":"Me **too**.","createdAt":"2024-02-03T04:05:06Z",' +
  '"url":"https://example.com/acme/repo/issues/12#issuecomment-1"}]}';
const LINKED_PR_URL = 'https://github.com/acme/repo/pull/560';
const LINKED_ISSUE_URL = 'https://github.com/acme/repo/issues/12';
const LINKED_PR_VIEW_JSON = JSON.stringify({
  number: 560,
  title: 'Ship the usage toggle',
  state: 'MERGED',
  url: LINKED_PR_URL,
  headRefName: 'feature/usage-toggle',
  baseRefName: 'develop',
  body: 'Adds the **usage toggle**.',
  comments: [{ author: { login: 'reviewer' }, body: 'Verified in Electron.' }]
});

const OPEN_PR = JSON.parse(PR_JSON)[0];
const MERGE_GH = `
const fs = require('node:fs');
const { query, variables } = JSON.parse(fs.readFileSync(0, 'utf8'));
const pr = { ...${JSON.stringify(OPEN_PR)}, id: 'PR_widget', headRefOid: 'a'.repeat(40), isDraft: false, isMergeQueueEnabled: false,
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', squashTitle: 'Ship the widget (#7)', squashBody: 'Adds the widget to the panel.',
  mergeTitle: 'Merge pull request #7 from acme/feature/widget', mergeBody: 'Ship the widget' };
if (query.startsWith('mutation')) {
  fs.appendFileSync(__dirname + '/mutations.jsonl', JSON.stringify(variables.input) + '\\n');
  console.log(JSON.stringify({ data: { mergePullRequest: { pullRequest: { id: pr.id, merged: true } } } }));
} else {
  console.log(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE', mergeCommitAllowed: true, squashMergeAllowed: true, pullRequest: pr } } }));
}`;

const GH_SH = [
  '#!/bin/sh',
  'if [ "$1 $2" = "api graphql" ]; then exec node "$(dirname "$0")/merge.cjs"; fi',
  'case "$1 $2 $3" in',
  `  'pr view ${OPEN_PR.url}') echo '${JSON.stringify(OPEN_PR)}'; exit 0 ;;`,
  `  'pr view ${LINKED_PR_URL}'|'pr view 560') echo '${LINKED_PR_VIEW_JSON}'; exit 0 ;;`,
  'esac',
  'case "$1 $2" in',
  `  'pr list') echo '${PR_JSON}' ;;`,
  `  'pr view') echo '${PR_VIEW_JSON}' ;;`,
  `  'issue list') echo '${ISSUE_JSON}' ;;`,
  `  'issue view') echo '${ISSUE_VIEW_JSON}' ;;`,
  "  'auth status') echo 'Logged in to github.com account octocat (keyring)' ;;",
  'esac',
  'exit 0'
].join('\n');

const GH_CMD = [
  '@echo off',
  'if /i "%~1 %~2"=="api graphql" goto api',
  `if /i "%~1 %~2 %~3"=="pr view ${OPEN_PR.url}" goto open_pr`,
  `if /i "%~1 %~2 %~3"=="pr view ${LINKED_PR_URL}" goto linked_pr`,
  'if /i "%~1 %~2 %~3"=="pr view 560" goto linked_pr',
  `if /i "%~1"=="pr" if /i "%~2"=="list" echo ${PR_JSON}`,
  `if /i "%~1"=="pr" if /i "%~2"=="view" echo ${PR_VIEW_JSON}`,
  `if /i "%~1"=="issue" if /i "%~2"=="list" echo ${ISSUE_JSON}`,
  `if /i "%~1"=="issue" if /i "%~2"=="view" echo ${ISSUE_VIEW_JSON}`,
  'if /i "%~1"=="auth" if /i "%~2"=="status" echo Logged in to github.com account octocat (keyring)',
  'exit /b 0',
  ':api',
  'node "%~dp0merge.cjs"',
  'exit /b %errorlevel%',
  ':open_pr',
  `echo ${JSON.stringify(OPEN_PR)}`,
  'exit /b 0',
  ':linked_pr',
  `echo ${LINKED_PR_VIEW_JSON}`,
  'exit /b 0'
].join('\r\n');

/**
 * Seeds a repository and session with the fake gh, launches the app and normally opens the Git tab.
 * `seedRepo` runs after the initial commit so a test can add remotes, branches, and sessions.
 */
async function seedAndLaunch(
  { tag, panelWidth, assistantText = 'Hi', uiMode, seedRepo, windowBounds, openGit = true, sidebarSession, mergeSource }: {
    mergeSource?: 'tool' | 'handoff';
    tag: string;
    panelWidth: number;
    openGit?: boolean;
    sidebarSession?: Pick<SessionMeta, 'status' | 'worktreeBranch'>;
    windowBounds?: { x: number; y: number; width: number; height: number };
    assistantText?: string;
    uiMode?: UiModeId;
    seedRepo?: (project: string, git: (...args: string[]) => void) => Pick<SessionMeta, 'title' | 'cwd' | 'worktreeBranch'>[] | void;
  }
) {
  const tmp = path.join(os.tmpdir(), `vocs-code-git-${Date.now()}-${tag}`);
  const userData = path.join(tmp, 'userData');
  const project = path.join(tmp, 'project');
  const bin = path.join(tmp, 'bin');
  await fs.mkdir(userData, { recursive: true });
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(project, 'README.md'), '# git panel project\n');
  const gh = path.join(bin, isWin ? 'gh.cmd' : 'gh');
  await fs.writeFile(gh, isWin ? GH_CMD : GH_SH);
  await fs.writeFile(path.join(bin, 'merge.cjs'), MERGE_GH);
  if (!isWin) await fs.chmod(gh, 0o755);

  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-qm', 'init');
  const additionalSessions = seedRepo?.(project, git) ?? [];

  // A dismissed setup banner keeps the panel to its tables.
  const binaries = await offlinePi(userData, [{ id: 'git', provider: 'fixture', displayName: 'Git fixture' }]);
  await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { binaries, gitSetupSkipped: [project], panelWidth, uiMode, ...(windowBounds ? { windowBounds } : {}) }));

  const sid = 's_git_e2e';
  const session = {
    id: sid,
    title: 'Git panel',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    config: { harness: 'pi', projectRoot: project, permissionMode: 'ask' },
    cwd: project,
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
    queued: 0,
    ...sidebarSession
  } as SessionMeta;
  const items: TranscriptItem[] = [
    { id: 'u1', kind: 'user', ts: Date.now(), text: 'Hello' },
    { id: 'a1', kind: 'assistant', ts: Date.now(), text: assistantText }
  ];
  if (mergeSource) items.push({ id: 'merge_test', kind: 'info', level: 'info', text: 'Merge requested', ts: Date.now(),
    mergeRequest: { sessionId: sid, source: mergeSource, url: OPEN_PR.url, base: 'main', head: 'a'.repeat(40),
      summary: 'Adds the widget to the panel. All tests passed.', reason: 'This changes access to the widget.' } });
  const sessions = [session, ...additionalSessions.map((meta, i) => ({
    ...session, ...meta, id: `${sid}-${i}`, updatedAt: session.updatedAt - i - 1
  }))];
  await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
  await fs.mkdir(path.join(userData, 'sessions', sid), { recursive: true });
  await fs.writeFile(path.join(userData, 'sessions', sid, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) continue;
    if (/^(ANTHROPIC|OPENAI|DEEPSEEK|OPENROUTER|OPENCODE|GEMINI|GROQ|XAI|MISTRAL)_API_KEY$/.test(k)) continue;
    env[k] = v;
  }
  const pathKey = isWin ? Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH' : 'PATH';
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ''}`;
  env.VOCS_CODE_USER_DATA = userData;
  env.PI_CODING_AGENT_DIR = path.join(userData, 'pi');

  const launch = () => launchSeededGit(env, userData);
  const { app, win } = await launch();
  if (openGit) {
    const gitTab = uiMode === 'zen' ? win.locator('.panel-tab[title="Git"]') : win.locator('.panel-tab', { hasText: 'Git' });
    await gitTab.click();
  }
  return { app, win, launch };
}

async function launchSeededGit(env: Record<string, string>, userData: string) {
  const packaged = process.env.HARNESS_E2E_EXE;
  const app = await electron.launch({ executablePath: packaged || (require('electron') as string), args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js')], env, timeout: 60_000 });
  launched.push(app);
  const win: Page = await app.firstWindow();
  await win.waitForSelector('.brand', { timeout: 60_000 });
  // The suite runs off-screen and inactive so it does not disturb the desktop; assert the window itself.
  await expectQuietWindow(app);
  return { app, win };
}

/** Lands on the PR view of a seeded repo. Beside the sidebar and an open Git panel, the runner's
 * window leaves the session pane about 320px wide, which squeezes the header title. */
async function launchGitPanel(panelWidth: number, windowBounds?: typeof RUNNER_WINDOW): Promise<{ app: ElectronApplication; win: Page }> {
  const { app, win } = await seedAndLaunch({ tag: `pr-${panelWidth}`, panelWidth, windowBounds });
  await fs.mkdir(shots, { recursive: true });
  await win.getByTitle('Pull requests on GitHub (via gh)').click();
  await win.getByRole('button', { name: 'Read pull request #7: Ship the widget' }).waitFor({ timeout: 30_000 });
  return { app, win };
}

/**
 * Lands on the Branches view of a repo whose `feature/ghost` was pushed, then deleted on the server
 * the way it was in the report. The delete happens in the bare remote rather than through a
 * `git push --delete` from this checkout, because that command prunes the local remote-tracking ref
 * as it goes: deleting directly leaves this clone with the stale `origin/feature/ghost` the panel
 * has to cope with.
 */
async function launchBranchesPanel(): Promise<{ app: ElectronApplication; win: Page }> {
  const { app, win } = await seedAndLaunch({
    tag: 'branches',
    // Wide enough that the Status column is on screen: the narrow panel collapses it, and a
    // collapsed column is exactly where a stale row would go unnoticed.
    panelWidth: 760,
    seedRepo: (project, git) => {
      const origin = path.join(path.dirname(project), 'origin.git');
      execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'ignore' });
      git('remote', 'add', 'origin', origin);
      git('push', '-q', '-u', 'origin', 'HEAD');
      git('checkout', '-q', '-b', 'feature/ghost');
      git('-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-qm', 'ghost work', '--allow-empty');
      git('push', '-q', '-u', 'origin', 'feature/ghost');
      execFileSync('git', ['--git-dir', origin, 'branch', '-D', 'feature/ghost'], { stdio: 'ignore' });
    }
  });
  await win.locator('.branch-row', { hasText: 'feature/ghost' }).waitFor({ timeout: 30_000 });
  return { app, win };
}

describe.runIf(enabled)('sidebar PR status', () => {
  it('shows the latest mentioned PR as merged despite an older open branch PR', async () => {
    const { app, win } = await seedAndLaunch({
      tag: 'sidebar-pr', panelWidth: 420, openGit: false,
      sidebarSession: { status: 'pr', worktreeBranch: 'feature/widget' },
      assistantText: `Started ${LINKED_PR_URL}; also see https://github.com/acme/repo/pull/7. Now merged ${LINKED_PR_URL}.`,
      seedRepo: (_project, git) => git('checkout', '-qb', 'feature/widget')
    });
    const badge = win.getByTestId('session-row').filter({ hasText: 'Git panel' }).locator('.session-status');
    await badge.getByText('Merged', { exact: true }).waitFor({ timeout: 20_000 });
    await app.close();
  });
});

describe.runIf(enabled)('git panel PR merge', () => {
  it.each(['tool', 'handoff'] as const)('reopens a %s request and saves a single desktop decision', async (mergeSource) => {
    let mutations = '';
    const { app, win } = await seedAndLaunch({ tag: `inline-${mergeSource}`, panelWidth: 420, openGit: false, mergeSource,
      seedRepo: project => { mutations = path.join(path.dirname(project), 'bin', 'mutations.jsonl'); } });
    const card = win.getByRole('region', { name: 'Pull request handoff' });
    const confirm = card.getByRole('button', { name: 'Confirm squash and merge' });
    await confirm.waitFor({ timeout: 12_000 });
    expect(await card.innerText()).toContain('acme/repo#7');
    await card.getByText('Squash commit details').click();
    expect(await card.innerText()).toContain('Ship the widget (#7)');
    await fs.mkdir(shots, { recursive: true });
    await card.screenshot({ path: path.join(shots, `inline-merge-${mergeSource}.png`) });
    await expect(fs.access(mutations)).rejects.toMatchObject({ code: 'ENOENT' });
    if (mergeSource === 'tool') await confirm.dblclick();
    else await card.getByRole('button', { name: 'Dismiss' }).click();
    const result = card.getByText(mergeSource === 'tool' ? 'Squashed and merged' : 'Merge request dismissed');
    await result.waitFor({ timeout: 10_000 });
    await win.reload();
    await result.waitFor({ timeout: 12_000 });
    expect(await confirm.count()).toBe(0);
    if (mergeSource === 'tool') expect(JSON.parse(await fs.readFile(mutations, 'utf8'))).toEqual({
      pullRequestId: 'PR_widget', mergeMethod: 'SQUASH', expectedHeadOid: 'a'.repeat(40), commitBody: 'Adds the widget to the panel.', commitHeadline: 'Ship the widget (#7)'
    });
    else await expect(fs.access(mutations)).rejects.toMatchObject({ code: 'ENOENT' });
    await app.close();
  }, 60_000);

  it('confirms a merge commit from the inline card and persists the chosen method', async () => {
    let mutations = '';
    const { app, win, launch } = await seedAndLaunch({ tag: 'inline-merge-commit', panelWidth: 420, openGit: false, mergeSource: 'tool',
      seedRepo: project => { mutations = path.join(path.dirname(project), 'bin', 'mutations.jsonl'); } });
    const card = win.getByRole('region', { name: 'Pull request handoff' });
    await card.getByRole('button', { name: 'Confirm squash and merge' }).waitFor({ timeout: 12_000 });
    await card.getByLabel('Merge method').selectOption('MERGE');
    await card.getByText('Merge commit details').click();
    expect(await card.innerText()).toContain('Merge pull request #7 from acme/feature/widget');
    await expect(fs.access(mutations)).rejects.toMatchObject({ code: 'ENOENT' });
    await card.getByRole('button', { name: 'Confirm merge' }).click();
    await card.getByText('Merged with a merge commit').waitFor({ timeout: 10_000 });
    await win.reload();
    await card.getByText('Merged with a merge commit').waitFor({ timeout: 12_000 });
    expect(await card.getByRole('button', { name: 'Confirm merge' }).count()).toBe(0);
    await app.close();
    const restarted = await launch();
    const restored = restarted.win.getByRole('region', { name: 'Pull request handoff' });
    await restored.getByText('Merged with a merge commit').waitFor({ timeout: 12_000 });
    expect(await restored.getByRole('button', { name: /Confirm/ }).count()).toBe(0);
    expect(JSON.parse(await fs.readFile(mutations, 'utf8'))).toEqual({
      pullRequestId: 'PR_widget', mergeMethod: 'MERGE', expectedHeadOid: 'a'.repeat(40), commitBody: 'Ship the widget',
      commitHeadline: 'Merge pull request #7 from acme/feature/widget'
    });
    await restarted.app.close();
  }, 60_000);

  it.each(['SQUASH', 'MERGE'])('confirms %s with the reviewed message and exact head', async (method) => {
    const squash = method === 'SQUASH';
    let mutations = '';
    const { app, win } = await seedAndLaunch({
      tag: `merge-${method}`, panelWidth: 420, assistantText: `Ready: [#7](${OPEN_PR.url})`,
      seedRepo: (project) => { mutations = path.join(path.dirname(project), 'bin', 'mutations.jsonl'); }
    });
    if (squash) await win.getByRole('link', { name: '#7', exact: true }).click();
    else {
      await win.getByTitle('Pull requests on GitHub (via gh)').click();
      await win.getByRole('button', { name: 'Read pull request #7: Ship the widget' }).click();
    }
    await win.getByRole('dialog').getByRole('button', { name: 'Merge PR' }).click();
    if (!squash) await win.getByLabel('Merge method').selectOption('MERGE');
    expect(await win.getByLabel('Commit title').inputValue()).toBe(squash ? 'Ship the widget (#7)' : 'Merge pull request #7 from acme/feature/widget');
    expect(await win.getByLabel('Commit message').inputValue()).toBe(squash ? 'Adds the widget to the panel.' : 'Ship the widget');
    await fs.mkdir(shots, { recursive: true });
    await win.getByRole('dialog').screenshot({ path: path.join(shots, `git-panel-${method}.png`) });
    await win.getByLabel('Commit message').fill('Reviewed\nmessage');
    await expect(fs.access(mutations)).rejects.toMatchObject({ code: 'ENOENT' });
    await win.getByRole('button', { name: squash ? 'Confirm squash and merge' : 'Confirm merge' }).click();
    await win.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10_000 });
    expect(JSON.parse(await fs.readFile(mutations, 'utf8'))).toEqual({
      pullRequestId: 'PR_widget', mergeMethod: method, expectedHeadOid: 'a'.repeat(40), commitBody: 'Reviewed\nmessage',
      commitHeadline: squash ? 'Ship the widget (#7)' : 'Merge pull request #7 from acme/feature/widget'
    });
    await app.close();
  }, 120_000);
});

describe.runIf(enabled)('git panel PR details', () => {
  it.each(['standard', 'zen'] as const)('opens the linked pull request from a transcript with the Git panel closed in %s mode', async (uiMode) => {
    const { app, win } = await seedAndLaunch({
      tag: `pr-link-${uiMode}`,
      panelWidth: 420,
      uiMode,
      assistantText: `Merged [#560](${LINKED_PR_URL}) into develop (also tracked as PR #560). See [issue #12](${LINKED_ISSUE_URL}).`,
      seedRepo: (_project, git) => git('remote', 'add', 'origin', 'https://github.com/acme/repo.git')
    });
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as unknown as { __openedGitLinks: string[] }).__openedGitLinks = opened;
      shell.openExternal = async (url: string) => void opened.push(url);
    });
    const opened = () => app.evaluate(() => (globalThis as unknown as { __openedGitLinks: string[] }).__openedGitLinks);

    expect(await win.locator('html').getAttribute('data-ui')).toBe(uiMode);
    if (uiMode === 'zen') {
      const panel = win.locator('aside.panel');
      if (await panel.getAttribute('data-pinned') !== null) await win.getByRole('button', { name: 'Unpin side panel' }).click();
      // Its left end: the drawer slides out over the middle until something outside it is pressed.
      await win.getByText('Hello', { exact: true }).click({ position: { x: 20, y: 8 } });
      await expect.poll(async () => (await panel.boundingBox())?.width ?? Infinity).toBeLessThan(100);
    } else {
      const closePanel = win.getByRole('button', { name: 'Close panel' });
      await closePanel.click();
      await closePanel.waitFor({ state: 'hidden' });
    }
    await win.getByRole('link', { name: 'issue #12', exact: true }).click();
    await expect.poll(opened, { timeout: 10_000 }).toEqual([LINKED_ISSUE_URL]);

    // Bare PR shorthand resolves through git:repoSlug from the checkout's origin remote.
    const shorthand = win.getByRole('link', { name: 'PR #560', exact: true });
    await shorthand.waitFor({ timeout: 10_000 });
    expect(await shorthand.getAttribute('href')).toBe(LINKED_PR_URL);
    expect(await shorthand.getAttribute('data-link-kind')).toBe('pr');

    await win.getByRole('link', { name: '#560', exact: true }).click();
    const dialog = win.getByRole('dialog', { name: '#560 Ship the usage toggle', exact: true });
    await dialog.waitFor({ timeout: 10_000 });
    expect(await dialog.getByText('Merged', { exact: true }).isVisible()).toBe(true);
    expect(await dialog.locator('.pr-dialog-body strong').innerText()).toBe('usage toggle');
    await dialog.getByText('Verified in Electron.').waitFor({ timeout: 10_000 });
    expect(await opened()).toEqual([LINKED_ISSUE_URL]);

    await dialog.getByRole('button', { name: 'Open on GitHub' }).click();
    await expect.poll(opened, { timeout: 10_000 }).toEqual([LINKED_ISSUE_URL, LINKED_PR_URL]);
    await dialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await win.getByRole('button', { name: 'Read pull request #7: Ship the widget' }).waitFor({ timeout: 10_000 });
    await app.close();
  }, 180_000);

  it('opens a pull request dialog from its row and keeps the issue dialog working', async () => {
    const { app, win } = await launchGitPanel(420);

    // Default panel width: the number is its own column and the author/updated columns collapse.
    expect(await win.locator('.pr-cols > span:visible').allInnerTexts()).toEqual(['#', 'Pull request', 'Status', 'Actions']);
    expect(await win.locator('.pr-row .pr-num').first().innerText()).toBe('#7');
    await win.screenshot({ path: path.join(shots, 'git-panel-00-pr-table.png') });

    await win.getByRole('button', { name: 'Read pull request #7: Ship the widget' }).click();
    await win.waitForSelector('.pr-dialog-body', { timeout: 10_000 });
    expect(await win.locator('.modal-title').innerText()).toContain('#7');
    expect(await win.locator('.modal-title').innerText()).toContain('Ship the widget');
    const prMeta = await win.locator('.pr-dialog-meta').innerText();
    expect(prMeta).toContain('feature/widget → main');
    expect(prMeta).toContain('enhancement');
    expect(prMeta).toContain('1 comment');
    expect(prMeta).toContain('Approved');
    // GitHub's markdown is rendered, not dumped as source text.
    expect(await win.locator('.pr-dialog-body strong').innerText()).toBe('widget');
    // The conversation is fetched on open and rendered below the description.
    await win.waitForSelector('.pr-dialog-body ~ .git-comments .git-comment-body', { timeout: 10_000 });
    expect(await win.locator('.git-comments').innerText()).toMatch(/comments \(1\)/i);
    expect(await win.locator('.git-comments').innerText()).toContain('reviewer');
    expect(await win.locator('.git-comment-body strong').innerText()).toBe('good');
    expect(await win.locator('.modal-footer').innerText()).toContain('Merge PR');
    await win.screenshot({ path: path.join(shots, 'git-panel-01-pr-dialog.png') });
    await win.keyboard.press('Escape');
    await win.waitForSelector('.modal', { state: 'detached', timeout: 10_000 });

    // The Issues view still opens its dialog, and `gh`'s comment array now counts as one comment.
    await win.getByTitle('Issues on GitHub (via gh)').click();
    const issueRow = win.getByRole('button', { name: 'Read issue #12: Widget is wobbly' });
    await issueRow.waitFor({ timeout: 30_000 });
    await issueRow.click();
    await win.waitForSelector('.issue-dialog-body', { timeout: 10_000 });
    expect(await win.locator('.issue-dialog-meta').innerText()).toContain('1 comment');
    expect(await win.locator('.issue-dialog-body').innerText()).toContain('It wobbles badly.');
    await win.waitForSelector('.issue-dialog-body ~ .git-comments .git-comment-body', { timeout: 10_000 });
    expect(await win.locator('.git-comments').innerText()).toMatch(/comments \(1\)/i);
    expect(await win.locator('.git-comments').innerText()).toContain('Me too');

    await app.close();
  }, 180_000);

  it('keeps the full pull request table when the panel is wide', async () => {
    const { app, win } = await launchGitPanel(760);

    expect(await win.locator('.pr-cols > span:visible').allInnerTexts()).toEqual(['#', 'Pull request', 'Author', 'Updated', 'Status', 'Actions']);
    const num = await win.locator('.pr-row .pr-num').first().boundingBox();
    const title = await win.locator('.pr-row .pr-title').first().boundingBox();
    expect(num).not.toBeNull();
    expect(title).not.toBeNull();
    // The number ends before the title starts: a real column, not inline text.
    expect(num!.x + num!.width).toBeLessThanOrEqual(title!.x);
    await win.screenshot({ path: path.join(shots, 'git-panel-02-pr-table-wide.png') });

    await app.close();
  }, 180_000);
});

describe.runIf(enabled)('git panel PR review session', () => {
  it('confirms the review prompt in a dialog, then starts the session on the repo', async () => {
    // A runner-sized window: the new session's name must stay visible in a squeezed header.
    const { app, win } = await launchGitPanel(420, RUNNER_WINDOW);

    // The ⋯ menu is gone: the row keeps the GitHub link and gains the New session action.
    expect(await win.locator('.pr-row .branch-actions .btn').count()).toBe(2);
    await win.getByRole('button', { name: 'New session to review PR #7' }).click();

    // The action confirms first: the dialog is seeded with the review template, and nothing is
    // created until it is confirmed.
    const promptBox = win.getByTestId('pr-review-prompt');
    await promptBox.waitFor({ timeout: 30_000 });
    expect(await promptBox.inputValue()).toContain('Review pull request #7 "Ship the widget"');
    expect(await win.locator('[data-testid="session-row"]', { hasText: 'Review PR #7' }).count()).toBe(0);

    // Whatever is left in the dialog is the session's first message.
    await promptBox.fill('Custom brief for PR #7.\nRun `gh pr diff 7` and flag risks.');
    await promptBox.press('Enter');

    // The app switches to a session titled for the PR, open on the review template. The seeded
    // session's own transcript is already on screen, so wait for the new session's title and
    // prompt instead of the first user message that happens to be visible.
    await win.waitForSelector('[data-testid="session-title"][title="Review PR #7"]', { timeout: 30_000 });
    const opened = win.locator('.msg-user .msg-text', { hasText: 'Custom brief for PR #7' });
    await opened.first().waitFor({ timeout: 30_000 });
    const promptText = await opened.first().innerText();
    expect(await win.getByTestId('session-title').innerText()).toBe('Review PR #7');
    expect(promptText).toContain('Custom brief for PR #7.');
    expect(promptText).toContain('gh pr diff 7');
    // On the repo itself rather than an isolated worktree: the sidebar row carries no worktree tag.
    const row = win.locator('[data-testid="session-row"]', { hasText: 'Review PR #7' });
    expect(await row.count()).toBe(1);
    expect(await row.locator('.session-worktree').count()).toBe(0);
    // The Git panel re-renders for the new session, so the table is back with the review running.
    await win.waitForSelector('.pr-row', { timeout: 30_000 });
    await win.screenshot({ path: path.join(shots, 'git-panel-03-pr-review-session.png') });

    await app.close();
  }, 180_000);
});

describe.runIf(enabled)('git panel branch state', () => {
  it.each<UiModeId>(['standard', 'zen'])('keeps loaded branches visible while switching sessions in %s', async (uiMode) => {
    const worktreeBranch = 'feature/session-switch';
    const { app, win } = await seedAndLaunch({
      tag: `switch-${uiMode}`,
      panelWidth: 420,
      uiMode,
      seedRepo: (project, git) => {
        const cwd = path.join(path.dirname(project), 'linked-worktree');
        git('worktree', 'add', '-q', '-b', worktreeBranch, cwd);
        return [{ title: 'Same checkout', cwd: project }, { title: 'Linked worktree', cwd, worktreeBranch }];
      }
    });
    const switchTo = async (title: string) => {
      const row = win.getByTestId('session-row').filter({ hasText: title });
      await (uiMode === 'zen' ? row.locator('.session-pin') : row).click();
      await expect.poll(() => win.getByTestId('session-title').getAttribute('title')).toBe(title);
    };
    const table = win.locator('.panel-top .branches-table');
    const currentBranch = table.locator('.branch-row').filter({ has: win.getByText('Current', { exact: true }) }).locator('.branch-name > .mono');
    const initialBranch = await currentBranch.innerText({ timeout: 30_000 });
    const initialTable = await table.elementHandle();

    await switchTo('Same checkout');
    expect(await initialTable.evaluate((node) => node.isConnected)).toBe(true);
    expect(await currentBranch.innerText()).toBe(initialBranch);

    await switchTo('Linked worktree');
    await expect.poll(() => currentBranch.innerText({ timeout: 1_000 }), { timeout: 30_000 }).toBe(worktreeBranch);
    const worktreeTable = await table.elementHandle();

    await switchTo('Git panel');
    expect(await worktreeTable.evaluate((node) => node.isConnected)).toBe(true);
    expect(await currentBranch.innerText()).toBe(initialBranch);

    await app.close();
  }, 180_000);

  it('re-syncs on refresh and marks a branch deleted on the server', async () => {
    const { app, win } = await launchBranchesPanel();
    const ghostRow = win.locator('.branch-row', { hasText: 'feature/ghost' });

    // The report's symptom: the local ref outlives the server's branch, so the stale row reads as live.
    expect(await ghostRow.innerText()).toContain('synced');
    expect(await ghostRow.innerText()).not.toContain('Deleted on origin');
    expect(await ghostRow.locator('.ahead').innerText()).toBe('↑1');
    await fs.mkdir(shots, { recursive: true });
    await win.screenshot({ path: path.join(shots, 'git-panel-05-branches-stale.png') });

    await win.getByTitle(/^Refresh/).click();
    await ghostRow.getByText('Deleted on origin').waitFor({ timeout: 30_000 });
    // The branch is still there — only its server copy is gone, and the panel says so instead of hiding it.
    expect(await win.locator('.branch-row', { hasText: 'feature/ghost' }).count()).toBe(1);
    expect(await ghostRow.innerText()).not.toContain('synced');
    expect(await ghostRow.locator('.ahead').innerText()).toBe('↑1');
    await win.screenshot({ path: path.join(shots, 'git-panel-06-branches-gone.png') });

    await app.close();
  }, 180_000);
});

describe.runIf(enabled)('git panel issue session', () => {
  it('confirms the fix prompt in a dialog, then starts the session on the repo', async () => {
    const { app, win } = await launchGitPanel(420, RUNNER_WINDOW);

    await win.getByTitle('Issues on GitHub (via gh)').click();
    const issueRow = win.getByRole('button', { name: 'Read issue #12: Widget is wobbly' });
    await issueRow.waitFor({ timeout: 30_000 });
    // Like the PR row: the GitHub link and the New session action, nothing else.
    expect(await win.locator('.issue-row .branch-actions .btn').count()).toBe(2);

    await win.getByRole('button', { name: 'New session on issue #12' }).click();

    // The action confirms first: the dialog is seeded with the fix template, and nothing is created
    // until it is confirmed.
    const promptBox = win.getByTestId('issue-prompt');
    await promptBox.waitFor({ timeout: 30_000 });
    expect(await promptBox.inputValue()).toContain('Fix issue #12 "Widget is wobbly"');
    expect(await win.locator('[data-testid="session-row"]', { hasText: 'Fix issue #12' }).count()).toBe(0);

    // Whatever is left in the dialog is the session's first message.
    await promptBox.fill('Custom brief for issue #12.\nStart with the wobble regression test.');
    await promptBox.press('Enter');

    // The app switches to a session titled for the issue, open on the fix template.
    await win.waitForSelector('[data-testid="session-title"][title="Fix issue #12"]', { timeout: 30_000 });
    const opened = win.locator('.msg-user .msg-text', { hasText: 'Custom brief for issue #12' });
    await opened.first().waitFor({ timeout: 30_000 });
    const promptText = await opened.first().innerText();
    expect(await win.getByTestId('session-title').innerText()).toBe('Fix issue #12');
    expect(promptText).toContain('Custom brief for issue #12.');
    expect(promptText).toContain('wobble regression test');
    // On the repo itself rather than an isolated worktree: the sidebar row carries no worktree tag.
    const row = win.locator('[data-testid="session-row"]', { hasText: 'Fix issue #12' });
    expect(await row.count()).toBe(1);
    expect(await row.locator('.session-worktree').count()).toBe(0);
    await win.waitForSelector('.issue-row', { timeout: 30_000 });
    await win.screenshot({ path: path.join(shots, 'git-panel-04-issue-session.png') });

    await app.close();
  }, 180_000);
});
