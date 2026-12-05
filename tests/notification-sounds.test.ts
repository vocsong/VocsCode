import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { deliverSessionNotificationSound } from '../src/main/session-notification-sound';
import { normalizeSettings, SettingsStore } from '../src/main/settings';
import { PUSH_CHANNELS } from '../src/shared/ipc';
import type { AppSettings } from '../src/shared/types';

const events = { turnCompleted: 'bell', turnFailed: 'pulse', question: 'pop', approval: 'chime' } as const;

it('defaults in-app banners on independently of native banners and tones', () => {
  const prefs = normalizeSettings({ notifications: false });
  expect(prefs.notificationBanners).toEqual({
    enabled: true, events: { turnCompleted: true, turnFailed: true, question: true, approval: true }
  });
});

it('sends the configured session cue even with desktop banners disabled', () => {
  const prefs = normalizeSettings({ notifications: false, notificationSounds: { enabled: true, events } });
  const send = vi.fn();

  expect(prefs.notifications).toBe(false);
  deliverSessionNotificationSound(prefs, 'turnCompleted', send);

  expect(send.mock.calls).toEqual([[PUSH_CHANNELS.notificationSound, 'bell']]);
});

it('does not send a cue when the sound master switch is explicitly Off', () => {
  const prefs = normalizeSettings({ notifications: true, soundOnApproval: true, notificationSounds: { enabled: false, events } });
  const send = vi.fn();

  deliverSessionNotificationSound(prefs, 'approval', send);

  expect(send).not.toHaveBeenCalled();
});

it('does not send a cue when the event is Off even with sounds enabled', () => {
  const prefs = normalizeSettings({ notifications: true, notificationSounds: { enabled: true, events: { ...events, question: 'off' } } });
  const send = vi.fn();

  deliverSessionNotificationSound(prefs, 'question', send);

  expect(send).not.toHaveBeenCalled();
});

it('does not send a cue for a notification without a sound event', () => {
  const prefs = normalizeSettings({ notifications: true, notificationSounds: { enabled: true, events } });
  const send = vi.fn();

  deliverSessionNotificationSound(prefs, undefined, send);

  expect(send).not.toHaveBeenCalled();
});

it('defaults to silent and does not re-enable an explicit mute during legacy migration', () => {
  expect(normalizeSettings(undefined).notificationSounds).toMatchObject({ enabled: false });
  expect(normalizeSettings({ soundOnApproval: true }).notificationSounds).toMatchObject({ enabled: true });
  expect(normalizeSettings({ soundOnApproval: true, notifications: false }).notificationSounds).toMatchObject({ enabled: false });
  expect(normalizeSettings({ soundOnApproval: true, notificationSounds: { enabled: false } } as Partial<AppSettings>).notificationSounds).toMatchObject({ enabled: false });
});

it('normalizes disk data to known cue IDs and persists Off and the other selections through reload', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vocs-sounds-'));
  try {
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({
      notificationSounds: { enabled: true, events: { turnCompleted: 'off', turnFailed: '__proto__', question: 'bell', approval: 'file:///sound.wav', extra: 'pop' } }
    }));
    const store = new SettingsStore(dir);
    const loaded = await store.load();
    const picks = { turnCompleted: 'off', turnFailed: 'pulse', question: 'bell', approval: 'bell' } as const;
    expect(loaded.notificationSounds).toEqual({ enabled: true, events: picks });
    await store.update({ notificationSounds: { enabled: false, events: picks } });
    expect((await new SettingsStore(dir).load()).notificationSounds).toEqual({ enabled: false, events: picks });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
