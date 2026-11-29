import { PUSH_CHANNELS } from '../shared/ipc';
import { resolveNotificationSounds, type NotificationSound, type NotificationSoundEvent } from '../shared/notification-sounds';
import type { AppSettings } from '../shared/types';

/** Send a session cue independently of native banner preferences. */
export function deliverSessionNotificationSound(
  prefs: Pick<AppSettings, 'notificationSounds'>,
  event: NotificationSoundEvent | undefined,
  send: (channel: typeof PUSH_CHANNELS.notificationSound, cue: Exclude<NotificationSound, 'off'>) => void
): void {
  if (!event) return;
  const sounds = resolveNotificationSounds(prefs.notificationSounds);
  const cue = sounds.events[event];
  if (sounds.enabled && cue !== 'off') send(PUSH_CHANNELS.notificationSound, cue);
}
