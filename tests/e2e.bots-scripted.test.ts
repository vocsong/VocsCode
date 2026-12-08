/**
 * Integrated Vocs Bots scripted Electron E2E (PREVIEW-03 and PREVIEW-06).
 * Builds and launches the separate test-only out-bots-test/main/index.js entrypoint — never the
 * production out/main/index.js bundle. Scripted output is visibly labelled as test output and is
 * not evidence of live runner qualification, credentials, billing, or OS confinement.
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { expectQuietWindow, isolatedEnv, seedSettings } from './e2e-ui';
import { buildScriptedBotsMain } from './support/bots/build-scripted';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const require = createRequire(import.meta.url);
let scriptedEntry = '';
let app: ElectronApplication | null = null;
let tmp: string | null = null;

beforeAll(async () => {
  if (enabled) scriptedEntry = await buildScriptedBotsMain();
}, 60_000);

afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = null;
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  tmp = null;
});

async function launchScripted(userData: string): Promise<{ app: ElectronApplication; win: Page }> {
  const launched = await electron.launch({
    executablePath: require('electron') as string,
    args: [scriptedEntry],
    env: isolatedEnv(userData),
    timeout: 60_000
  });
  app = launched;
  const win = await launched.firstWindow({ timeout: 30_000 });
  await win.waitForSelector('.brand', { timeout: 30_000 });
  await expectQuietWindow(launched);
  return { app: launched, win };
}

describe.runIf(enabled)('electron e2e: Vocs Bots scripted test build (PREVIEW-03 / PREVIEW-06)', () => {
  it('runs template -> save -> scripted chat -> idempotent/conflict Start -> two jobs -> managed session -> restart hydration & reconciliation -> archive', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bots-scripted-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    // Launch 1: opt in, create Review Bot, set scripted harness/model, save memory, exercise PREVIEW-03 and PREVIEW-06.
    {
      const { app: firstApp, win } = await launchScripted(userData);
      await win.setViewportSize({ width: 1280, height: 800 });
      await win.getByRole('complementary').getByRole('button', { name: 'Settings', exact: true }).click();
      await win.getByRole('checkbox', { name: 'Vocs Bots preview' }).locator('..').click();
      await win.getByRole('button', { name: 'Vocs Bots', exact: true }).click();

      // Create from template with scripted runner selection.
      await win.getByRole('button', { name: 'Use Review Bot template' }).click();
      const createRegion = win.getByRole('region', { name: 'New bot profile' });
      await createRegion.getByLabel('Default harness').selectOption('native');
      await createRegion.getByLabel('Default model').selectOption('fixture');
      await createRegion.getByRole('button', { name: 'Save bot' }).click();
      const convTab = win.getByRole('tab', { name: 'Conversation', selected: true });
      await convTab.waitFor({ state: 'visible', timeout: 10_000 });

      // Keyboard navigation across BotDetail tabs (ArrowRight: Conversation -> Jobs -> Memory).
      await convTab.focus();
      await win.keyboard.press('ArrowRight');
      await win.getByRole('tab', { name: 'Jobs', selected: true }).waitFor({ state: 'visible', timeout: 10_000 });
      await win.keyboard.press('ArrowRight');
      await win.getByRole('tab', { name: 'Memory', selected: true }).waitFor({ state: 'visible', timeout: 10_000 });

      // Save personal preference.
      await win.getByLabel('Preference text').fill('Be concise');
      await win.getByRole('button', { name: 'Save preferences' }).click();
      await expect.poll(() => win.getByLabel('Stored preference text').textContent(), { timeout: 10_000 }).toBe('Be concise');

      // Scripted conversation proposes work without launching any job.
      await win.getByRole('tab', { name: 'Conversation' }).click();
      await win.getByLabel('Message').fill('Plan a review of repo-a');
      await win.getByRole('button', { name: 'Send message' }).click();
      await win.getByText('Conversation accepted').waitFor({ state: 'visible', timeout: 10_000 });
      const snapAfterChat = await win.evaluate(() => window.harness.invoke('bots:snapshot', undefined));
      expect(snapAfterChat).toMatchObject({ ok: true, value: { jobs: [], conversations: [expect.objectContaining({ mode: 'chat-safe' })] } });
      if (!snapAfterChat.ok || !snapAfterChat.value.profiles[0]) throw new Error('Expected saved bot profile');
      const botId = snapAfterChat.value.profiles[0].id;

      // Verify blocked-state text when checking an incomplete job draft (missing brief/project).
      await win.getByRole('button', { name: 'Check job' }).click();
      await win.getByText('Enter a job brief.').waitFor({ state: 'visible', timeout: 10_000 });
      await win.getByText('Select a project for this job.').waitFor({ state: 'visible', timeout: 10_000 });

      // Open managed conversation session via bots:history and verify Scripted badge + zero generic controls.
      await win.getByLabel('Job brief').fill('Keep this draft');
      await win.getByRole('button', { name: 'Open associated session' }).first().click();
      const chatSession = win.getByRole('region', { name: 'Managed bot session' });
      await chatSession.getByText('Vocs Bots', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      await chatSession.getByText('Scripted', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      await chatSession.getByText(/Proposed review plan for "Plan a review of repo-a"/).waitFor({ state: 'visible', timeout: 10_000 });
      expect(await chatSession.locator('textarea').count()).toBe(0);
      await chatSession.getByRole('button', { name: 'Back to Review Bot' }).click();
      // Returning to bot preserves the unsent job brief draft.
      expect(await win.getByLabel('Job brief').inputValue()).toBe('Keep this draft');

      // PREVIEW-03 L2: starting twice with identical actionId returns the single logical job/session;
      // repeating the same actionId with a changed payload returns action_conflict.
      const idempotentDraft = { botId, expectedVersion: 1, brief: 'Review repo A', projectId: 'repo-a', grants: [], hostOverrideId: null };
      const firstStart = await win.evaluate((req) => window.harness.invoke('bots:start', req), { draft: idempotentDraft, actionId: 'preview03-same-key' });
      const secondStart = await win.evaluate((req) => window.harness.invoke('bots:start', req), { draft: idempotentDraft, actionId: 'preview03-same-key' });
      expect(firstStart).toMatchObject({ ok: true, value: { status: 'accepted', job: { brief: 'Review repo A' } } });
      expect(secondStart).toMatchObject({
        ok: true,
        value: {
          status: 'accepted',
          job: {
            id: (firstStart as { ok: true; value: { job: { id: string } } }).value.job.id,
            sessionId: (firstStart as { ok: true; value: { job: { sessionId: string } } }).value.job.sessionId
          }
        }
      });
      const conflictStart = await win.evaluate((req) => window.harness.invoke('bots:start', req), {
        draft: { ...idempotentDraft, brief: 'Different brief on same key' },
        actionId: 'preview03-same-key'
      });
      expect(conflictStart).toMatchObject({ ok: false, error: { code: 'action_conflict' } });

      // Refresh and open Job 1 from Jobs tab; confirm live durable state reaches Completed + repo scope shown.
      await win.getByRole('button', { name: 'Refresh' }).click();
      await win.getByRole('tab', { name: 'Jobs' }).click();
      const jobsPanel1 = win.getByRole('tabpanel', { name: 'Jobs' });
      await jobsPanel1.getByRole('button', { name: 'Open associated session' }).first().click();
      const jobSession1 = win.getByRole('region', { name: 'Managed bot session' });
      await jobSession1.getByText(/Project: repo-a/).waitFor({ state: 'visible', timeout: 10_000 });
      await jobSession1.getByText('Completed', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      await jobSession1.getByText(/Job brief: Review repo A \| repo-a=readable \| repo-b=denied \| pref=Be concise/).waitFor({ state: 'visible', timeout: 10_000 });
      await jobSession1.getByRole('button', { name: 'Back to Review Bot' }).click();

      // Job 2 on repo-b with explicit read grant on repo-a via the UI; confirm live polling updates state to Completed without leaving.
      await win.getByRole('tab', { name: 'Conversation' }).click();
      await win.getByLabel('Job brief').fill('Review repo B with A context');
      await win.getByLabel('Project ID', { exact: true }).fill('repo-b');
      await win.getByRole('button', { name: 'Add grant' }).click();
      await win.getByLabel('Grant 1 project ID').fill('repo-a');
      await win.getByRole('button', { name: 'Start job' }).click();
      const jobSession2 = win.getByRole('region', { name: 'Managed bot session' });
      await jobSession2.getByText(/Job brief: Review repo B with A context \| repo-a=readable \| repo-b=readable \| pref=Be concise/).waitFor({ state: 'visible', timeout: 10_000 });
      await jobSession2.getByText('Completed', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      await jobSession2.getByRole('button', { name: 'Back to Review Bot' }).click();

      // Job 3 stays running ([HOLD]) when Electron closes so launch 2 proves restart reconciliation.
      await win.getByLabel('Job brief').fill('Interrupted job [HOLD]');
      await win.getByLabel('Project ID', { exact: true }).fill('repo-a');
      await win.getByRole('button', { name: 'Start job' }).click();
      const jobSession3 = win.getByRole('region', { name: 'Managed bot session' });
      await jobSession3.getByText(/Job brief: Interrupted job \[HOLD\]/).waitFor({ state: 'visible', timeout: 10_000 });

      // Managed sessions stay excluded from ordinary sessions:list.
      expect(await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).toEqual([]);

      await firstApp.close();
      app = null;
    }

    // Launch 2: verify bots:history hydrates linked history after restart, unfinished job reconciled to Interrupted + Check required, clear check, and archive.
    {
      const { win } = await launchScripted(userData);
      await win.setViewportSize({ width: 1280, height: 800 });
      await win.getByRole('button', { name: 'Vocs Bots', exact: true }).click();
      await win.getByRole('button', { name: 'Review Bot', exact: true }).click();
      await win.getByRole('tab', { name: 'Jobs' }).click();
      const jobsPanel = win.getByRole('tabpanel', { name: 'Jobs' });
      await jobsPanel.getByText('Interrupted · Check required').waitFor({ state: 'visible', timeout: 10_000 });
      await jobsPanel.getByText('Review repo A').waitFor({ state: 'visible', timeout: 10_000 });
      await jobsPanel.getByText('Review repo B with A context').waitFor({ state: 'visible', timeout: 10_000 });

      // Open Job 1 after restart to prove bots:history hydrates persisted transcript across Electron relaunch.
      const jobACard = jobsPanel.locator('li.bots-card', { hasText: 'Review repo A' });
      await jobACard.getByRole('button', { name: 'Open associated session' }).click();
      const reopenedSession = win.getByRole('region', { name: 'Managed bot session' });
      await reopenedSession.getByText(/Job brief: Review repo A \| repo-a=readable \| repo-b=denied \| pref=Be concise/).waitFor({ state: 'visible', timeout: 10_000 });
      // Also check Standard narrow (900px) layout on ManagedSessionView after dismissing the narrow sidebar drawer.
      await win.setViewportSize({ width: 900, height: 720 });
      await win.locator('.sidebar-backdrop').click({ position: { x: 850, y: 360 } });
      const backBtn = reopenedSession.getByRole('button', { name: 'Back to Review Bot' });
      const backBox = await backBtn.boundingBox();
      expect(backBox).not.toBeNull();
      expect(backBox!.x + backBox!.width).toBeLessThanOrEqual(900);
      await backBtn.click();
      await win.setViewportSize({ width: 1280, height: 800 });

      // Clear the owner check hold without replaying the interrupted job.
      await jobsPanel.getByRole('button', { name: 'Clear check' }).click();
      await expect.poll(() => jobsPanel.getByText('Interrupted · Check required').count(), { timeout: 10_000 }).toBe(0);
      await jobsPanel.getByText('Interrupted', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

      // Archive bot: retains history and blocks new work.
      await win.getByRole('tab', { name: 'Settings' }).click();
      await win.getByRole('button', { name: 'Archive bot' }).click();
      await win.getByRole('dialog').getByRole('button', { name: 'Archive bot' }).click();
      await win.getByText(/Archived · New work is disabled/).waitFor({ state: 'visible', timeout: 10_000 });
      await win.getByRole('tab', { name: 'Jobs' }).click();
      await jobsPanel.getByText('Review repo A').waitFor({ state: 'visible', timeout: 10_000 });
    }
  }, 180_000);

  it('keeps Bots navigation and forms usable in Zen (hover rail) and narrow (900px) layouts', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bots-layouts-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { uiMode: 'zen' }));

    const { win } = await launchScripted(userData);
    await win.setViewportSize({ width: 1280, height: 800 });
    await win.evaluate(() => window.harness.invoke('bots:setPreview', { enabled: true }));
    await win.reload();
    await win.waitForSelector('.brand', { timeout: 30_000 });

    // Zen layout: hover the 52px sidebar rail so it opens, then click Vocs Bots with a real pointer hit check.
    await win.locator('.sidebar').hover({ position: { x: 20, y: 200 } });
    const botsBtn = win.getByRole('button', { name: 'Vocs Bots', exact: true });
    await botsBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await botsBtn.click();
    await win.getByRole('heading', { name: 'Vocs Bots' }).waitFor({ state: 'visible', timeout: 10_000 });
    await win.getByRole('button', { name: 'Use Review Bot template' }).click();
    await win.getByRole('region', { name: 'New bot profile' }).waitFor({ state: 'visible', timeout: 10_000 });

    // Narrow layout (900px): verify Bots form stays visible without horizontal overflow clipping the Save button.
    await win.setViewportSize({ width: 900, height: 720 });
    const saveBtn = win.getByRole('button', { name: 'Save bot' });
    await saveBtn.waitFor({ state: 'visible', timeout: 10_000 });
    const box = await saveBtn.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(900);
  }, 120_000);
});
