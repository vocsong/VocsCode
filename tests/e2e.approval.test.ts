/**
 * End-to-end approval flow: Pi in Ask mode → the agent proposes write →
 * an approval card appears → the test clicks "Allow once" → the file exists on disk and the
 * tool card shows the change, then Pi's rg search tool verifies the file. Requires Pi on PATH. Supports the
 * packaged executable. Gated by HARNESS_E2E=1; needs DEEPSEEK_API_KEY or OPENAI_API_KEY.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication } from 'playwright-core';
import { newSessionHarness, openNewSession, pickModel, seedSettings } from './e2e-ui';

const wantE2E = process.env.HARNESS_E2E === '1';
const hasProviderKey = !!(process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY);
const enabled = wantE2E && hasProviderKey;
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const shots = path.join(root, 'tests', 'artifacts');
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

// A HARNESS_E2E=1 run without a provider key must fail loudly, not exit green having tested nothing.
describe.runIf(wantE2E && !hasProviderKey)('electron e2e: approvals (misconfigured)', () => {
  it('requires DEEPSEEK_API_KEY or OPENAI_API_KEY', () => {
    throw new Error('HARNESS_E2E=1 but no provider API key found. Set DEEPSEEK_API_KEY or OPENAI_API_KEY before running tests/e2e.approval.test.ts.');
  });
});

describe.runIf(enabled)('electron e2e: approvals', () => {
  it('shows an approval card in Ask mode and applies the change after Allow', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-e2e-approval-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), '# approval project\n');
    await fs.mkdir(shots, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE' && k !== 'ANTHROPIC_BASE_URL' && k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')) env[k] = v;
    env.VOCS_CODE_USER_DATA = userData;
    env.PI_CODING_AGENT_DIR = path.join(userData, 'pi');
    await fs.mkdir(env.PI_CODING_AGENT_DIR, { recursive: true });

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({ executablePath: packaged || require('electron') as string, args: packaged ? [] : [path.join(root, 'out', 'main', 'index.js')], env, timeout: 60_000 });
    const win = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });

    await openNewSession(win);
    await newSessionHarness(win, 'Pi (CLI / RPC)').click();
    await pickModel(win, process.env.DEEPSEEK_API_KEY ? 'deepseek/deepseek-v4-flash' : 'openai/gpt-5.4-mini');
    await win.getByLabel('Permissions', { exact: true }).selectOption('ask');
    await win.fill('textarea[placeholder="What should the agent do?"]', 'Use write exactly once to create approved.txt containing exactly approved by vocs code (no newline). Then use the rg tool exactly once with pattern "approved" and path "approved.txt" to verify it. Do not run other tools or narrate. Reply with exactly DONE.');
    await win.click('button:has-text("Start session")');

    // The approval card must appear and the file must NOT exist yet.
    await win.waitForSelector('.approval.pending', { timeout: 170_000 });
    await expect(fs.access(path.join(project, 'approved.txt'))).rejects.toBeTruthy();
    await win.screenshot({ path: path.join(shots, 'e2e-05-approval-pending.png') });
    const card = win.locator('.approval.pending').first();
    expect(await card.innerText()).toContain('approved.txt');
    const pending = await win.evaluate(async () => {
      const [session] = await window.harness.invoke('sessions:list', undefined);
      const items = await window.harness.invoke('sessions:transcript', { id: session.id });
      return items.flatMap(item => item.kind === 'approval' && !item.decision ? [item.request] : []);
    });
    expect(pending).toMatchObject([{ toolName: 'write', input: { path: 'approved.txt', content: 'approved by vocs code' } }]);

    await card.locator('button:has-text("Allow once")').click();
    await win.waitForSelector('.approval.decided', { timeout: 30_000 });
    await win.waitForSelector('.turn-footer', { timeout: 170_000 });
    const content = await fs.readFile(path.join(project, 'approved.txt'), 'utf8');
    expect(content).toBe('approved by vocs code');
    expect(await win.locator('.turn-footer').count()).toBe(1);
    expect(await win.locator('.turn-footer').innerText()).toMatch(/complete/i);
    expect(await win.locator('.turn-footer').innerText()).not.toMatch(/failed|interrupted/i);

    // Both tools completed; the non-repository Changes panel offers Git setup.
    // The turn's work sits behind its header — one per stretch of work around the approval.
    for (const head of await win.locator('.work-head').all()) await head.click();
    expect(await win.locator('.tool-card').count()).toBe(2);
    expect(await win.locator('.tool-name').allTextContents()).toEqual(['Write file', 'Search files']);
    // Successful cards no longer show a status badge; the rendered state still distinguishes done from errors.
    expect(await win.locator('.tool-card.tool-done').count()).toBe(2);
    const grep = win.locator('.tool-card').filter({ has: win.locator('.tool-name', { hasText: /^Search files$/ }) });
    await grep.getByRole('button').first().click();
    expect(await grep.innerText()).toContain('approved by vocs code');
    await win.getByRole('button', { name: 'Changes', exact: true }).click();
    await win.getByRole('button', { name: 'Initialize repository', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
    await win.screenshot({ path: path.join(shots, 'e2e-06-approval-applied.png') });
    // Header shows the session title next to the status dot (layout regression check).
    const title = await win.getByTestId('session-title').innerText();
    expect(title.length).toBeGreaterThan(3);
  });
});
