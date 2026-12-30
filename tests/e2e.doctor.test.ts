/**
 * Electron end-to-end for `/doctor`: the app answers it itself and prints its runtime report into the
 * transcript as one multi-line note, so no message reaches the harness. Runs with a fresh userData
 * directory and no provider key — the report is read off the real `app:doctor` handler, which is the
 * half a mocked invoke cannot prove — and asserts the rendered line breaks, which is the half jsdom
 * cannot see. Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { SessionMeta } from '../src/shared/types';
import { decodePng, expectQuietWindow, isolatedEnv, pixelDelta, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

const T = Date.now() - 60_000;

describe.runIf(enabled)('electron e2e: /doctor', () => {
  it('prints one multi-line report in the transcript and sends nothing to the harness', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-doctor-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const session: SessionMeta = {
      id: 's_doctor',
      title: 'Doctor',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'pi', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));

    const packaged = process.env.HARNESS_E2E_EXE;
    const launch = () => electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    app = await launch();
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    const before = decodePng(await win.screenshot());
    await win.click('.composer textarea');
    await win.keyboard.type('/doctor');
    await win.press('.composer textarea', 'Enter');

    // Runtimes are probed for real (a missing CLI is a process spawn), so the note appears as a
    // placeholder first and is replaced once main answers.
    const note = win.locator('.transcript .info-line');
    await expect.poll(() => note.first().innerText(), { timeout: 120_000 }).toContain('Harnesses (');
    const text = await note.first().innerText();
    expect(text).toContain('Vocs Code');
    expect(text).toContain('Providers');
    expect(text).toContain('userData:');
    expect(text).toContain('Settings → About & doctor');
    // Rendered as separate lines: a stale `white-space` rule would collapse the report into one line.
    expect(text).toContain('\n');

    // One note — the placeholder was replaced, not stacked — and the command never became a prompt.
    expect(await note.count()).toBe(1);
    expect(await win.locator('.transcript .msg').count()).toBe(0);
    expect(await win.locator('.composer textarea').inputValue()).toBe('');
    expect(pixelDelta(before, decodePng(await win.screenshot()))).toBeGreaterThan(0.001);
    await expectQuietWindow(app);

    // Trigger a loop report after real observer callbacks without manufacturing site labels.
    await win.addInitScript(() => {
      let remaining = 8;
      window.ResizeObserver = class extends ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super(function (this: ResizeObserver, entries, observer) {
            callback.call(this, entries, observer);
            if (remaining <= 0) return;
            remaining--;
            for (let i = 0; i < 100; i++) window.dispatchEvent(new ErrorEvent('error', {
              message: 'ResizeObserver loop completed with undelivered notifications.', cancelable: true, filename: 'private-canary'
            }));
          });
        }
      };
    });
    await win.reload();
    await win.waitForSelector('.brand');
    await expect(win.evaluate((missing) => window.harness.invoke('fs:readImageExternal', { path: missing }),
      path.join(tmp, 'private-canary.png'))).rejects.toThrow();
    await win.waitForTimeout(5500); // Let the five-second renderer batch reach main before closing.
    await expectQuietWindow(app);
    await app.close();
    app = await launch();
    const reopened = await app.firstWindow();
    await reopened.waitForSelector('.brand');
    await expectQuietWindow(app);
    const history = await fs.readFile(path.join(userData, 'logs', 'incidents.jsonl'), 'utf8');
    expect(history).not.toContain('private-canary');
    const records = history.trim().split('\n').map(line => JSON.parse(line));
    expect(records.some(r => r.counts.resize?.count >= 100)).toBe(true);
    expect(records.some(r => Object.keys(r.observers ?? {}).some(site => site !== 'unknown' && r.observers[site] > 0))).toBe(true);
    expect(records.some(r => r.counts.imageMissing?.count >= 1)).toBe(true);

    // Structured diagnostics NDJSON is written alongside incidents.jsonl and drained on shutdown.
    const diagRaw = await fs.readFile(path.join(userData, 'logs', 'diagnostics.jsonl'), 'utf8');
    expect(diagRaw).not.toContain('private-canary');
    const diagEvents = diagRaw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { subsystem: string; event: string });
    expect(diagEvents.some(e => e.subsystem === 'boot' && e.event === 'boot.start')).toBe(true);
    expect(diagEvents.some(e => e.subsystem === 'boot' && e.event === 'boot.ready')).toBe(true);
    expect(diagEvents.some(e => e.subsystem === 'storage' && e.event === 'store.load')).toBe(true);

    // Settings → About & doctor exposes the Export diagnostics action.
    await reopened.getByRole('button', { name: /Settings/i }).first().click();
    await reopened.getByRole('button', { name: 'About & doctor' }).click();
    const exportBtn = reopened.getByRole('button', { name: 'Export diagnostics' });
    await exportBtn.waitFor({ state: 'visible', timeout: 15_000 });
    expect(await exportBtn.isEnabled()).toBe(true);
    await reopened.getByRole('button', { name: 'Back to workspace' }).click();

    await reopened.click('.composer textarea');
    await reopened.keyboard.type('after restart');
    expect(await reopened.inputValue('.composer textarea')).toBe('after restart');
    await expectQuietWindow(app);
  }, 240_000);
});
