/**
 * Electron end-to-end for harness setup: a Pi SDK selection that can't load shows New Session's
 * inline checklist with its one next action, and "Use a different installation…" lands on the same
 * harness's expanded row in Settings → Harnesses. The SDK status is read off the real main-process
 * probe (package manifests, no install, no network, no provider). Requires `npm run build` first;
 * gated by VOCS_CODE_E2E_UI=1.
 */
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
  it('shows the Pi SDK fix in New Session and opens the same row in Settings', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-harness-setup-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const piHome = path.join(tmp, 'pi-agent');
    // A Settings path that is not a Pi package: the SDK probe must report it, not fall back silently.
    const notPi = path.join(tmp, 'not-a-pi');
    for (const dir of [userData, project, piHome, notPi]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { pi: { extraArgs: [], sdkPath: notPi } }));

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData, { PI_CODING_AGENT_DIR: piHome }),
      timeout: 60_000
    });
    const win = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    await openNewSession(win);
    const prompt = win.getByRole('textbox', { name: 'First prompt (optional)', exact: true });
    await prompt.fill('Keep this draft');
    const sdk = newSessionHarness(win, 'Pi (SDK)');
    await sdk.click();
    const checklist = win.getByRole('region', { name: 'Pi SDK setup', exact: true });
    await checklist.waitFor({ timeout: 90_000 });
    expect(await checklist.getByText(/The Pi SDK path in Settings isn’t a Pi SDK install; this mode needs 0\.87\.0/).count()).toBe(1);
    expect(await checklist.getByRole('button', { name: 'Install Pi SDK 0.87.0', exact: true }).isEnabled()).toBe(true);
    await expect.poll(() => sdk.evaluate((el) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent)).toBe('Needs install');
    // The model picker gives way to the checklist; the rest of the dialog and the draft stay put.
    expect(await win.getByPlaceholder('Search models…').count()).toBe(0);
    expect(await prompt.inputValue()).toBe('Keep this draft');

    await checklist.getByRole('button', { name: 'Use a different installation…', exact: true }).click();
    await win.getByRole('dialog', { name: /^New session/i }).waitFor({ state: 'detached' });
    const row = win.getByRole('group', { name: 'Pi (SDK)', exact: true });
    await row.waitFor({ timeout: 30_000 });
    expect(await row.getByRole('button', { name: 'Advanced', exact: true }).getAttribute('aria-expanded')).toBe('true');
    expect(await row.getByRole('textbox', { name: 'Pi SDK path', exact: true }).inputValue()).toBe(notPi);
    expect(await row.getByText('Needs install', { exact: true }).count()).toBe(1);
    expect(await row.getByRole('button', { name: 'Install Pi SDK 0.87.0', exact: true }).count()).toBe(1);
    expect(await row.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    }), 'the requested row is scrolled into view').toBe(true);
    // Nothing was installed or started: the probe is read-only.
    await expect(fs.access(path.join(userData, 'runtime', 'pi-sdk'))).rejects.toThrow();
    expect(await win.evaluate(() => window.harness.invoke('sessions:list', undefined))).toEqual([]);
  }, 240_000);
});
