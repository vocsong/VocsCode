/**
 * End-to-end test: launches the built Electron app with Playwright, creates a session through
 * the real UI, sends a prompt and waits for the assistant's reply. Requires `npm run build` first.
 * Gated by HARNESS_E2E=1. Harness under test: HARNESS_E2E_HARNESS (freehand | codex | pi | claude, etc.).
 * Defaults to FreeHand; requires explicit installation and sign-in.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { newSessionHarness, openNewSession, pickModel, seedSettings } from './e2e-ui';

const enabled = process.env.HARNESS_E2E === '1';
const harness = process.env.HARNESS_E2E_HARNESS ?? 'freehand';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

const CARD_NAMES: Record<string, string> = {
  freehand: 'FreeHand (ACP)',
  codex: 'Codex App Server (CLI / RPC)',
  'codex-exec': 'Codex Exec (SDK)',
  cursor: 'Cursor (SDK)',
  pi: 'Pi (CLI / RPC)',
  claude: 'Claude Code (SDK)',
  antigravity: 'Google Antigravity (ACP)',
  acp: 'ACP Agent (ACP)'
};

describe.runIf(enabled)('electron e2e', () => {
  it(`creates a ${harness} session through the UI and gets a reply`, async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-e2e-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), '# e2e project\n');
    try {
      execSync('git init -q && git add -A && git -c user.email=e2e@example.com -c user.name=e2e commit -qm init', {
        cwd: project,
        stdio: 'ignore',
        shell: process.platform === 'win32' ? 'bash' : undefined
      });
    } catch {
      /* git optional */
    }
    await fs.mkdir(shots, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    // This throwaway profile explicitly opts into probing the already installed runtime.
    if (harness === 'freehand') await fs.mkdir(path.join(userData, 'runtime', 'freehand-0.1.5.installed'), { recursive: true });

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k === 'ELECTRON_RUN_AS_NODE' || k === 'ANTHROPIC_BASE_URL' || k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) continue;
      env[k] = v;
    }
    env.VOCS_CODE_USER_DATA = userData;
    env.VOCS_CODE_DEBUG = '1';

    app = await electron.launch({ executablePath: require('electron') as string, args: [path.join(root, 'out', 'main', 'index.js')], env, timeout: 60_000 });
    const mainLog: string[] = [];
    app.process().stdout?.on('data', (d: Buffer) => mainLog.push(d.toString()));
    app.process().stderr?.on('data', (d: Buffer) => mainLog.push(d.toString()));
    const win: Page = await app.firstWindow();
    const consoleLines: string[] = [];
    win.on('console', (msg) => consoleLines.push(`[${msg.type()}] ${msg.text()}`));
    win.on('pageerror', (err) => consoleLines.push(`[pageerror] ${err.message}`));
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await win.screenshot({ path: path.join(shots, 'e2e-01-empty.png') });

    try {
      await runScenario(win);
    } catch (e) {
      await win.screenshot({ path: path.join(shots, `e2e-fail-${harness}.png`) }).catch(() => undefined);
      const toasts = await win.locator('.toast').allInnerTexts().catch(() => []);
      const tail = (arr: string[], n: number) => arr.slice(-n).join('\n');
      console.error(`[e2e ${harness}] failure\ntoasts=${JSON.stringify(toasts)}\nrenderer console:\n${tail(consoleLines.filter((l) => !l.startsWith('[debug]')), 30)}\nmain log:\n${tail(mainLog.join('').split('\n').filter((l) => !l.includes(' DEBUG ')), 30)}`);
      throw e;
    }
  });
});

async function runScenario(win: Page): Promise<void> {
  // New session dialog
  await openNewSession(win);
  if (!Object.hasOwn(CARD_NAMES, harness)) throw new Error(`Unsupported harness: ${harness}`);
  await newSessionHarness(win, CARD_NAMES[harness]).click();
  if (process.env.HARNESS_E2E_MODEL) await pickModel(win, process.env.HARNESS_E2E_MODEL);
  await win.fill('textarea[placeholder="What should the agent do?"]', 'Reply with exactly the single word PONG and nothing else. Do not use tools.');
  await win.screenshot({ path: path.join(shots, `e2e-02-${harness}-dialog.png`) });
  await win.click('button:has-text("Start session")');
  await win.waitForSelector('.header', { timeout: 30_000 });
  await win.waitForSelector('.msg-user', { timeout: 30_000 });

  await win.waitForSelector('.msg-assistant .md:has-text("PONG")', { timeout: 170_000 });
  await win.waitForSelector('.turn-footer', { timeout: 60_000 });
  await win.screenshot({ path: path.join(shots, `e2e-03-${harness}-reply.png`) });

  // Check the actual run controls, not a stale count of decorative pills.
  expect(await win.getByRole('button', { name: /^Model:/ }).isVisible()).toBe(true);
  expect(await win.getByRole('button', { name: /^Permission mode:/ }).isVisible()).toBe(true);
  const title = await win.getByTestId('session-title').innerText();
  expect(title.length).toBeGreaterThan(3);
  await win.click('.panel-tab:has-text("Changes")');
  await win.waitForSelector('.changes', { timeout: 10_000 });
  await win.click('.panel-tab:has-text("Usage")');
  await win.waitForSelector('[data-testid="usage-panel"]');
  // FreeHand prices only the models it knows, so its spend shows as recorded or unavailable; its tokens always arrive.
  expect(await win.locator('.usage-hero-value').innerText()).toMatch(harness === 'cursor' ? /^Unavailable$/ : harness === 'freehand' ? /^(Unavailable|\$[\d.]+ recorded)$/ : /\$/);
  if (harness === 'freehand') {
    const tokens = win.locator('.ukpi').filter({ has: win.locator('.ukpi-label', { hasText: /^Tokens$/ }) });
    expect(await tokens.locator('.ukpi-value').innerText()).not.toBe('—');
    expect(await tokens.locator('.ukpi-sub').innerText()).toMatch(/ in · .* out$/);
  }
  // The live turn produced one column in the activity chart and one row in its table twin.
  expect(await win.locator('.uturn').count()).toBeGreaterThanOrEqual(1);
  expect(await win.locator('.uturn-row').count()).toBeGreaterThanOrEqual(1);
  await win.screenshot({ path: path.join(shots, `e2e-04-${harness}-usage.png`) });

  // Session persisted in the sidebar; transcript contains the reply exactly once (no delta duplication).
  const rows = await win.getByTestId('session-row').count();
  expect(rows).toBe(1);
  const reply = await win.locator('.msg-assistant .md').first().innerText();
  expect(reply.trim()).toMatch(/^PONG[.!]?$/i);

  // Layout must stay inside the viewport at the smallest window the app allows (minHeight 600,
  // so the web contents are smaller still). body is overflow:hidden, so anything that pushes the
  // document taller than the viewport becomes unreachable rather than scrollable.
  const OVERFLOW_PROBE = `(() => {
    const d = document.documentElement;
    const clipped = [];
    for (const el of document.querySelectorAll('.app, .main, .sidebar, .panel, .settings, .settings-nav')) {
      const oy = getComputedStyle(el).overflowY;
      const over = el.scrollHeight - el.clientHeight;
      if (over > 2 && oy !== 'auto' && oy !== 'scroll') clipped.push(el.className + ' +' + over + 'px');
    }
    return { docOverflow: d.scrollHeight - d.clientHeight, clipped };
  })()`;
  for (const size of [
    { width: 960, height: 600 },
    { width: 1100, height: 620 }
  ]) {
    await win.setViewportSize(size);
    await win.waitForTimeout(300);
    for (const view of ['.sidebar-link:has-text("Settings")', '.brand']) {
      await win.click(view).catch(() => undefined);
      await win.waitForTimeout(300);
      const r = (await win.evaluate(OVERFLOW_PROBE)) as { docOverflow: number; clipped: string[] };
      expect(`${size.width}x${size.height} ${view} docOverflow=${r.docOverflow}`).toContain('docOverflow=0');
      expect(r.clipped).toEqual([]);
    }
  }
}
