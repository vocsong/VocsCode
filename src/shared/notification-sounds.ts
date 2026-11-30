/** Desktop sound choices are fixed IDs, never paths or URLs. */
export const NOTIFICATION_SOUND_EVENTS = {
  turnCompleted: 'Turn finished',
  turnFailed: 'Turn failed',
  question: 'Question asked',
  approval: 'Approval needed'
} as const;

export const SOUND_CHOICES = {
  off: 'Off', chime: 'Chime', bell: 'Bell', pop: 'Pop', pulse: 'Pulse',
  dew: 'Dew', marimba: 'Marimba', ripple: 'Ripple', beacon: 'Beacon'
} as const;
export type NotificationSoundEvent = keyof typeof NOTIFICATION_SOUND_EVENTS;
export type NotificationSound = keyof typeof SOUND_CHOICES;
export interface NotificationSoundSettings {
  enabled: boolean;
  events: Record<NotificationSoundEvent, NotificationSound>;
}

export function isNotificationSound(value: unknown): value is NotificationSound {
  return typeof value === 'string' && Object.hasOwn(SOUND_CHOICES, value);
}

export function resolveNotificationSounds(raw: unknown, legacySoundOnApproval = false): NotificationSoundSettings {
  const stored = (raw && typeof raw === 'object' ? raw : {}) as { enabled?: unknown; events?: Partial<Record<NotificationSoundEvent, unknown>> };
  const event = (key: NotificationSoundEvent, fallback: NotificationSound) => {
    const choice = stored.events?.[key];
    return isNotificationSound(choice) ? choice : fallback;
  };
  return {
    enabled: stored.enabled === true || (raw === undefined && legacySoundOnApproval === true),
    events: {
      turnCompleted: event('turnCompleted', 'chime'),
      turnFailed: event('turnFailed', 'pulse'),
      question: event('question', 'pop'),
      approval: event('approval', 'bell')
    }
  };
}
