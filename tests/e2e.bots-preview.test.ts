/**
 * Integrated Vocs Bots gated-preview E2E against the normal production build (out/main/index.js).
 * Covers PREVIEW-01 (default-off gate, zero live runners) and PREVIEW-02 (template, edit, memory,
 * archive, and persistence across a real Electron quit + relaunch).
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1. No provider credit or network.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { expectQuietWindow, isolatedEnv, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
let app: ElectronApplication | null = null;
let tmp: string | null = null;

afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = null;
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  tmp = null;
});

async function launchNormal(userData: string): Promise<{ app: ElectronApplication; win: Page }> {
  const launched = await electron.launch({
    executablePath: require('electron') as string,
    args: [path.join(root, 'out', 'main', 'index.js')],
    env: isolatedEnv(userData),
    timeout: 60_000
  });
  app = launched;
  const win = await launched.firstWindow({ timeout: 30_000 });
  await win.waitForSelector('.brand', { timeout: 30_000 });
  await expectQuietWindow(launched);
  return { app: launched, win };
}

describe.runIf(enabled)('electron e2e: Vocs Bots gated preview (normal build)', () => {
  it('PREVIEW-01: defaults off, excludes scripted runners, and keeps execution blocked when enabled', async () => {
    const mainBundle = await fs.readFile(path.join(root, 'out', 'main', 'index.js'), 'utf8');
    expect(mainBundle).not.toContain('Synthetic repo-a fixture content');
    expect(mainBundle).not.toContain('Proposed review plan');

    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bots-preview-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    const { win } = await launchNormal(userData);
    // Default off: sidebar hides Vocs Bots while Vox Bot stays intact.
    expect(await win.getByRole('button', { name: 'Vocs Bots', exact: true }).count()).toBe(0);
    await win.getByRole('button', { name: 'Open Vox Bot' }).waitFor({ state: 'visible', timeout: 10_000 });

    // Opt in from Settings -> General.
    await win.getByRole('complementary').getByRole('button', { name: 'Settings', exact: true }).click();
    const previewToggle = win.getByRole('checkbox', { name: 'Vocs Bots preview' });
    await previewToggle.waitFor({ state: 'attached', timeout: 10_000 });
    expect(await previewToggle.isChecked()).toBe(false);
    await previewToggle.locator('..').click();
    await expect.poll(() => previewToggle.isChecked(), { timeout: 10_000 }).toBe(true);
    await win.getByRole('button', { name: 'Vocs Bots', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

    // Production capability registry is empty and blocked.
    const catalog = await win.evaluate(() => window.harness.invoke('bots:catalog', undefined));
    expect(catalog).toMatchObject({ ok: true, value: { capabilities: { execution: 'blocked', runners: [] } } });

    // Create a profile and prove chat and job start both stay blocked with zero sessions launched.
    const created = await win.evaluate(() => window.harness.invoke('bots:create', {
      name: 'Blocked Bot', instructions: 'Review only', skills: [], harness: 'native', model: 'fixture', hostOverrideId: null
    }));
    expect(created).toMatchObject({ ok: true, value: { current: { name: 'Blocked Bot', version: 1 } } });
    const botId = (created as { ok: true; value: { id: string } }).value.id;

    const chat = await win.evaluate((id) => window.harness.invoke('bots:chat', { botId: id, expectedVersion: 1, text: 'Hello' }), botId);
    expect(chat).toMatchObject({ ok: true, value: { status: 'blocked', reasons: expect.arrayContaining(['runner_unqualified']) } });

    const start = await win.evaluate((id) => window.harness.invoke('bots:start', {
      actionId: 'blocked-action-1',
      draft: { botId: id, expectedVersion: 1, brief: 'Check diff', projectId: 'repo-a', grants: [], hostOverrideId: null }
    }), botId);
    expect(start).toMatchObject({
      ok: true,
      value: { status: 'blocked', preflight: { reasons: expect.arrayContaining(['runner_unqualified']) }, job: { sessionId: null, state: 'blocked' } }
    });
    // Ordinary manual sessions remain unaffected.
    expect(await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).toEqual([]);

    // Opt back out: sidebar hides Vocs Bots again.
    await previewToggle.locator('..').click();
    await expect.poll(() => previewToggle.isChecked(), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => win.getByRole('button', { name: 'Vocs Bots', exact: true }).count(), { timeout: 10_000 }).toBe(0);
  }, 120_000);

  it('PREVIEW-02: persists template creation, edits, personal memory, and archive across a real Electron restart', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bots-restart-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    // First Electron launch: enable preview, create from template, edit, save memory, archive.
    {
      const { app: firstApp, win } = await launchNormal(userData);
      await win.getByRole('complementary').getByRole('button', { name: 'Settings', exact: true }).click();
      await win.getByRole('checkbox', { name: 'Vocs Bots preview' }).locator('..').click();
      await win.getByRole('button', { name: 'Vocs Bots', exact: true }).click();
      await win.getByRole('button', { name: 'Use Review Bot template' }).click();
      await win.getByRole('button', { name: 'Save bot' }).click();
      await win.getByRole('tab', { name: 'Conversation', selected: true }).waitFor({ state: 'visible', timeout: 10_000 });

      // Save personal memory.
      await win.getByRole('tab', { name: 'Memory' }).click();
      await win.getByLabel('Preference text').fill('Flag security regressions first.');
      await win.getByRole('button', { name: 'Save preferences' }).click();
      await expect.poll(() => win.getByLabel('Stored preference text').textContent(), { timeout: 10_000 }).toBe('Flag security regressions first.');

      // Edit profile and archive.
      await win.getByRole('tab', { name: 'Settings' }).click();
      await win.getByLabel('Bot name').fill('Review Bot v2');
      await win.getByRole('button', { name: 'Save bot' }).click();
      await win.getByRole('heading', { name: 'Review Bot v2' }).waitFor({ state: 'visible', timeout: 10_000 });
      await win.getByRole('button', { name: 'Archive bot' }).click();
      await win.getByRole('dialog').getByRole('button', { name: 'Archive bot' }).click();
      await win.getByText(/Archived · New work is disabled/).waitFor({ state: 'visible', timeout: 10_000 });

      await firstApp.close();
      app = null;
    }

    // Second Electron launch with the same userData: confirm everything persisted cleanly.
    {
      const { win } = await launchNormal(userData);
      await win.getByRole('button', { name: 'Vocs Bots', exact: true }).click();
      await win.getByRole('button', { name: 'Archived bots' }).click();
      await win.getByRole('button', { name: 'Review Bot v2' }).click();
      await win.getByText(/Archived · New work is disabled/).waitFor({ state: 'visible', timeout: 10_000 });
      await win.getByRole('tab', { name: 'Memory' }).click();
      await expect.poll(() => win.getByLabel('Stored preference text').textContent(), { timeout: 10_000 }).toBe('Flag security regressions first.');
      const snapshot = await win.evaluate(() => window.harness.invoke('bots:snapshot', undefined));
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          profiles: [{ current: { name: 'Review Bot v2', version: 3, archived: true }, preferences: { text: 'Flag security regressions first.' } }]
        }
      });
      expect(await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).toEqual([]);
    }
  }, 150_000);
});
