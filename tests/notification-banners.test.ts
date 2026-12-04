import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { deliverSessionNotificationBanner } from '../src/main/session-notification-banner';
import { SettingsStore } from '../src/main/settings';
import { resolveNotificationBanners } from '../src/shared/notification-banners';

const events = { turnCompleted: true, turnFailed: true, question: true, approval: true };
const payload = { sessionId: 'session-1', title: 'Build report', body: 'Ready for review' };

it('defaults missing and malformed banner fields on, preserving explicit false', () => {
  for (const raw of [undefined, null, true, [], { events: 'off' }]) {
    expect(resolveNotificationBanners(raw)).toEqual({ enabled: true, events });
  }
  expect(resolveNotificationBanners({ enabled: 'false', events: { question: false, approval: 0, turnFailed: null, extra: false } }))
    .toEqual({ enabled: true, events: { ...events, question: false } });
});

it('sanitizes banner settings from disk and round-trips an update', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vocs-banners-'));
  try {
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({
      notificationBanners: { enabled: false, events: { turnFailed: false, question: 'false', extra: false } }
    }));
    const store = new SettingsStore(dir);
    const choices = { ...events, turnFailed: false };
    expect((await store.load()).notificationBanners).toEqual({ enabled: false, events: choices });
    await store.update({ notificationBanners: { enabled: true, events: choices } });
    expect((await new SettingsStore(dir).load()).notificationBanners).toEqual({ enabled: true, events: choices });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('sends enabled events and clips both text fields', () => {
  const send = vi.fn();
  deliverSessionNotificationBanner({}, { ...payload, title: 'T'.repeat(205), body: 'B'.repeat(205), event: 'turnCompleted' }, send);
  expect(send).toHaveBeenCalledExactlyOnceWith('push:notificationBanner', {
    ...payload, title: 'T'.repeat(200), body: 'B'.repeat(200), event: 'turnCompleted'
  });
});

it('suppresses disabled events and sends eventless notifications only when the master is on', () => {
  const send = vi.fn();
  const switches = { ...events, question: false };
  deliverSessionNotificationBanner({ notificationBanners: { enabled: true, events: switches } }, { ...payload, event: 'question' }, send);
  deliverSessionNotificationBanner({ notificationBanners: { enabled: false, events } }, { ...payload, event: 'turnCompleted' }, send);
  deliverSessionNotificationBanner({ notificationBanners: { enabled: false, events } }, payload, send);
  expect(send).not.toHaveBeenCalled();

  deliverSessionNotificationBanner({ notificationBanners: { enabled: true, events: switches } }, payload, send);
  expect(send).toHaveBeenCalledExactlyOnceWith('push:notificationBanner', payload);
});
