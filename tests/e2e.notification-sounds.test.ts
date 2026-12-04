/** Settings → Sound tones, in-app banners and local microphone choice in real Electron, without starting a session. */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import type { BrowserWindow } from 'electron';
import { describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { isolatedEnv, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const timeout = 10_000;

const defaults = {
  'Turn finished': 'chime',
  'Turn failed': 'pulse',
  'Question asked': 'pop',
  'Approval needed': 'bell'
};

async function openSoundSettings(win: Page) {
  await win.locator('.sidebar-bottom').getByRole('button', { name: 'Settings', exact: true }).click({ timeout: 60_000 });
  await win.getByRole('heading', { name: 'General', exact: true }).waitFor({ timeout });
  const nav = win.getByRole('navigation', { name: 'Settings sections' });
  // The detached base has the same controls in General. Check geometry there too so this
  // regression fails on the misalignment itself, not only on the moved page.
  const soundNav = nav.getByRole('button', { name: 'Sound', exact: true });
  const dedicated = await soundNav.count() > 0;
  if (dedicated) {
    expect(await win.getByRole('checkbox', { name: /Desktop notifications/ }).count()).toBe(1);
    expect(await win.getByRole('checkbox', { name: 'Notification sounds', exact: true }).count()).toBe(0);
    await soundNav.click();
    await win.getByRole('heading', { name: 'Sound', exact: true }).waitFor({ timeout });
  }
  const master = win.getByRole('checkbox', { name: 'Notification sounds', exact: true });
  await master.waitFor({ timeout });
  return {
    master, dedicated,
    bannerMaster: win.getByRole('checkbox', { name: 'In-app banners', exact: true }),
    bannerSwitch: (event: string) => win.getByRole('checkbox', { name: `Show banner for ${event}`, exact: true }),
    microphone: win.getByRole('combobox', { name: 'Microphone input' }),
    choice: (event: string) => win.getByRole('combobox', { name: event, exact: true }),
    preview: (event: string) => win.getByRole('button', { name: `Preview sound for ${event}`, exact: true })
  };
}

async function observeAudio(win: Page): Promise<() => Promise<number[]>> {
  // Keep the native Web Audio graph intact. Record each note only after its real start succeeds.
  const probe = await win.evaluateHandle(() => {
    const notes: number[] = [];
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...args: Parameters<typeof start>) {
      start.apply(this, args);
      notes.push(this.frequency.value);
    };
    return () => notes;
  });
  return () => probe.evaluate((notes) => notes());
}

describe.runIf(enabled)('notification sounds (e2e)', () => {
  it('previews a selected tone, disables Preview for Off, and keeps choices after restart', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-notification-sounds-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const settingsPath = path.join(userData, 'settings.json');
    let app: ElectronApplication | undefined;
    let win: Page | undefined;
    const launch = async (): Promise<Page> => {
      app = await electron.launch({
        executablePath: require('electron') as string,
        args: [path.join(root, 'out', 'main', 'index.js')],
        env: isolatedEnv(userData),
        timeout: 60_000
      });
      win = await app.firstWindow({ timeout: 60_000 });
      // Silence the test at the Electron output, not inside the Web Audio graph.
      const window = await app.browserWindow(win);
      await window.evaluate((native: BrowserWindow) => native.webContents.setAudioMuted(true));
      await win.evaluate(() => {
        navigator.mediaDevices.enumerateDevices = async () => [
          { kind: 'audioinput', deviceId: 'test-usb', label: 'Fixture USB microphone', groupId: '', toJSON: () => ({}) }
        ];
        navigator.mediaDevices.getUserMedia = async () => { throw new Error('Sound settings must not open the microphone by default'); };
      });
      return win;
    };
    const readSounds = async () => (JSON.parse(await fs.readFile(settingsPath, 'utf8')) as { notificationSounds?: unknown }).notificationSounds;
    const readBanners = async () => (JSON.parse(await fs.readFile(settingsPath, 'utf8')) as { notificationBanners?: unknown }).notificationBanners;
    const bannerEvents = { turnCompleted: true, turnFailed: true, question: false, approval: true };
    const savedEvents = { turnCompleted: 'marimba', turnFailed: 'pulse', question: 'off', approval: 'bell' };

    try {
      await fs.mkdir(userData);
      await fs.mkdir(project);
      await fs.writeFile(settingsPath, seedSettings(project));

      const first = await launch();
      const playedNotes = await observeAudio(first);
      const sounds = await openSoundSettings(first);
      expect(await sounds.master.isChecked()).toBe(false);
      await expect.poll(() => sounds.bannerMaster.isChecked(), { timeout }).toBe(true);
      for (const [event, tone] of Object.entries(defaults)) {
        expect(await sounds.bannerSwitch(event).isChecked(), event).toBe(true);
        expect(await sounds.choice(event).inputValue({ timeout }), event).toBe(tone);
        const select = await sounds.choice(event).boundingBox({ timeout });
        const preview = await sounds.preview(event).boundingBox({ timeout });
        if (!select || !preview) throw new Error(`Missing sound controls for ${event}`);
        const gap = preview.x - (select.x + select.width);
        expect(gap, `${event}: Preview sits next to the select`).toBeGreaterThanOrEqual(0);
        expect(gap, `${event}: Preview sits next to the select`).toBeLessThanOrEqual(12);
        expect(Math.abs(preview.y + preview.height / 2 - select.y - select.height / 2), `${event}: centered vertically`).toBeLessThanOrEqual(1);
      }
      expect(sounds.dedicated).toBe(true);
      expect(await sounds.microphone.inputValue({ timeout })).toBe('');
      await sounds.microphone.selectOption('test-usb', { timeout });

      // Preview is explicit: it can play the selected tone even while automatic sounds are off.
      const finished = sounds.choice('Turn finished');
      const previewFinished = sounds.preview('Turn finished');
      expect(await playedNotes()).toEqual([]);
      await previewFinished.click({ timeout });
      await expect.poll(async () => (await playedNotes()).length, { timeout }).toBeGreaterThan(0);
      const chimeNotes = await playedNotes();

      await sounds.master.press('Space', { timeout });
      await expect.poll(() => sounds.master.isChecked(), { timeout }).toBe(true);
      expect(await finished.locator('option').allTextContents()).toEqual(['Off', 'Chime', 'Bell', 'Pop', 'Pulse', 'Dew', 'Marimba', 'Ripple', 'Beacon']);
      await finished.selectOption({ label: 'Marimba' }, { timeout });
      await expect.poll(readSounds, { timeout }).toEqual({
        enabled: true,
        events: { ...savedEvents, question: 'pop' }
      });
      await expect.poll(() => finished.inputValue(), { timeout }).toBe('marimba');
      expect(await playedNotes()).toEqual(chimeNotes); // Selecting a tone doesn't play it.
      await previewFinished.click({ timeout });
      await expect.poll(async () => (await playedNotes()).length, { timeout }).toBeGreaterThan(chimeNotes.length);
      expect((await playedNotes()).slice(chimeNotes.length)).not.toEqual(chimeNotes);

      const previewQuestion = sounds.preview('Question asked');
      expect(await previewQuestion.isEnabled()).toBe(true);
      await sounds.choice('Question asked').selectOption({ label: 'Off' }, { timeout });
      await expect.poll(readSounds, { timeout }).toEqual({ enabled: true, events: savedEvents });
      await expect.poll(() => previewQuestion.isDisabled(), { timeout }).toBe(true);
      expect(await previewFinished.isEnabled()).toBe(true);

      await expect.poll(() => sounds.master.isEnabled(), { timeout }).toBe(true);
      await sounds.master.press('Space', { timeout });
      await expect.poll(readSounds, { timeout }).toEqual({ enabled: false, events: savedEvents });
      await expect.poll(() => sounds.master.isChecked(), { timeout }).toBe(false);
      await sounds.bannerSwitch('Question asked').press('Space', { timeout });
      await expect.poll(readBanners, { timeout }).toEqual({ enabled: true, events: bannerEvents });
      await expect.poll(() => sounds.bannerSwitch('Question asked').isChecked(), { timeout }).toBe(false);
      await sounds.bannerMaster.press('Space', { timeout });
      await expect.poll(readBanners, { timeout }).toEqual({ enabled: false, events: bannerEvents });
      await expect.poll(() => sounds.bannerSwitch('Question asked').isDisabled(), { timeout }).toBe(true);
      expect(await readSounds()).toEqual({ enabled: false, events: savedEvents });
      // Close the process, not just the renderer, and relaunch with the same isolated profile.
      await app?.close();
      app = undefined;
      win = undefined;
      const second = await launch();
      await second.locator('.brand').waitFor({ timeout });
      const autoNotes = await observeAudio(second);
      // Quiet E2E profiles suppress automatic host notifications. Exercise the real desktop
      // push and playback before any gesture, without raising an OS banner or playing aloud.
      const nativeWindow = await app!.browserWindow(second);
      await nativeWindow.evaluate((native: BrowserWindow) => native.webContents.send('push:notificationSound', 'bell'));
      await expect.poll(autoNotes, { timeout }).toEqual([880, 1760]);
      await second.getByRole('heading', { name: 'Welcome to Vocs Code' }).click({ timeout });
      expect(await second.evaluate(() => document.activeElement === document.body), 'clicking Welcome text leaves focus on the body').toBe(true);
      await nativeWindow.evaluate((native: BrowserWindow) => native.webContents.send('push:notificationBanner', {
        sessionId: 'fixture-session', title: 'Fixture session', body: 'Approval is needed', event: 'approval'
      }));
      const card = second.locator('.notification-banner').filter({ hasText: 'Approval is needed' });
      const banner = card.getByRole('button', { name: /Fixture session.*Approval is needed/ });
      await banner.waitFor({ timeout });
      const position = await card.evaluate((element) => {
        const { bottom, right } = element.getBoundingClientRect();
        return { bottom: window.innerHeight - bottom, right: window.innerWidth - right };
      });
      expect(position.bottom).toBeCloseTo(16, 0);
      expect(position.right).toBeCloseTo(16, 0);
      const shots = path.join(root, 'tests', 'artifacts');
      await fs.mkdir(shots, { recursive: true });
      await second.screenshot({ path: path.join(shots, 'notification-banner.png'), timeout: 5_000 });
      await card.getByRole('button', { name: 'Dismiss notification' }).click({ timeout });
      await banner.waitFor({ state: 'detached', timeout });

      const restarted = await openSoundSettings(second);
      expect(await restarted.master.isChecked()).toBe(false);
      expect(await restarted.bannerMaster.isChecked()).toBe(false);
      expect(await restarted.bannerSwitch('Question asked').isChecked()).toBe(false);
      for (const event of Object.keys(defaults)) expect(await restarted.bannerSwitch(event).isDisabled(), event).toBe(true);
      expect(await restarted.bannerSwitch('Approval needed').isChecked()).toBe(true);
      for (const [event, tone] of Object.entries({ ...defaults, 'Turn finished': 'marimba', 'Question asked': 'off' })) {
        expect(await restarted.choice(event).inputValue({ timeout }), event).toBe(tone);
      }
      await restarted.microphone.getByRole('option', { name: 'Fixture USB microphone' }).waitFor({ state: 'attached', timeout });
      expect(await restarted.microphone.inputValue()).toBe('test-usb');
      expect(await restarted.preview('Question asked').isDisabled()).toBe(true);
      expect(await restarted.preview('Turn finished').isEnabled()).toBe(true);

      await second.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Appearance', exact: true }).click({ timeout });
      await second.getByRole('group', { name: 'Interface', exact: true }).getByRole('button', { name: 'Zen interface', exact: true }).click({ timeout });
      await second.locator('html[data-ui="zen"]').waitFor({ state: 'attached', timeout });
      await nativeWindow.evaluate((native: BrowserWindow) => native.webContents.send('push:notificationBanner', {
        sessionId: 'fixture-session', title: 'Fixture session', body: 'Approval is needed in Zen', event: 'approval'
      }));
      const zenBanner = second.locator('.notification-banner').filter({ hasText: 'Approval is needed in Zen' });
      const zenPosition = await zenBanner.evaluate((card) => {
        const { right, bottom } = card.getBoundingClientRect();
        return { right: window.innerWidth - right, bottom: window.innerHeight - bottom };
      }, undefined, { timeout });
      expect(zenPosition.right, 'Zen banner right inset').toBeGreaterThanOrEqual(0);
      expect(zenPosition.right, 'Zen banner right inset').toBeLessThanOrEqual(32);
      expect(zenPosition.bottom, 'Zen banner bottom inset').toBeGreaterThanOrEqual(0);
      expect(zenPosition.bottom, 'Zen banner bottom inset').toBeLessThanOrEqual(32);
      await second.screenshot({ path: path.join(shots, 'notification-banner-zen.png'), timeout: 5_000 });
    } catch (error) {
      if (win) {
        const shots = path.join(root, 'tests', 'artifacts');
        await fs.mkdir(shots, { recursive: true });
        await win.screenshot({ path: path.join(shots, 'e2e-fail-notification-sounds.png'), timeout: 5_000 }).catch(() => undefined);
      }
      throw error;
    } finally {
      await app?.close().catch(() => undefined);
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, 180_000);
});
