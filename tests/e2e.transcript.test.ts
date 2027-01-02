/**
 * Electron end-to-end for the transcript's layers of collapse: every assistant message stays on
 * screen, the steps between two messages sit behind a "Worked …" header, thinking stays behind its
 * own toggle, and commands render as compact rows that expand into a shell panel. Completed replies
 * can be copied as raw Markdown. The session and transcript are seeded on disk, so no harness and
 * no provider key are involved. Requires
 * `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { randomFillSync } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { Routine } from '../src/shared/routines';
import type { ApprovalRequest, SessionMeta, TranscriptItem } from '../src/shared/types';
import { expectQuietWindow, isolatedEnv, RUNNER_WINDOW, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
let app: ElectronApplication | null = null;

// After every test, not once at the end: the next test would only replace the reference.
afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = null;
});

const SID = 's_transcript_e2e';
const T = Date.now() - 600_000;
const FINAL_MARKDOWN = '\n## Done\n\n- **Task** — resolved the `npm run update` Electron EBUSY failure.\n- **Files** — no tracked source files changed.\n';

/** A finished turn that worked in two stretches around a message, then a turn with a reply and a background follow-up. */
function transcript(): TranscriptItem[] {
  const historical = { id: 'u1', kind: 'user' as const, ts: T, text: 'Resolve the npm run update EBUSY failure.', origin: 'mission', mission: { kind: 'kickoff' } };
  return [
    historical,
    {
      id: 'a1',
      kind: 'assistant',
      ts: T + 1,
      text: 'npm install is trying to replace Electron’s default_app.asar, but an Electron process still has that file open. I’ll find the exact processes first.',
      thinking: 'Enumerate electron processes and read their command lines before killing anything.'
    },
    {
      id: 'c1',
      kind: 'tool',
      ts: T + 2,
      name: 'shell',
      hint: 'execute',
      summary: 'Get-Process electron,node -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,Path',
      output: '94884 node    C:\\Program Files\\nodejs\\node.exe\n97720 node    C:\\Users\\vocs\\AppData\\Local\\OpenAI\\Codex\\runtimes\\cua\\node.exe',
      status: 'done',
      durationMs: 1200
    },
    { id: 'a2', kind: 'assistant', ts: T + 3, text: 'A blanket kill would be unsafe, so I am resolving the three orphaned trees precisely.' },
    {
      id: 'c2',
      kind: 'tool',
      ts: T + 4,
      name: 'shell',
      title: 'Run command',
      hint: 'execute',
      summary: 'Get-CimInstance Win32_Process | Where-Object { $_.Name -in @(\'electron.exe\',\'node.exe\') } | Select-Object ProcessId,CommandLine',
      output: '51964  "node" "…\\node_modules\\electron\\cli.js" tests/e2e.ui',
      status: 'done',
      durationMs: 800
    },
    {
      id: 'c3',
      kind: 'tool',
      ts: T + 5,
      name: 'shell',
      hint: 'execute',
      summary: '$ids=@(51964,73228,73716); Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } | Stop-Process -Force',
      output: 'Terminated 51964, 73228, 73716',
      status: 'done',
      durationMs: 640
    },
    { id: 'r1', kind: 'tool', ts: T + 6, name: 'mcp__vocs_mission__mission_status', hint: 'read', summary: 'Historical tool result', status: 'done', durationMs: 40, output: 'Previously saved status'  },
    {
      id: 'f1',
      kind: 'assistant',
      ts: T + 7,
      text: FINAL_MARKDOWN,
      phase: 'final'
    },
    { id: 'turn1', kind: 'turn', ts: T + 8, status: 'completed', durationMs: 197_000, costUsd: 0.04, usage: { inputTokens: 4200, outputTokens: 900 } },
    { id: 'u2', kind: 'user', ts: T + 60_000, text: 'Can I retry the update now?' },
    { id: 'f2', kind: 'assistant', ts: T + 60_001, text: 'Yes, the orphaned processes are gone. Retry npm run update.' },
    // A hidden background completion resumes Pi inside the same visual turn, with no phase or
    // intervening user row recorded on disk. The lookup must not hide the already-sent reply.
    { id: 'lookup', kind: 'tool', ts: T + 60_002, name: 'subagent_result', hint: 'agent', status: 'done' },
    { id: 'f3', kind: 'assistant', ts: T + 60_003, text: 'The background review also confirmed the update can be retried.' },
    { id: 'turn2', kind: 'turn', ts: T + 60_004, status: 'completed', durationMs: 42_000 }
  ];
}

async function completionTimes(win: Page) {
  const footers = win.locator('.turn-footer.turn-completed');
  await footers.nth(1).waitFor({ state: 'visible', timeout: 30_000 });
  expect(await footers.count()).toBe(2);
  for (let i = 0; i < 2; i++) {
    expect(await footers.nth(i).innerText()).toContain('Turn complete');
    await footers.nth(i).locator('time').waitFor({ state: 'visible', timeout: 10_000 });
  }
  const actual = await footers.locator('time').evaluateAll((elements) => elements.map((element) => ({
    dateTime: element.getAttribute('datetime'),
    text: (element as HTMLElement).innerText
  })));
  const expected = await win.evaluate((timestamps) => timestamps.map((ts) => ({
    dateTime: new Date(ts).toISOString(),
    text: new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
  })), [T + 8, T + 60_004]);
  expect(actual).toEqual(expected);
  return actual;
}

async function copyHistoricalReply(win: Page, mode: 'standard' | 'zen') {
  await expect.poll(() => win.locator('html').getAttribute('data-ui')).toBe(mode);
  const copy = win.locator('[data-item-id="f1"]').getByRole('button', { name: 'Copy response', exact: true });
  await copy.scrollIntoViewIfNeeded({ timeout: 10_000 });
  expect(await win.getByRole('button', { name: 'Copy response', exact: true }).count()).toBe(5);

  // Visibility alone would accept an opacity: 0 hover-only button. Check it before pointing at it.
  await win.mouse.move(1, 1);
  expect(await copy.evaluate((el) => ({
    rowHovered: el.closest('.msg-assistant')?.matches(':hover'),
    opacity: getComputedStyle(el).opacity,
    label: el.textContent?.trim(),
    width: el.getBoundingClientRect().width
  }))).toEqual({ rowHovered: false, opacity: '1', label: '', width: 20 });
  await win.screenshot({ path: path.join(shots, `transcript-copy-response-${mode}.png`) });

  // Intercept only the write boundary; never alter the real system clipboard.
  const writes = await win.evaluateHandle(() => {
    const copied: string[] = [];
    navigator.clipboard.writeText = async (text) => { copied.push(text); };
    return copied;
  });
  try {
    await copy.click();
    await expect.poll(() => writes.evaluate((copied) => copied), { timeout: 10_000 }).toEqual([FINAL_MARKDOWN]);
    await win.getByRole('status').getByText('Response copied', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  } finally {
    await writes.dispose();
  }
}

/** An RGB picture the size of a screenshot: one colour, or noise that PNG cannot compress. */
function testPng(width: number, height: number, rgb: [number, number, number] | 'noise'): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = () => Buffer.concat([Buffer.from([0]), rgb === 'noise' ? randomFillSync(Buffer.alloc(width * 3)) : Buffer.concat(Array.from({ length: width }, () => Buffer.from(rgb)))]);
  const flat = rgb === 'noise' ? null : row();
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => flat ?? row())))), chunk('IEND', Buffer.alloc(0))]);
}

describe.runIf(enabled)('electron e2e: transcript collapse layers', () => {
  it('shows each saved Codex Exec answer after its own question when the SDK reused item_0', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-exec-order-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const dir = path.join(userData, 'sessions', SID);
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    const session: SessionMeta = {
      id: SID, title: 'Exec order', createdAt: T, updatedAt: T + 6,
      config: { harness: 'codex-exec', projectRoot: project, permissionMode: 'auto' },
      cwd: project, status: 'idle', harnessRef: {},
      usage: { inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 2 }
    };
    const rows: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T, text: 'First question' },
      { id: 'item_0', kind: 'assistant', ts: T + 1, text: 'First answer' },
      { id: 'turn1', kind: 'turn', ts: T + 2, status: 'completed', durationMs: 2 },
      { id: 'u2', kind: 'user', ts: T + 3, text: 'Second question' },
      { id: 'item_0', kind: 'assistant', ts: T + 1, text: 'Second answer' },
      { id: 'turn2', kind: 'turn', ts: T + 6, status: 'completed', durationMs: 3 }
    ];
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.writeFile(path.join(dir, 'transcript.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const packaged = process.env.HARNESS_E2E_EXE;
    try {
      app = await electron.launch({
        executablePath: packaged || (require('electron') as string),
        args: [...(packaged ? [] : [path.join(root, 'out', 'main', 'index.js')]), `--user-data-dir=${userData}`],
        env: isolatedEnv(userData), timeout: 60_000
      });
      const win = await app.firstWindow();
      await win.getByText('Second answer', { exact: true }).waitFor({ timeout: 30_000 });
      expect(await win.getByText(/^(First|Second) (question|answer)$/).allTextContents())
        .toEqual(['First question', 'First answer', 'Second question', 'Second answer']);
    } finally {
      await app?.close();
      app = null;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('keeps every message visible, expands work and commands, and preserves completion times after restart', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-transcript-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'standard' }));

    const session: SessionMeta = {
      id: SID,
      title: 'Transcript collapse',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 4200, outputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.04, turns: 2 }
    };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', SID), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', SID, 'transcript.jsonl'), transcript().map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    const launchOptions = {
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    };
    app = await electron.launch(launchOptions);
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);
    await fs.mkdir(shots, { recursive: true });

    // Collapsed: every message and the worked headers are on screen, the steps themselves are not.
    const work = win.locator('.work-head');
    await work.first().waitFor({ timeout: 30_000 });
    const messages = win.locator('.msg-assistant');
    const replies = await messages.locator('.md').allInnerTexts();
    expect(replies).toEqual([
      expect.stringContaining('find the exact processes first'),
      expect.stringContaining('A blanket kill would be unsafe'),
      expect.stringContaining('Done'),
      expect.stringContaining('Retry npm run update'),
      expect.stringContaining('The background review also confirmed')
    ]);
    // One header per stretch of steps. A turn that worked in two stretches leaves its duration on
    // the turn row; a turn with one stretch shows it on that header.
    expect(await work.count()).toBe(3);
    // What each header says, apart from the time it started (every header carries one).
    const says = (i: number) => work.nth(i).locator('.work-label, .work-stat').allInnerTexts();
    expect(await says(0)).toEqual(['Worked', '1 step']);
    expect(await says(1)).toEqual(['Worked', '3 steps']);
    expect(await work.locator('.work-time').count()).toBe(3);
    expect(await work.nth(2).innerText()).toContain('Worked for 42.0s');
    expect(await win.locator('.turn-footer').first().innerText()).toContain('3m 17s');
    const originalTimes = await completionTimes(win);
    expect(await win.locator('.tool-card').count()).toBe(0);
    // The first message's thinking is one closed toggle on the message, not text on screen.
    expect(await win.locator('.thinking-toggle').count()).toBe(1);
    expect(await win.locator('.thinking-body').count()).toBe(0);
    await win.screenshot({ path: path.join(shots, 'transcript-01-collapsed.png') });

    const [replyBottom, summary, followUpTop] = await Promise.all([
      messages.filter({ hasText: 'Retry npm run update' }).evaluate((el) => el.getBoundingClientRect().bottom),
      work.nth(2).evaluate((el) => {
        const { top, bottom } = el.getBoundingClientRect();
        return { top, bottom };
      }),
      messages.filter({ hasText: 'The background review also confirmed' }).evaluate((el) => el.getBoundingClientRect().top)
    ]);
    for (const gap of [summary.top - replyBottom, followUpTop - summary.bottom]) {
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(12);
    }

    await copyHistoricalReply(win, 'standard');

    // Expanded by the user: each stretch shows its own command rows, and nothing else moves.
    await work.nth(0).click();
    expect(await win.locator('.tool-card').count()).toBe(1);
    await expect(win.locator('.tool-card .tool-name').first().innerText()).resolves.toBe('Ran');
    await work.nth(1).click();
    expect(await win.locator('.tool-card').count()).toBe(2);
    expect(await win.locator('.tool-group-head').innerText()).toContain('Ran 2 commands');
    expect(await win.locator('.msg-assistant').filter({ hasText: 'blanket kill' }).evaluate((element) => !!element.closest('.work-group'))).toBe(false);
    expect(await win.locator('.thinking-body').count()).toBe(0);
    await win.screenshot({ path: path.join(shots, 'transcript-02-expanded.png') });

    // The command run opens into its two rows, and one row opens into the shell panel.
    await win.locator('.tool-group-head').click();
    expect(await win.locator('.tool-card').count()).toBe(4);
    expect(await win.locator('.msg-user .msg-bubble').filter({ hasText: 'Resolve the npm run update EBUSY failure.' }).isVisible()).toBe(true);
    const historicalTool = win.locator('.tool-card').filter({ hasText: 'Historical tool result' });
    expect(await historicalTool.count()).toBe(1);
    await historicalTool.locator('.tool-head').click();
    expect(await historicalTool.locator('.tool-output').innerText()).toContain('Previously saved status');
    await win.locator('.tool-card').filter({ hasText: 'Get-Process electron,node' }).locator('.tool-head').click();
    const shell = win.locator('.shell-card');
    await shell.waitFor({ timeout: 10_000 });
    expect(await shell.locator('.shell-bar').innerText()).toBe('Shell');
    expect(await shell.locator('.shell-cmd').innerText()).toContain('$ Get-Process electron,node');
    expect(await shell.locator('.tool-output').innerText()).toContain('94884 node');
    expect(await shell.locator('.shell-foot').innerText()).toContain('done');
    await win.screenshot({ path: path.join(shots, 'transcript-03-shell.png') });

    // Thinking opens on its own click, not with the work around it.
    await win.locator('.thinking-toggle').click();
    expect(await win.locator('.thinking-body').innerText()).toContain('Enumerate electron processes');

    // Historical shell rows and the newer titled call still count as one tool.
    await win.locator('.panel-tab:has-text("Usage")').click();
    const usage = win.getByTestId('usage-panel');
    await usage.locator('.usage-switch').getByText('Tools', { exact: true }).click();
    expect(await usage.locator('.usage-detail').innerText()).toContain('3 distinct tools');
    expect(await usage.locator('.usage-detail').innerText()).toContain('Run command');

    // Quit the Electron process completely, then reopen the same on-disk session without reseeding.
    await app.close();
    app = null;
    app = await electron.launch(launchOptions);
    const reopened: Page = await app.firstWindow();
    await reopened.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);
    expect(await completionTimes(reopened)).toEqual(originalTimes);
    expect(await reopened.getByText('Retry npm run update.', { exact: false }).isVisible()).toBe(true);
    expect(await reopened.getByText('A blanket kill would be unsafe', { exact: false }).isVisible()).toBe(true);
    expect(await reopened.locator('.work-head').count()).toBe(3);
    expect(await reopened.locator('.work-body').count()).toBe(0);

    await reopened.keyboard.press('Control+k');
    await reopened.locator('.palette input').fill('Zen interface');
    await reopened.locator('.palette-item', { hasText: 'Switch to the Zen interface' }).click();
    await copyHistoricalReply(reopened, 'zen');
  }, 180_000);

  it('shows question details, keeps context separate from the answer, and renders saved decisions', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-question-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    const sid = 's_question_e2e';
    const session: SessionMeta = {
      id: sid,
      title: 'Pending question',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 1 }
    };
    const questionRequest: ApprovalRequest = {
      id: 'ap1', sessionId: sid, harness: 'claude', kind: 'question', title: 'Claude has a question', toolName: 'AskUserQuestion',
      options: [{ id: 'allow', label: 'Answer', kind: 'allow' }, { id: 'deny', label: 'Skip', kind: 'deny' }],
      questions: [{
        id: '0', question: 'Which environment?', allowOther: true,
        options: [
          { label: 'staging', description: 'Test safely before shipping to customers.' },
          { label: 'production', description: 'Ship directly to all customers.' }
        ]
      }],
      createdAt: T + 1
    };
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T, text: 'Deploy it.' },
      { id: 'ap1', kind: 'approval', ts: T + 1, request: questionRequest },
      {
        id: 'ap2', kind: 'approval', ts: T + 2,
        request: { ...questionRequest, id: 'ap2', title: 'Previous deployment' },
        decision: { optionId: 'allow', answers: { '0': 'production' }, note: 'Only after the review is complete.' }
      }
    ];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', sid), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', sid, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    // This disk seed has no live pending approval in the host. Exercise UI state only;
    // actual submission delivery belongs to the live question suite, not a click on Answer here.
    const card = win.locator('.approval.pending');
    const staging = card.getByRole('button', { name: 'staging', exact: true });
    const production = card.getByRole('button', { name: 'production', exact: true });
    await staging.waitFor({ timeout: 30_000 });
    expect(await staging.locator('.approval-choice-desc').isVisible()).toBe(true);
    expect(await production.locator('.approval-choice-desc').isVisible()).toBe(true);
    await expect(staging.getAttribute('aria-describedby')).resolves.toBe(await staging.locator('.approval-choice-desc').getAttribute('id'));
    const active = card.locator('.approval-choice[aria-pressed="true"]');
    expect(await active.count()).toBe(0);

    // Native buttons remain keyboard reachable and retain toggle/deselect behavior.
    await staging.focus();
    await staging.press('Space');
    await expect(active.getAttribute('aria-label')).resolves.toBe('staging');
    await production.click();
    await expect(active.getAttribute('aria-label')).resolves.toBe('production');
    await production.click();
    expect(await active.count()).toBe(0);
    await expect(production.getAttribute('aria-pressed')).resolves.toBe('false');

    const context = card.getByRole('textbox', { name: 'Additional context (optional)' });
    await context.fill('Use the release branch.');
    const alternative = card.getByRole('textbox', { name: 'Type an answer' });
    await alternative.fill('preview');
    expect(await active.count()).toBe(0);
    await staging.click();
    await expect(alternative.inputValue()).resolves.toBe('');
    await expect(context.inputValue()).resolves.toBe('Use the release branch.');
    expect(await context.evaluate((el) => !!(el.compareDocumentPosition(el.closest('.approval')!.querySelector('.approval-actions')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);

    const saved = win.locator('.approval.decided');
    expect(await saved.getByText('production', { exact: true }).isVisible()).toBe(true);
    expect(await saved.getByText('Ship directly to all customers.', { exact: true }).isVisible()).toBe(true);
    expect(await saved.getByText('Only after the review is complete.', { exact: true }).isVisible()).toBe(true);
    expect(await saved.getByText('staging', { exact: true }).count()).toBe(0);
    expect(await saved.getByRole('textbox').count()).toBe(0);
    expect(await saved.getByRole('button').count()).toBe(0);
    await fs.mkdir(shots, { recursive: true });
    await win.screenshot({ path: path.join(shots, 'transcript-04-question-context.png') });

    // A split transcript can leave the card very little width. Descriptions and context must
    // remain readable without horizontal scrolling, in both system color schemes.
    await card.evaluate((element) => { element.style.maxWidth = '360px'; });
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    for (const option of [staging, production]) expect(await option.locator('.approval-choice-desc').isVisible()).toBe(true);
    await card.screenshot({ path: path.join(shots, 'question-card-light-narrow.png') });
    await win.emulateMedia({ colorScheme: 'dark' });
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await card.screenshot({ path: path.join(shots, 'question-card-dark-narrow.png') });
  }, 120_000);

  it('pins your message for the stretch being read and jumps back to it on click', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pinned-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'zen', theme: 'dark', windowBounds: { width: 1280, height: 860 } }));

    const sid = 's_pinned_e2e';
    const session: SessionMeta = {
      id: sid,
      title: 'Pinned prompt',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 3 }
    };
    // Every answer is taller than the window, so each prompt scrolls out of view while it is read.
    const answer = (n: number) => Array.from({ length: 40 }, (_, i) => `Answer ${n}, paragraph ${i + 1}: the reply goes on long enough that its own question has long since scrolled away.`).join('\n\n');
    const prompts = ['First prompt: find the flaky test.', 'Second prompt: now fix the flake.', 'Third prompt: ship it.'];
    const items: TranscriptItem[] = prompts.flatMap((text, i) => [
      { id: `u${i + 1}`, kind: 'user', ts: T + i * 10, text },
      { id: `a${i + 1}`, kind: 'assistant', ts: T + i * 10 + 1, text: answer(i + 1) },
      { id: `t${i + 1}`, kind: 'turn', ts: T + i * 10 + 2, status: 'completed', durationMs: 4000 }
    ] satisfies TranscriptItem[]);
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', sid), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', sid, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);
    await win.locator('.msg-user').first().waitFor({ timeout: 30_000 });
    await fs.mkdir(shots, { recursive: true });

    const pinned = win.locator('.pinned-prompt');
    const pinnedText = () => pinned.count().then((n) => (n ? pinned.innerText() : ''));
    /** Scroll so this answer's top sits `into` pixels above the transcript's top edge. */
    const readInto = (index: number, into: number) =>
      win.locator('.msg-assistant').nth(index).evaluate((el, by) => {
        const t = el.closest('.transcript')!;
        t.scrollTop += el.getBoundingClientRect().top - t.getBoundingClientRect().top + by;
      }, into);
    /** Where a prompt's bubble sits relative to the transcript's top edge. */
    const promptOffset = (text: string) =>
      win.locator('.msg-user .msg-bubble', { hasText: text }).evaluate((el) => el.getBoundingClientRect().top - el.closest('.transcript')!.getBoundingClientRect().top);

    // Your messages stand out from the answers: a tinted band, not bare text.
    const band = await win.locator('.msg-user .msg-bubble').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(band).not.toBe('rgba(0, 0, 0, 0)');

    // Opened at the bottom: the latest prompt has scrolled away, so it floats at the top.
    await expect.poll(pinnedText, { timeout: 10_000 }).toContain('Third prompt');
    // The bar fades in; capture it settled, and opaque over the text scrolling beneath it. Polled:
    // a fixed wait sometimes caught the last frame of the fade (0.9976).
    await expect.poll(() => pinned.evaluate((el) => getComputedStyle(el).opacity), { timeout: 5_000 }).toBe('1');
    await win.screenshot({ path: path.join(shots, 'transcript-05-pinned-latest.png') });

    // Reading the middle of the second answer pins the second prompt instead.
    await readInto(1, 600);
    await expect.poll(pinnedText, { timeout: 10_000 }).toContain('Second prompt');

    // A click goes back to that message: it lands just under the top edge and the bar gives way.
    await pinned.click();
    await expect.poll(() => pinned.count(), { timeout: 10_000 }).toBe(0);
    const landed = await promptOffset('Second prompt');
    expect(landed).toBeGreaterThanOrEqual(0);
    expect(landed).toBeLessThanOrEqual(60);
    await win.screenshot({ path: path.join(shots, 'transcript-06-pinned-jumped.png') });

    // At the very top the first prompt is on screen itself: nothing to pin.
    await win.locator('.transcript').evaluate((el) => { el.scrollTop = 0; });
    await expect.poll(() => pinned.count(), { timeout: 10_000 }).toBe(0);

    // The Standard interface pins the same way.
    await win.evaluate(() => document.documentElement.setAttribute('data-ui', 'standard'));
    await readInto(0, 600);
    await expect.poll(pinnedText, { timeout: 10_000 }).toContain('First prompt');
    await win.waitForTimeout(300);
    await win.screenshot({ path: path.join(shots, 'transcript-07-pinned-standard.png') });
    await pinned.click();
    await expect.poll(() => pinned.count(), { timeout: 10_000 }).toBe(0);
    const landedStandard = await promptOffset('First prompt');
    expect(landedStandard).toBeGreaterThanOrEqual(0);
    expect(landedStandard).toBeLessThanOrEqual(60);
    await win.screenshot({ path: path.join(shots, 'transcript-08-pinned-standard-jumped.png') });
  }, 120_000);

  it('labels a saved Routine fire and keeps the Routines tab and sidebar clock in sync', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-routines-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const sid = 's_routines_e2e';
    const dir = path.join(userData, 'sessions', sid);
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(project);
    const session: SessionMeta = {
      id: sid, title: 'Routine notes', createdAt: T, updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project, status: 'idle', harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 2 }
    };
    const recurring: Routine = {
      id: 'r_0000000000000001', sessionId: sid, name: 'Review notes', prompt: 'Summarize the latest notes.',
      kind: 'every', spec: '15m', createdAt: T - 900_000, nextRunAt: Date.now() + 900_000,
      runs: 1, lastRunAt: T, lastOutcome: { at: T, result: 'sent' }, paused: false, pending: false
    };
    const once: Routine = {
      ...recurring, id: 'r_0000000000000002', name: 'Check reminders', kind: 'in', spec: '45m',
      nextRunAt: Date.now() + 2_700_000, runs: 0, lastRunAt: undefined, lastOutcome: undefined
    };
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T - 100, text: 'Find my notes.' },
      { id: 'a1', kind: 'assistant', ts: T - 99, text: 'I found the notes.' },
      { id: 't1', kind: 'turn', ts: T - 98, status: 'completed' },
      { id: 'u2', kind: 'user', ts: T, text: recurring.prompt, routine: { id: recurring.id, name: recurring.name } },
      { id: 'a2', kind: 'assistant', ts: T + 1, text: Array.from({ length: 30 }, (_, i) => `Note ${i + 1}: a point from the review.`).join('\n\n') },
      { id: 't2', kind: 'turn', ts: T + 2, status: 'completed' }
    ];
    let routineApp: ElectronApplication | undefined;
    try {
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'standard', windowBounds: RUNNER_WINDOW }));
      await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
      await fs.writeFile(path.join(userData, 'routines.json'), JSON.stringify({ version: 1, routines: [recurring, once] }));
      await fs.writeFile(path.join(dir, 'transcript.jsonl'), items.map((item) => JSON.stringify(item)).join('\n') + '\n');
      const packaged = process.env.HARNESS_E2E_EXE;
      routineApp = await electron.launch({
        executablePath: packaged || (require('electron') as string),
        args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
        env: isolatedEnv(userData), timeout: 60_000
      });
      const win = await routineApp.firstWindow();
      await win.waitForSelector('.brand', { timeout: 60_000 });
      await expectQuietWindow(routineApp);
      await win.setViewportSize({ width: 1280, height: 860 });
      const clock = win.getByTestId('session-row').getByRole('button', { name: 'Open routines' });
      await clock.waitFor({ state: 'visible' });
      const topTabs = win.locator('.panel-top > .panel-tabs');
      const titleMenu = win.locator('.menubar');
      const viewMenu = titleMenu.getByRole('button', { name: 'View', exact: true });
      const menuRoutines = titleMenu.getByRole('button', { name: 'Routines', exact: true });
      await viewMenu.click();
      await menuRoutines.click();
      const routinesTab = topTabs.getByRole('button', { name: 'Routines', exact: true });
      await expect.poll(() => routinesTab.getAttribute('class')).toContain('active');
      await topTabs.getByRole('button', { name: 'Goal', exact: true }).click();
      await topTabs.getByRole('button', { name: 'Close panel' }).click();
      await topTabs.waitFor({ state: 'detached' });
      await clock.click({ button: 'right' });
      await win.getByTestId('context-menu').getByRole('menuitem', { name: 'Rename' }).waitFor();
      await win.keyboard.press('Escape');
      await clock.click();
      const list = win.getByRole('list', { name: 'Session Routines' });
      const review = list.getByRole('listitem').filter({ hasText: 'Review notes' });
      const reminders = list.getByRole('listitem').filter({ hasText: 'Check reminders' });
      await review.getByText('every 15m · Runs: 1').waitFor();
      await reminders.getByText('Once · Runs: 0').waitFor();
      await expect.poll(() => list.getByRole('listitem').count()).toBe(2);
      await fs.mkdir(shots, { recursive: true });
      await win.evaluate(() => document.fonts.ready.then(() => undefined));
      expect((await win.locator('aside.panel').boundingBox())?.width).toBe(420);
      await topTabs.screenshot({ path: path.join(shots, 'routines-tabstrip-with-routines.png') });
      await win.locator('aside.panel').screenshot({ path: path.join(shots, 'routines-tab.png') });

      // At the bottom of the long Routine answer, only the actual user's message is pinnable.
      await expect.poll(() => win.locator('.pinned-prompt').allTextContents(), { timeout: 10_000 }).toEqual([expect.stringContaining('Find my notes.')]);
      const fire = win.locator('.msg-user').filter({ hasText: recurring.prompt });
      await fire.getByText('Routine · Review notes', { exact: true }).waitFor({ state: 'visible' });
      expect(await fire.getByRole('button', { name: 'Edit and rerun message' }).count()).toBe(0);
      await fire.screenshot({ path: path.join(shots, 'routines-transcript-label.png') });

      await review.getByRole('button', { name: 'Pause' }).click();
      await review.getByRole('button', { name: 'Resume' }).waitFor();
      expect(await clock.isVisible()).toBe(true);
      await reminders.getByRole('button', { name: 'Pause' }).click();
      await clock.waitFor({ state: 'detached' });
      await reminders.getByRole('button', { name: 'Resume' }).click();
      await clock.waitFor({ state: 'visible' });
      await reminders.getByRole('button', { name: 'Remove' }).click();
      await win.getByRole('dialog', { name: 'Remove Routine?' }).getByRole('button', { name: 'Remove Routine' }).click();
      await reminders.waitFor({ state: 'detached' });
      await clock.waitFor({ state: 'detached' });
      expect(await list.getByRole('listitem').count()).toBe(1);
      expect(await review.getByRole('button', { name: 'Resume' }).isVisible()).toBe(true);
      await review.getByRole('button', { name: 'Remove' }).click();
      await win.getByRole('dialog', { name: 'Remove Routine?' }).getByRole('button', { name: 'Remove Routine' }).click();
      await routinesTab.waitFor({ state: 'detached' });
      await list.waitFor({ state: 'detached' });
      await expect.poll(() => topTabs.getByRole('button', { name: 'Changes', exact: true }).getAttribute('class')).toContain('active');
      await viewMenu.click();
      await titleMenu.getByRole('button', { name: 'Changes', exact: true }).waitFor();
      expect(await menuRoutines.count()).toBe(0);
      await win.keyboard.press('Escape');
      const tabTops = await topTabs.locator('.panel-tab').evaluateAll((tabs) => tabs.map((tab) => tab.getBoundingClientRect().top));
      expect(tabTops).toHaveLength(6);
      expect(new Set(tabTops).size).toBe(1);
      expect((await topTabs.boundingBox())?.height, 'tabs and close button fit on one row at 420px without Routines').toBe(40);
      await topTabs.screenshot({ path: path.join(shots, 'routines-tabstrip-after.png') });
    } finally {
      await routineApp?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 120_000);

  it('draws a mermaid block as a diagram, keeps its source a click away, and leaves a broken one as code', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mermaid-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    // The runner's window, beside the open side panel: the message column is narrower than the
    // diagram, which is the case the fitting below has to handle.
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { theme: 'light', windowBounds: RUNNER_WINDOW }));

    const sid = 's_mermaid_e2e';
    const session: SessionMeta = {
      id: sid,
      title: 'Mermaid diagram',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 1 }
    };
    const flow = [
      'flowchart TD',
      '    Admin["Admin / Superadmin<br/>(Complete / Emergency / Nightly Retirement)"] --> Mongo["MongoDB `models`<br/>lifecycleStatus = RETIRED"]',
      '    Mongo --> NewKeys["New Keys & /api/models<br/>(immediately excluded)"]',
      '',
      '    subgraph L1["Layer 1: Immediate Enforcement (Portal Writes Virtual Keys)"]',
      '        Runner["executeLifecycleRun()"]',
      '        Runner --> ProdVK["Prod Bifrost<br/>PUT /api/governance/virtual-keys/{id}"]',
      '        ProdVK --> EnfState["lifecycle.enforcement<br/>(COMPLETE / INCOMPLETE)"]',
      '    end',
      '',
      '    Mongo --> Runner'
    ].join('\n');
    const text = [
      'Retirement runs in two layers:',
      '```mermaid',
      flow,
      '```',
      'A diagram that does not parse stays readable:',
      '```mermaid',
      'flowchart TD',
      '    Broken -->',
      '```',
      '',
      '> [!WARNING] Layer 1 writes directly to Prod Bifrost.',
      '',
      '> [!NOTE]',
      '> Audit logs stay in Mongo.'
    ].join('\n');
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T, text: 'Draw the retirement flow.' },
      { id: 'a1', kind: 'assistant', ts: T + 1, text },
      { id: 't1', kind: 'turn', ts: T + 2, status: 'completed', durationMs: 4000 }
    ];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', sid), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', sid, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    // Mermaid styles its SVG inline and loads as a separate chunk: neither may trip the page's CSP.
    const blocked: string[] = [];
    win.on('console', (message) => {
      if (/Content Security Policy/i.test(message.text())) blocked.push(message.text());
    });
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);
    await fs.mkdir(shots, { recursive: true });

    const blocks = win.locator('.msg-assistant .codeblock');
    const drawn = blocks.nth(0);
    await win.locator('.msg-assistant .codeblock[data-diagram="rendered"]').waitFor({ timeout: 30_000 });
    expect(await blocks.count()).toBe(2);
    expect(await drawn.getAttribute('data-diagram')).toBe('rendered');

    // A real drawing: every node and the subgraph title are laid out, and the source is hidden.
    const svg = drawn.locator('.codeblock-diagram svg');
    for (const label of ['executeLifecycleRun()', 'lifecycleStatus = RETIRED', 'Layer 1: Immediate Enforcement (Portal Writes Virtual Keys)']) {
      await svg.getByText(label).first().waitFor({ state: 'visible', timeout: 10_000 });
    }
    expect(await svg.locator('g.node').count()).toBe(6);
    // A diagram wider than the column shrinks to fit it (no zoom yet): exactly as wide as the room
    // inside the block, in Mermaid's own proportions. The room is measured, not assumed, so a
    // different window or panel width cannot turn a correct fit into a failure.
    const fit = await svg.evaluate((el) => {
      const drawing = el as SVGSVGElement;
      const view = el.parentElement!;
      const style = getComputedStyle(view);
      const box = drawing.getBoundingClientRect();
      return {
        width: box.width,
        height: box.height,
        natural: drawing.viewBox.baseVal.width,
        ratio: drawing.viewBox.baseVal.height / drawing.viewBox.baseVal.width,
        room: view.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      };
    });
    // The runner's window leaves 260px; a column squeezed far below that is a layout bug of its own.
    expect(fit.room).toBeGreaterThan(200);
    expect(fit.natural).toBeGreaterThan(fit.room);
    expect(Math.abs(fit.width - fit.room)).toBeLessThanOrEqual(1);
    expect(fit.height / fit.width).toBeCloseTo(fit.ratio, 2);
    // It fits the message column instead of spilling out of it.
    const size = await svg.boundingBox();
    const column = await drawn.boundingBox();
    expect(size!.x).toBeGreaterThanOrEqual(column!.x);
    expect(size!.x + size!.width).toBeLessThanOrEqual(column!.x + column!.width);
    expect(await drawn.locator('pre').isVisible()).toBe(false);
    // Mermaid sized every label box from its own measurement; the transcript's text rules must not
    // re-wrap a label inside it, or the box clips the text.
    const clipped = await svg.locator('foreignObject').evaluateAll((boxes) => boxes.flatMap((box) => {
      const outer = box.getBoundingClientRect();
      const inner = box.firstElementChild?.getBoundingClientRect();
      return inner && (inner.width > outer.width + 1 || inner.height > outer.height + 1) ? [box.textContent] : [];
    }));
    expect(clipped).toEqual([]);
    // Painted from the app's palette, not Mermaid's stock colors.
    const nodeFill = () => svg.locator('g.node rect, g.node path').first().evaluate((el) => getComputedStyle(el).fill);
    const lightFill = await nodeFill();
    expect(lightFill).toBe('rgb(255, 255, 255)');
    await win.screenshot({ path: path.join(shots, 'transcript-09-mermaid-diagram.png') });

    // The source is one click away, and back.
    const toggle = drawn.getByRole('button', { name: 'Code', exact: true });
    await toggle.click();
    await drawn.locator('pre').waitFor({ state: 'visible' });
    expect(await drawn.locator('pre').innerText()).toContain('Mongo --> Runner');
    expect(await svg.isVisible()).toBe(false);
    await drawn.getByRole('button', { name: 'Diagram', exact: true }).click();
    await svg.waitFor({ state: 'visible' });

    // A diagram that does not parse stays a code block with a note; nothing is left on the page.
    const broken = blocks.nth(1);
    await expect.poll(() => broken.getAttribute('data-diagram'), { timeout: 10_000 }).toBe('error');
    expect(await broken.locator('.codeblock-note').innerText()).toBe('Diagram could not be drawn');
    expect(await broken.locator('pre').innerText()).toContain('Broken -->');
    expect(await broken.locator('.codeblock-diagram').count()).toBe(0);
    expect(await win.locator('body > [id^="dvocs-mermaid"], body > [id^="vocs-mermaid"]').count()).toBe(0);

    // GitHub alert callouts render with typed labels and distinct accent border colors.
    const warningAlert = win.locator('.msg-assistant .md-alert-warning');
    const noteAlert = win.locator('.msg-assistant .md-alert-note');
    expect(await warningAlert.locator('.md-alert-title').innerText()).toMatch(/^warning$/i);
    expect(await warningAlert.innerText()).toContain('Layer 1 writes directly to Prod Bifrost.');
    expect(await warningAlert.innerText()).not.toContain('[!WARNING]');
    expect(await noteAlert.locator('.md-alert-title').innerText()).toMatch(/^note$/i);
    expect(await noteAlert.innerText()).toContain('Audit logs stay in Mongo.');
    expect(await noteAlert.innerText()).not.toContain('[!NOTE]');
    const [warnBorder, noteBorder] = await Promise.all([
      warningAlert.evaluate((el) => getComputedStyle(el).borderLeftColor),
      noteAlert.evaluate((el) => getComputedStyle(el).borderLeftColor)
    ]);
    expect(warnBorder).not.toBe(noteBorder);

    // Switching to dark redraws the diagram in the dark palette.
    await win.evaluate(() => document.documentElement.setAttribute('data-scheme', 'dark'));
    await expect.poll(nodeFill, { timeout: 10_000 }).not.toBe(lightFill);
    await svg.getByText('executeLifecycleRun()').first().waitFor({ state: 'visible', timeout: 10_000 });
    await win.screenshot({ path: path.join(shots, 'transcript-10-mermaid-dark.png') });

    expect(blocked).toEqual([]);
  }, 120_000);

  it('draws chart and html-preview blocks as visual cards, sandboxes the preview, and expands a card', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-visuals-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { theme: 'light', windowBounds: RUNNER_WINDOW }));

    const sid = 's_visuals_e2e';
    const session: SessionMeta = {
      id: sid,
      title: 'Visual blocks',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 1 }
    };
    const chart = JSON.stringify({ type: 'bar', title: 'Cold start', x: ['before', 'after'], unit: 'ms', series: [{ name: 'p50', data: [840, 310] }, { name: 'p95', data: [1400, 520] }] });
    // No blank lines: one would end a raw HTML block in Markdown.
    const drawing = [
      '<div class="inline-drawing">',
      '<svg viewBox="0 0 320 120" width="960" height="360">',
      '<defs><linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1baf7a"/><stop offset="1" stop-color="#1baf7a" stop-opacity="0.2"/></linearGradient></defs>',
      '<rect x="20" y="40" width="50" height="60" rx="4" fill="#2a78d6"/><rect x="90" y="20" width="50" height="80" rx="4" fill="url(#fade)"/>',
      '<polyline points="160,90 200,50 240,65 290,20" fill="none" stroke="#e5484d" stroke-width="3" stroke-dasharray="6 4"/>',
      '<circle cx="290" cy="20" r="6" fill="#e5484d"/><text x="45" y="116" text-anchor="middle" font-size="12" fill="#888888">Mon</text>',
      '</svg>',
      '</div>'
    ].join('\n');
    const preview = [
      drawing.replace('width="960" height="360"', 'width="240" height="90"'),
      '<style>.tile{padding:16px;border:1px solid var(--border);border-radius:8px;color:var(--fg)} .tile b{color:var(--accent)}</style>',
      '<div class="tile"><b>Mockup</b> card<p style="height:180px">Tall enough to need a fitted frame.</p><a href="https://example.com/docs">Docs</a></div>',
      '<div style="min-height:100vh">Fills the viewport, which must not grow an expanded frame.</div>',
      '<img alt="beacon" src="https://beacon.invalid/pixel.png">',
      '<script>document.body.dataset.ran = "yes"</script>'
    ].join('\n');
    // A 1200px picture and, in a second reply, the same drawing with its own colors under the same ids.
    const wide = `<img class="wide-picture" alt="wide" width="1200" height="600" src="data:image/png;base64,${testPng(240, 120, [214, 126, 66]).toString('base64')}">`;
    const text = ['Startup got faster:', '```chart', chart, '```', 'Drawn in the reply:', '', drawing, '', wide, '', 'And the new tile:', '```html-preview', preview, '```'].join('\n');
    // Two drawings that both call their gradient `g`, and raw sizes that differ from the 2:1 picture's
    // and drawing's own shape. Sent twice, word for word, so only the message id tells the replies apart.
    const swatch = (color: string) => `<svg class="gradient-pair" viewBox="0 0 120 60" width="120" height="60"><defs><linearGradient id="g"><stop stop-color="${color}"/></linearGradient></defs><rect width="120" height="60" fill="url(#g)"/></svg>`;
    const pixels = `src="data:image/png;base64,${testPng(240, 120, [214, 126, 66]).toString('base64')}"`;
    const twin = [
      `<div class="gradient-pairs">${swatch('#e5484d')} ${swatch('#2a78d6')}</div>`,
      `<div><img class="forced" alt="forced" width="100" height="100" ${pixels}> <svg class="forced" viewBox="0 0 20 10" width="100" height="100"><rect width="20" height="10" fill="#1baf7a"/></svg> <img class="natural" alt="natural" width="100" height="100" style="height:auto" ${pixels}></div>`,
      `<div><img class="forced-wide" alt="forced wide" width="1200" height="1200" ${pixels}></div>`
    ].join('\n\n');
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T, text: 'Show the results.' },
      { id: 'a1', kind: 'assistant', ts: T + 1, text },
      { id: 'a2', kind: 'assistant', ts: T + 1, text: drawing.replaceAll('#1baf7a', '#8e4ec6') },
      { id: 'a3', kind: 'assistant', ts: T + 1, text: twin },
      { id: 'a4', kind: 'assistant', ts: T + 1, text: twin },
      { id: 't1', kind: 'turn', ts: T + 2, status: 'completed', durationMs: 2000 }
    ];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', sid), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', sid, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    const blocked: string[] = [];
    win.on('console', (message) => {
      if (/Content Security Policy/i.test(message.text())) blocked.push(message.text());
    });
    // Nothing in a preview may reach the network: any request to the beacon host is a leak.
    const leaked: string[] = [];
    win.on('request', (request) => {
      if (request.url().includes('beacon.invalid')) leaked.push(request.url());
    });
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);
    // A preview link opens through the system browser, stubbed here to record the URL.
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as unknown as { __openedPreviewLinks: string[] }).__openedPreviewLinks = opened;
      shell.openExternal = async (url: string) => void opened.push(url);
    });
    const opened = () => app!.evaluate(() => (globalThis as unknown as { __openedPreviewLinks: string[] }).__openedPreviewLinks);
    await fs.mkdir(shots, { recursive: true });

    // The chart: a labelled card with one bar per value, painted from the theme's series slots.
    const chartCard = win.locator('.msg-assistant .codeblock[data-visual-kind="chart"]');
    await chartCard.waitFor({ timeout: 30_000 });
    expect(await chartCard.locator('.codeblock-lang').innerText()).toBe('Chart');
    const bars = chartCard.locator('.codeblock-diagram svg rect');
    expect(await bars.count()).toBe(4);
    expect(await bars.first().evaluate((el) => getComputedStyle(el).fill)).toBe('rgb(42, 120, 214)');
    expect(await chartCard.locator('.vchart-legend').innerText()).toContain('p95');
    expect(await chartCard.locator('pre').isVisible()).toBe(false);
    // Drawn at the column's own width, so axis text keeps its size instead of shrinking to fit.
    const scale = await chartCard.locator('.codeblock-diagram svg').evaluate((el) => (el as SVGSVGElement).getBoundingClientRect().width / (el as SVGSVGElement).viewBox.baseVal.width);
    expect(scale).toBeCloseTo(1, 1);

    // The preview: rendered in a frame fitted to its content, styled from the theme, scripts inert.
    const previewCard = win.locator('.msg-assistant .codeblock[data-visual-kind="preview"]');
    await previewCard.waitFor({ timeout: 30_000 });
    expect(await previewCard.locator('.codeblock-lang').innerText()).toBe('Preview');
    const frameEl = previewCard.locator('iframe.visual-preview');
    expect(await frameEl.getAttribute('sandbox')).toBe('allow-same-origin');
    const frame = previewCard.frameLocator('iframe.visual-preview');
    await frame.getByText('Tall enough to need a fitted frame.').waitFor({ state: 'visible', timeout: 10_000 });
    await expect.poll(async () => (await frameEl.boundingBox())?.height ?? 0, { timeout: 10_000 }).toBeGreaterThan(200);
    expect(await frame.locator('body').getAttribute('data-ran')).toBeNull();
    expect(await frame.locator('.tile b').evaluate((el) => getComputedStyle(el).color)).not.toBe('rgb(0, 0, 0)');
    // The inline frame is capped, however tall its content asks to be.
    expect((await frameEl.boundingBox())!.height).toBeLessThanOrEqual(561);
    // The remote image lost its source before framing, and no request left for it.
    expect(await frame.locator('img[alt="beacon"]').getAttribute('src')).toBeNull();
    // Inline SVG is laid out and painted as written, in the reply itself and in the frame.
    const replies = win.locator('.msg-assistant .md .inline-drawing svg');
    expect(await replies.count()).toBe(2);
    const inReply = replies.first();
    for (const svg of [inReply, frame.locator('.inline-drawing svg')]) {
      const drawn = await svg.evaluate((el) => {
        const box = (selector: string) => (el.querySelector(selector) as SVGGraphicsElement).getBBox();
        const bar = box('rect');
        const line = getComputedStyle(el.querySelector('polyline')!);
        return {
          bar: [bar.x, bar.y, bar.width, bar.height], line: box('polyline').width, dot: box('circle').width,
          fills: [...el.querySelectorAll('rect')].map((r) => getComputedStyle(r).fill.replace(/-r[0-9a-f]{8}-\d+/, '')), stroke: line.stroke, dash: line.strokeDasharray,
          anchor: getComputedStyle(el.querySelector('text')!).textAnchor
        };
      });
      expect(drawn).toEqual({
        bar: [20, 40, 50, 60], line: 130, dot: 12,
        fills: ['rgb(42, 120, 214)', 'url("#fade")'], stroke: 'rgb(229, 72, 77)', dash: '6px, 4px', anchor: 'middle'
      });
    }
    // Both replies name their gradient `fade`; each one's bar resolves to its own, not to the first.
    const gradients = await replies.evaluateAll((all) => all.map((el) => {
      const ref = /#([^")]+)/.exec(el.querySelectorAll('rect')[1]!.getAttribute('fill') ?? '')?.[1] ?? '';
      return el.contains(document.getElementById(ref)) && document.getElementById(ref)!.querySelector('stop')!.getAttribute('stop-color');
    }));
    expect(gradients).toEqual(['#1baf7a', '#8e4ec6']);
    // A wide raw <img> is held to the column with its proportions, like a wide drawing.
    const picture = await win.locator('.msg-assistant .md .wide-picture').evaluate((el) => ({ width: el.clientWidth, height: el.clientHeight, column: el.closest('.md')!.clientWidth }));
    expect(picture.width).toBe(picture.column);
    expect(picture.width / picture.height).toBeCloseTo(2, 1);
    // Wider than the column, the reply's drawing shrinks to it and keeps its shape.
    const fitted = await inReply.evaluate((el) => ({ width: el.clientWidth, height: el.clientHeight, column: el.parentElement!.clientWidth }));
    expect(fitted.width).toBe(fitted.column);
    expect(fitted.width / fitted.height).toBeCloseTo(320 / 120, 1);
    // Screenshot first: a failure below should leave a picture of what it saw.
    const swatches = win.locator('.msg-assistant .md .gradient-pairs');
    await swatches.first().scrollIntoViewIfNeeded();
    await swatches.first().screenshot({ path: path.join(shots, 'transcript-11-two-gradients.png') });
    // Same-named gradients in one reply: each swatch is painted by its own, and no id is on the page twice.
    const painted = await win.locator('.msg-assistant .md .gradient-pair').evaluateAll((all) => all.map((el) => {
      const id = /#([^")]+)/.exec(getComputedStyle(el.querySelector('rect')!).fill)?.[1] ?? '';
      const gradient = document.getElementById(id);
      return { id, own: el.contains(gradient), color: gradient?.querySelector('stop')?.getAttribute('stop-color') };
    }));
    expect(painted.map(({ own, color }) => [own, color])).toEqual([[true, '#e5484d'], [true, '#2a78d6'], [true, '#e5484d'], [true, '#2a78d6']]);
    expect(new Set(painted.map(({ id }) => id)).size).toBe(4);
    // A size that fits is used as written, even when it is not the picture's own shape…
    const sizes = (selector: string) => win.locator(`.msg-assistant .md ${selector}`).evaluateAll((all) => all.map((el) => [el.clientWidth, el.clientHeight]));
    expect(await sizes('.forced')).toEqual([[100, 100], [100, 100], [100, 100], [100, 100]]);
    // …unless the picture's style asks for its own shape…
    expect(await sizes('.natural')).toEqual([[100, 50], [100, 50]]);
    // …and one that does not fit shrinks without changing the shape it asked for.
    expect(await sizes('.forced-wide')).toEqual([[picture.column, picture.column], [picture.column, picture.column]]);
    // A link leaves the frame only through the system browser; the frame itself stays put.
    await frame.getByRole('link', { name: 'Docs' }).click();
    await expect.poll(opened, { timeout: 10_000 }).toEqual(['https://example.com/docs']);
    await frame.getByText('Tall enough to need a fitted frame.').waitFor({ state: 'visible' });
    expect(leaked).toEqual([]);
    await win.screenshot({ path: path.join(shots, 'transcript-11-visual-cards.png') });
    await frame.locator('.inline-drawing').evaluate((el) => el.scrollIntoView());
    await inReply.scrollIntoViewIfNeeded();
    await win.screenshot({ path: path.join(shots, 'transcript-11-inline-svg.png') });
    await replies.last().scrollIntoViewIfNeeded();
    await win.screenshot({ path: path.join(shots, 'transcript-11-second-reply.png') });

    // An expanded preview fills the dialog and settles: 100vh content does not grow it.
    await previewCard.getByRole('button', { name: 'Expand', exact: true }).click();
    const previewDialog = win.locator('dialog.visual-dialog');
    await previewDialog.waitFor({ state: 'visible' });
    const bigFrame = previewDialog.locator('iframe.visual-preview');
    await previewDialog.frameLocator('iframe.visual-preview').getByText('Fills the viewport').waitFor({ state: 'visible', timeout: 10_000 });
    const firstHeight = (await bigFrame.boundingBox())!.height;
    await win.waitForTimeout(600);
    expect((await bigFrame.boundingBox())!.height).toBe(firstHeight);
    const dialogBox = (await previewDialog.boundingBox())!;
    expect(firstHeight).toBeLessThanOrEqual(dialogBox.height);
    expect(firstHeight).toBeGreaterThan(dialogBox.height * 0.8);
    await previewDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => previewDialog.count()).toBe(0);

    // Expand opens a larger copy in a modal dialog; Close removes it.
    await chartCard.getByRole('button', { name: 'Expand', exact: true }).click();
    const dialog = win.locator('dialog.visual-dialog');
    await dialog.waitFor({ state: 'visible' });
    expect(await dialog.locator('svg rect').count()).toBe(4);
    const big = await dialog.locator('svg').boundingBox();
    const small = await chartCard.locator('.codeblock-diagram svg').boundingBox();
    expect(big!.width).toBeGreaterThan(small!.width);
    // Drawn again at the dialog's width, not scaled up from the column's.
    const bigScale = await dialog.locator('svg').evaluate((el) => (el as SVGSVGElement).getBoundingClientRect().width / (el as SVGSVGElement).viewBox.baseVal.width);
    expect(bigScale).toBeCloseTo(1, 1);
    await win.screenshot({ path: path.join(shots, 'transcript-12-visual-expanded.png') });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => dialog.count()).toBe(0);

    expect(blocked).toEqual([]);
  }, 120_000);

  it('shows pictures the agent opened as thumbnails, and linked pictures side by side', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-images-'));
    const userData = path.join(tmp, 'userData');
    // Spaces and a dot folder: the two things Markdown breaks in a real game project's path.
    const project = path.join(tmp, 'Vocs Game Dev', '.vocs-code', 'title screen');
    const shotDir = path.join(project, 'scratch', 'shots');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(shotDir, { recursive: true });
    const colours: Record<string, [number, number, number]> = { stone: [38, 48, 92], mountain: [214, 126, 66], yours: [72, 140, 88] };
    for (const [name, rgb] of Object.entries(colours)) await fs.writeFile(path.join(shotDir, `${name}.png`), testPng(960, 540, rgb));
    // Over the 4 MB a message may keep per picture, as a detailed game screenshot is.
    const sheet = testPng(1920, 1080, 'noise');
    expect(sheet.length).toBeGreaterThan(6_000_000);
    await fs.writeFile(path.join(shotDir, 'sheet.png'), sheet);
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { theme: 'dark', windowBounds: RUNNER_WINDOW }));

    const sid = 's_images_e2e';
    const session: SessionMeta = {
      id: sid,
      title: 'Title screens',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 1 }
    };
    const file = (name: string) => path.join(shotDir, `${name}.png`);
    const uri = `file:///${file('sheet').replace(/\\/g, '/').replace(/^\//, '').replace(/ /g, '%20')}`;
    const seen = Date.now() + 60_000;
    const text = [
      'Three directions for the title screen:',
      '',
      `![1. The stone waits](${file('stone')})`,
      '![2. One small monkey](scratch/shots/mountain.png)',
      '![3. Where you left off](scratch/shots/yours.png)',
      '',
      'And the whole sheet:',
      '',
      `![Comparison sheet](${uri})`,
      '',
      '![Lost project file](scratch/shots/lost.png)',
      '',
      // A deleted screenshot outside the workspace must degrade like a missing project file.
      `![Lost](<${path.join(tmp, 'lost.png').replace(/\\/g, '/')}>)`
    ].join('\n');
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T, text: 'Rework the starting screen.' },
      { id: 'r1', kind: 'tool', ts: seen, name: 'Read', hint: 'read', input: { file_path: file('stone') }, summary: file('stone'), status: 'done' },
      // Opened long before the file was last written, so the strip must not pass it off as the same.
      { id: 'r2', kind: 'tool', ts: T, name: 'Read', hint: 'read', input: { file_path: file('mountain') }, summary: file('mountain'), status: 'done' },
      { id: 'a1', kind: 'assistant', ts: T + 3, text },
      { id: 't1', kind: 'turn', ts: T + 4, status: 'completed', durationMs: 2000 }
    ];
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', sid), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', sid, 'transcript.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);
    await fs.mkdir(shots, { recursive: true });

    // The steps are collapsed, yet both pictures are on screen as small copies of the originals.
    const strip = win.getByRole('group', { name: 'Images from these steps' });
    const thumbs = strip.locator('img');
    await expect.poll(() => thumbs.count(), { timeout: 30_000 }).toBe(2);
    expect(await win.locator('.work-head').getAttribute('aria-expanded')).toBe('false');
    expect(await thumbs.evaluateAll((els) => els.map((el) => (el as HTMLImageElement).naturalWidth))).toEqual([320, 320]);
    expect(await strip.innerText()).toContain('mountain.png · newer version');
    expect(await strip.innerText()).not.toContain('stone.png · newer version');

    // Linked variants share a row even in this narrow column, each under its own name.
    const gallery = win.locator('.md-gallery');
    await expect.poll(() => gallery.locator('img').count(), { timeout: 10_000 }).toBe(3);
    await expect.poll(() => win.locator('.md img').count(), { timeout: 10_000 }).toBe(4);
    const boxes = await gallery.locator('img').evaluateAll((els) => els.map((el) => { const { top, width } = el.getBoundingClientRect(); return { top, width }; }));
    expect(boxes[1]!.top).toBe(boxes[0]!.top);
    expect(boxes[0]!.width).toBeGreaterThan(120);
    expect(await gallery.locator('.md-image-caption').allInnerTexts()).toEqual(['1. The stone waits', '2. One small monkey', '3. Where you left off']);
    const missing = win.getByText('the file is missing or is not a readable image');
    await expect.poll(() => missing.count()).toBe(2);
    await missing.first().waitFor({ state: 'visible' });
    await missing.last().waitFor({ state: 'visible' });
    await win.locator('.transcript').evaluate((el) => { el.scrollTop = 0; });
    await win.screenshot({ path: path.join(shots, 'transcript-13-images.png') });

    // The big sheet is shown as a lighter copy, and the viewer still opens the original pixels.
    const viewer = win.getByRole('dialog', { name: 'Image preview' });
    const viewed = () => viewer.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth);
    const big = win.getByRole('button', { name: 'Preview Comparison sheet' });
    const copy = await big.locator('img').evaluate((el) => ({ width: (el as HTMLImageElement).naturalWidth, type: (el as HTMLImageElement).src.slice(0, 16), chars: (el as HTMLImageElement).src.length }));
    expect(copy).toMatchObject({ width: 1600, type: 'data:image/webp;' });
    expect(copy.chars).toBeLessThan(sheet.length);
    await big.click();
    await viewer.waitFor({ state: 'visible' });
    await expect.poll(viewed).toBe(1920);
    await win.keyboard.press('Escape');
    await expect.poll(() => viewer.count()).toBe(0);

    // The strip's viewer opens the originals too, and steps through them.
    await strip.getByRole('button', { name: 'Preview stone.png' }).click();
    await viewer.waitFor({ state: 'visible' });
    await expect.poll(viewed).toBe(960);
    await win.keyboard.press('ArrowRight');
    await viewer.getByText('mountain.png (2/2)').waitFor({ state: 'visible' });
    await win.keyboard.press('Escape');
    await expect.poll(() => viewer.count()).toBe(0);
  }, 120_000);

  it('opens every conversation at its end, and only the reader\'s own scrolling stops following it', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-open-end-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'shot.png'), testPng(960, 540, [72, 140, 88]));
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'standard', windowBounds: RUNNER_WINDOW }));

    /** Rows of very different heights, so the heights guessed for rows not drawn yet are wrong. */
    const chat = (id: string, count: number): TranscriptItem[] => Array.from({ length: count }, (_, i): TranscriptItem => i % 2
      ? { id: `${id}-${i}`, kind: 'assistant', ts: T + i, text: Array.from({ length: 1 + (i % 7) * 2 }, (_row, n) => `${id} answer ${i}, line ${n}.`).join('\n\n'), phase: 'final' }
      : { id: `${id}-${i}`, kind: 'user', ts: T + i, text: `${id} question ${i}` });
    // The last answer of the long chat grows well after it is first drawn: a picture read from disk and a diagram.
    const late: TranscriptItem = { id: 'long-late', kind: 'assistant', ts: T + 900, phase: 'final', text: ['The result:', '', '![Shot](shot.png)', '', '```mermaid', 'flowchart TD', '  A --> B', '  B --> C', '  C --> D', '```', '', 'long is at its end.'].join('\n') };
    const chats: Record<string, TranscriptItem[]> = { first: chat('first', 40), second: chat('second', 60), long: [...chat('long', 400), late], short: chat('short', 2) };
    const sessions = Object.keys(chats).map((id, i): SessionMeta => ({
      id: `s_end_${id}`, title: `Chat ${id}`, createdAt: T, updatedAt: T - i,
      config: { harness: 'claude', projectRoot: project, permissionMode: 'ask' },
      cwd: project, status: 'idle', harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 1 }
    }));
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
    for (const [id, items] of Object.entries(chats)) {
      await fs.mkdir(path.join(userData, 'sessions', `s_end_${id}`), { recursive: true });
      await fs.writeFile(path.join(userData, 'sessions', `s_end_${id}`, 'transcript.jsonl'), items.map((item) => JSON.stringify(item)).join('\n') + '\n');
    }

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData), timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    const view = win.locator('.transcript');
    const jump = win.locator('.jump-bottom');
    const below = () => view.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
    const top = () => view.evaluate((el) => Math.round(el.scrollTop));
    const scrollUp = async () => {
      await view.hover();
      await win.mouse.wheel(0, -700);
      await expect.poll(below).toBeGreaterThan(300);
      await jump.waitFor();
    };
    /** Opens a chat and returns how far from its end each painted frame was, from its first row on. */
    const openChat = async (id: string): Promise<number[]> => {
      const last = chats[id]!.at(-1)!.id;
      const frames = await win.evaluate(({ id: chatId, last: lastId }) => new Promise<number[]>((done) => {
        const seen: number[] = [];
        const started = performance.now();
        document.querySelector<HTMLElement>(`.session-row[data-session-id="s_end_${chatId}"]`)!.click();
        const frame = () => {
          const el = document.querySelector('.transcript')!;
          // A frame counts once a row of this chat is up, whichever row that is.
          const mine = [...el.querySelectorAll('[data-item-id]')].some((row) => (row as HTMLElement).dataset.itemId!.startsWith(`${chatId}-`));
          const end = el.querySelector(`[data-item-id="${lastId}"]`);
          if (mine) seen.push(end ? Math.round(el.scrollHeight - el.clientHeight - el.scrollTop) : 99_999);
          if (performance.now() - started > 1200) done(seen);
          else requestAnimationFrame(beforePaint);
        };
        // A new observer reports last in its frame: after the app's own, with the layout about to be painted.
        const beforePaint = () => {
          const observer = new ResizeObserver(() => { observer.disconnect(); frame(); });
          observer.observe(document.body);
        };
        requestAnimationFrame(beforePaint);
      }), { id, last });
      await view.locator(`[data-item-id="${last}"]`).waitFor();
      return frames;
    };
    const expectAtEnd = async (id: string) => {
      const frames = await openChat(id);
      expect.soft(frames.length, `${id} was drawn`).toBeGreaterThan(0);
      expect.soft(Math.max(...frames), `${id}: painted away from its end, frames ${[...new Set(frames)].join(' ')}`).toBeLessThanOrEqual(2);
      expect.soft(await below(), `${id} rests at its end`).toBeLessThanOrEqual(2);
      expect.soft(await jump.count(), `${id} follows its end`).toBe(0);
    };

    await openChat('first');
    // Scrolled up in one chat, the next one still opens at its end, and so does the first when you return.
    await scrollUp();
    await expectAtEnd('second');
    await scrollUp();
    await expectAtEnd('first');
    // The next chat is longer and already loaded: nothing forces the old position to change.
    await scrollUp();
    await expectAtEnd('second');

    // A long chat draws only some of its rows and keeps growing for a while after it opens.
    await scrollUp();
    await expectAtEnd('long');
    await view.locator('[data-diagram="rendered"]').waitFor();
    await expect.poll(() => view.locator('.md img').count()).toBe(1);
    await expect.poll(below).toBeLessThanOrEqual(2);
    expect(await view.evaluate((el) => el.classList.contains('virtual'))).toBe(true);
    // Growth that a scroll event reports before anything could follow it is not the reader scrolling.
    await view.evaluate((el) => {
      el.querySelector<HTMLElement>('[data-item-id="long-late"]')!.style.minHeight = '1500px';
      el.dispatchEvent(new Event('scroll'));
    });
    await expect.poll(below).toBeLessThanOrEqual(2);
    expect(await jump.count()).toBe(0);
    // Room taken below the chat and given back, as a question above the message box does.
    const size = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await win.setViewportSize({ width: size.width, height: size.height - 200 });
    await expect.poll(below).toBeLessThanOrEqual(2);
    expect(await jump.count()).toBe(0);
    await win.setViewportSize(size);
    await expect.poll(below).toBeLessThanOrEqual(2);
    await expectAtEnd('short');
    await expectAtEnd('long');

    // Find moves to its match, and closing it does not go back to the end.
    const visible = (id: string) => view.locator(`[data-item-id="${id}"]`).evaluateAll(([el]) => {
      if (!el) return false;
      const [own, box] = [el.getBoundingClientRect(), el.closest('.transcript')!.getBoundingClientRect()];
      return own.bottom > box.top && own.top < box.bottom;
    });
    await win.keyboard.press('Control+f');
    await win.locator('.find-bar input').fill('long question 100');
    await expect.poll(() => visible('long-100')).toBe(true);
    await jump.waitFor();
    await win.keyboard.press('Escape');
    await win.locator('.find-bar').waitFor({ state: 'detached' });
    await win.waitForTimeout(300);
    expect(await visible('long-100')).toBe(true);
    // A search result in another chat opens at the match, not at the end, and stays there.
    await expectAtEnd('short');
    await win.keyboard.press('Control+Shift+f');
    await win.getByRole('textbox', { name: 'Search sessions' }).fill('"long question 200"');
    await win.locator('.search-item').first().click();
    await expect.poll(() => visible('long-200'), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => view.evaluate((el) => el.classList.contains('virtual')), { timeout: 10_000 }).toBe(true);
    await win.waitForTimeout(300);
    expect(await visible('long-200')).toBe(true);
    await expectAtEnd('short');
    await expectAtEnd('long');

    // The reader scrolls up: new messages and a growing one leave the view where it is.
    const say = (item: TranscriptItem) => app!.evaluate(({ BrowserWindow }, payload) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send('push:sessionEvent', payload);
    }, { sessionId: 's_end_long', event: { type: 'item.upsert' as const, item } });
    await scrollUp();
    let settled = -1;
    await expect.poll(async () => { const was = settled; settled = await top(); return settled === was; }, { interval: 200 }).toBe(true);
    const row = await view.evaluate((el) => {
      const edge = el.getBoundingClientRect().top;
      const first = [...el.querySelectorAll<HTMLElement>('[data-item-id]')].find((item) => item.getBoundingClientRect().bottom > edge + 40)!;
      return { id: first.dataset.itemId!, y: first.getBoundingClientRect().top };
    });
    for (let i = 0; i < 5; i++) await say({ id: 'long-new', kind: 'assistant', ts: T + 1000, text: 'New text arrives.\n\n'.repeat(i * 5 + 1), streaming: i < 4 });
    await jump.getByText('1 new').waitFor();
    await win.waitForTimeout(300);
    expect(Math.abs(await view.locator(`[data-item-id="${row.id}"]`).evaluate((el) => el.getBoundingClientRect().top) - row.y)).toBeLessThanOrEqual(1);
    await jump.click();
    await expect.poll(below).toBeLessThanOrEqual(2);
    expect(await jump.count()).toBe(0);
    await say({ id: 'long-newer', kind: 'assistant', ts: T + 1001, text: 'And more.\n\n'.repeat(20), phase: 'final' });
    await view.locator('[data-item-id="long-newer"]').waitFor();
    await expect.poll(below).toBeLessThanOrEqual(2);
    // While an answer streams in, scrolling up a little at a time still gets away from the end.
    await view.hover();
    for (let i = 0; i < 12; i++) {
      await say({ id: 'long-stream', kind: 'assistant', ts: T + 1002, text: 'Streaming.\n\n'.repeat(i + 1), streaming: true });
      await win.mouse.wheel(0, -40);
    }
    await jump.waitFor();
    await expect.poll(below).toBeGreaterThan(200);
  }, 120_000);

  it('loads a long conversation in parts, without moving what the reader looks at', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-parts-e2e-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'standard', windowBounds: RUNNER_WINDOW }));
    const COUNT = 3_000;
    const long = Array.from({ length: COUNT }, (_, i): TranscriptItem => i % 2
      ? { id: `part-${i}`, kind: 'assistant', ts: T + i, text: Array.from({ length: 1 + (i % 7) * 2 }, (_row, n) => `Answer ${i}, line ${n}.`).join('\n\n'), phase: 'final' }
      : { id: `part-${i}`, kind: 'user', ts: T + i, text: `Question ${i}.` });
    const chats: Record<string, TranscriptItem[]> = { s_short: [{ id: 'short-0', kind: 'user', ts: T, text: 'Short.' }], s_parts: long };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(Object.keys(chats).map((id, i): SessionMeta => ({
      id, title: `Chat ${id}`, createdAt: T, updatedAt: T - i,
      config: { harness: 'claude', projectRoot: project, permissionMode: 'ask' },
      cwd: project, status: 'idle', harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 1 }
    }))));
    for (const [id, items] of Object.entries(chats)) {
      await fs.mkdir(path.join(userData, 'sessions', id), { recursive: true });
      await fs.writeFile(path.join(userData, 'sessions', id, 'transcript.jsonl'), items.map((item) => JSON.stringify(item)).join('\n') + '\n');
    }
    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData), timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    const view = win.locator('.transcript');
    const more = win.locator('.transcript-more');
    const height = () => view.evaluate((el) => el.scrollHeight);
    const below = () => view.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
    const visible = (id: string) => view.locator(`[data-item-id="${id}"]`).evaluateAll(([el]) => {
      if (!el) return false;
      const [own, box] = [el.getBoundingClientRect(), el.closest('.transcript')!.getBoundingClientRect()];
      return own.bottom > box.top && own.top < box.bottom;
    });
    const open = async (id: string, last: string) => {
      await win.locator(`.session-row[data-session-id="${id}"]`).click();
      await view.locator(`[data-item-id="${last}"]`).waitFor();
      await expect.poll(below).toBeLessThanOrEqual(2);
    };

    // At its end, with a part of it: two hundred messages are a small share of the whole height.
    await open('s_parts', `part-${COUNT - 1}`);
    await more.waitFor({ state: 'attached' });
    await win.waitForTimeout(500);
    const newest = await height();
    expect(newest).toBeLessThan(60_000);
    await win.screenshot({ path: path.join(shots, 'transcript-14-parts.png') });

    // Near the top of what is loaded, earlier messages join above. Every painted frame keeps the row in place.
    for (let round = 0; round < 2; round++) {
      const before = await height();
      const moved = await view.evaluate((el, was) => new Promise<number[]>((done) => {
        el.scrollTop = el.clientHeight * 1.2;
        const started = performance.now();
        let mark: { id: string; y: number } | undefined;
        let grownAt = 0;
        const seen: number[] = [];
        const edge = el.getBoundingClientRect().top;
        const frame = () => {
          const now = performance.now();
          const rows = [...el.querySelectorAll<HTMLElement>('[data-item-id]')];
          if (!mark) {
            const row = rows.find((item) => { const { top, bottom } = item.getBoundingClientRect(); return bottom > edge + 40 && top < edge + el.clientHeight; });
            if (row) mark = { id: row.dataset.itemId!, y: row.getBoundingClientRect().top };
          } else {
            const row = rows.find((item) => item.dataset.itemId === mark!.id);
            seen.push(row ? Math.round(row.getBoundingClientRect().top - mark.y) : 99_999);
          }
          if (!grownAt && el.scrollHeight > was + 5_000) grownAt = now;
          if ((grownAt && now - grownAt > 500) || now - started > 10_000) done(grownAt ? seen : []);
          else requestAnimationFrame(beforePaint);
        };
        const beforePaint = () => {
          const observer = new ResizeObserver(() => { observer.disconnect(); frame(); });
          observer.observe(document.body);
        };
        requestAnimationFrame(beforePaint);
      }), before);
      expect(moved.length, 'an earlier part joined').toBeGreaterThan(0);
      expect(Math.max(...moved.map(Math.abs)), `frames moved by ${[...new Set(moved)].join(' ')}`).toBeLessThanOrEqual(2);
    }
    expect(await height()).toBeGreaterThan(newest * 2);

    // Back after another chat: at the end again, and the far parts were let go.
    await open('s_short', 'short-0');
    await open('s_parts', `part-${COUNT - 1}`);
    await win.waitForTimeout(500);
    expect(await height()).toBeLessThan(newest * 1.2);

    // A search result far outside the loaded part.
    await open('s_short', 'short-0');
    await win.keyboard.press('Control+Shift+f');
    await win.getByRole('textbox', { name: 'Search sessions' }).fill('"Question 40."');
    await win.locator('.search-item').first().click();
    await expect.poll(() => visible('part-40'), { timeout: 20_000 }).toBe(true);
    await open('s_short', 'short-0');

    // Find reaches the very first message.
    await open('s_parts', `part-${COUNT - 1}`);
    await win.keyboard.press('Control+f');
    await win.locator('.find-bar input').fill('Question 0.');
    await expect.poll(() => win.locator('.find-count').innerText(), { timeout: 30_000 }).toBe('1/1');
    await expect.poll(() => visible('part-0')).toBe(true);
    await expect.poll(() => more.count()).toBe(0);
  }, 180_000);
});
