/**
 * Electron end-to-end for harness setup: a Pi SDK selection that can't load shows New Session's
 * inline checklist with its one next action. A failed install reports why and keeps the checklist;
 * the installation path is changed in place without losing the draft; and "All options in Settings"
 * lands on the same harness's expanded row in Settings → Harnesses. The SDK status is read off the
 * real main-process probe (package manifests). npm is kept off PATH, so the install fails offline
 * and nothing is downloaded. Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication } from 'playwright-core';
import { expectQuietWindow, isolatedEnv, newSessionHarness, openNewSession, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

describe.runIf(enabled)('electron e2e: harness setup', () => {
  it('fixes an unusable Pi SDK in place: failed install, path change, then the same row in Settings', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-harness-setup-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const piHome = path.join(tmp, 'pi-agent');
    const emptyPath = path.join(tmp, 'empty-path');
    // A Settings path that is not a Pi package: the SDK probe must report it, not fall back silently.
    const notPi = path.join(tmp, 'not-a-pi');
    const otherPi = path.join(tmp, 'other-pi');
    for (const dir of [userData, project, piHome, notPi, otherPi, emptyPath]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { pi: { extraArgs: [], sdkPath: notPi } }));

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      // No npm (or any Pi) on PATH: the installer has to fail and say why, without touching the network.
      env: isolatedEnv(userData, { PI_CODING_AGENT_DIR: piHome, PATH: emptyPath, Path: emptyPath }),
      timeout: 60_000
    });
    const win = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    await openNewSession(win);
    const prompt = win.getByRole('textbox', { name: 'First prompt (optional)', exact: true });
    await prompt.fill('Keep this draft');
    const freehand = newSessionHarness(win, 'FreeHand (ACP)');
    await freehand.click();
    expect(await freehand.getAttribute('aria-pressed')).toBe('true');
    expect(await prompt.inputValue()).toBe('Keep this draft');
    const sdk = newSessionHarness(win, 'Pi (SDK)');
    await sdk.click();
    const checklist = win.getByRole('region', { name: 'Pi SDK setup', exact: true });
    await checklist.waitFor({ timeout: 90_000 });
    expect(await checklist.getByText(new RegExp(`The Pi SDK path in Settings isn’t a Pi SDK install; this mode needs ${PI_SDK_COMPATIBLE_VERSION.replaceAll('.', '\\.')}`)).count()).toBe(1);
    await expect.poll(() => sdk.evaluate((el) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent)).toBe('Needs install');
    // The model picker gives way to the checklist; the rest of the dialog and the draft stay put.
    expect(await win.getByPlaceholder('Search models…').count()).toBe(0);

    // A failed install explains itself, keeps its output and leaves the next step in place.
    await checklist.getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}`, exact: true }).click();
    const alert = checklist.getByRole('alert');
    await alert.waitFor({ timeout: 60_000 });
    expect(await alert.innerText()).toMatch(/The install didn’t finish/);
    await checklist.getByText('Installer output', { exact: true }).click();
    expect(await checklist.locator('.setup-log').innerText()).toMatch(/npm is not available/);
    expect(await checklist.getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}`, exact: true }).isEnabled()).toBe(true);
    await expect(fs.access(path.join(userData, 'runtime', 'pi-sdk'))).rejects.toThrow();
    const saved = () => win.evaluate(() => window.harness.invoke('settings:get', undefined).then((s) => s.pi.sdkPath));
    expect(await saved(), 'a failed install keeps the Settings path').toBe(notPi);

    // The path is changed in place: saved to Settings, rechecked, and the draft survives.
    await checklist.getByRole('button', { name: 'Use a different installation…', exact: true }).click();
    const field = checklist.getByRole('textbox', { name: 'Pi SDK path', exact: true });
    expect(await field.inputValue()).toBe(notPi);
    await field.fill(otherPi);
    await field.press('Enter');
    await expect.poll(saved).toBe(otherPi);
    expect(await prompt.inputValue()).toBe('Keep this draft');

    await checklist.getByRole('button', { name: 'All options in Settings → Harnesses (closes this dialog)', exact: true }).click();
    await win.getByRole('dialog', { name: /^New session/i }).waitFor({ state: 'detached' });
    await win.getByRole('group', { name: 'FreeHand (ACP)', exact: true }).waitFor();
    const row = win.getByRole('group', { name: 'Pi (SDK)', exact: true });
    await row.waitFor({ timeout: 30_000 });
    expect(await row.getByRole('button', { name: 'Advanced', exact: true }).getAttribute('aria-expanded')).toBe('true');
    expect(await row.getByRole('textbox', { name: 'Pi SDK path', exact: true }).inputValue()).toBe(otherPi);
    await expect.poll(() => row.getByText('Needs install', { exact: true }).count()).toBe(1);
    expect(await row.getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}`, exact: true }).count()).toBe(1);
    expect(await row.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    }), 'the requested row is scrolled into view').toBe(true);

    // Opt-in auto-update toggle starts off, persists to settings, and toggles back off cleanly.
    const autoUpdate = win.getByRole('checkbox', { name: 'Auto-update managed harness CLIs', exact: true });
    const autoUpdateToggle = win.locator('label.toggle', { has: autoUpdate });
    expect(await autoUpdate.isChecked()).toBe(false);
    await autoUpdateToggle.click();
    await expect.poll(() => win.evaluate(() => window.harness.invoke('settings:get', undefined).then((s) => s.autoUpdateManagedHarnesses))).toBe(true);
    await autoUpdateToggle.click();
    await expect.poll(() => win.evaluate(() => window.harness.invoke('settings:get', undefined).then((s) => s.autoUpdateManagedHarnesses))).toBe(false);

    expect(await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).toEqual([]);
  }, 240_000);
});
