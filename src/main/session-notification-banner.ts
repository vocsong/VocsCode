import { PUSH_CHANNELS } from '../shared/ipc';
import { resolveNotificationBanners, type NotificationBannerPayload } from '../shared/notification-banners';
import type { AppSettings } from '../shared/types';

export function deliverSessionNotificationBanner(
  prefs: Pick<AppSettings, 'notificationBanners'>,
  payload: NotificationBannerPayload,
  send: (channel: typeof PUSH_CHANNELS.notificationBanner, payload: NotificationBannerPayload) => void
): void {
  const banners = resolveNotificationBanners(prefs.notificationBanners);
  if (!banners.enabled || (payload.event && !banners.events[payload.event])) return;
  send(PUSH_CHANNELS.notificationBanner, { ...payload, title: payload.title.slice(0, 200), body: payload.body.slice(0, 200) });
}
