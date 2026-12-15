import type { NotificationSoundEvent } from './notification-sounds';

export interface NotificationBannerSettings {
  enabled: boolean;
  events: Record<NotificationSoundEvent, boolean>;
}

export interface NotificationBannerPayload {
  sessionId: string;
  title: string;
  body: string;
  event?: NotificationSoundEvent;
}

export function resolveNotificationBanners(raw: unknown): NotificationBannerSettings {
  const stored = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as {
    enabled?: unknown;
    events?: unknown;
  };
  const rawEvents = stored.events;
  const events = (rawEvents && typeof rawEvents === 'object' && !Array.isArray(rawEvents) ? rawEvents : {}) as Partial<Record<NotificationSoundEvent, unknown>>;
  return {
    enabled: stored.enabled !== false,
    events: {
      turnCompleted: events.turnCompleted !== false,
      turnFailed: events.turnFailed !== false,
      question: events.question !== false,
      approval: events.approval !== false
    }
  };
}
