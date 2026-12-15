import { PUSH_CHANNELS } from '../shared/ipc';
import type { SessionMeta } from '../shared/session-types';
import { isManagedSession, isManagedSessionId } from './managed-session';

export const ordinarySessions = (list: SessionMeta[]): SessionMeta[] => list.filter((session) => !isManagedSession(session));

export function managedAt(get: (id: string) => SessionMeta | undefined, id: unknown): boolean {
  return typeof id === 'string' && (isManagedSessionId(id) || isManagedSession(get(id)));
}

/** The window push sink sees ordinary-session payloads only; managed bot content stays out of it. */
export function createSharedPush(get: (id: string) => SessionMeta | undefined, deliver: (channel: string, payload: unknown) => void) {
  return (channel: string, payload: unknown) => {
    if (channel === PUSH_CHANNELS.botsSessionEvent) return;
    if (channel === PUSH_CHANNELS.sessionsChanged && Array.isArray(payload)) {
      deliver(channel, ordinarySessions(payload as SessionMeta[]));
      return;
    }
    if (payload && typeof payload === 'object' && 'sessionId' in payload && managedAt(get, payload.sessionId)) return;
    deliver(channel, payload);
  };
}

/** An owner history read uses its own path and is intentionally not routed through this selector. */
export function ordinaryTranscript<T>(get: (id: string) => SessionMeta | undefined, read: (id: string) => Promise<T[]>, id: string): Promise<T[]> {
  return managedAt(get, id) ? Promise.resolve([]) : read(id);
}
