import { PUSH_CHANNELS, type SessionListDelta } from '../shared/ipc';
import type { SessionMeta } from '../shared/types';

// SessionManager mutates live metadata (including nested usage and ephemeral PR state).
// Snapshot it by value, except for the bulky command catalogs, replaced wholesale by
// reportHarnessCommands, and the digest, already an immutable string.
function stamp({ harnessCommands, harnessCommandList, knowledgeDigest, ...metadata }: SessionMeta) {
  return { harnessCommands, harnessCommandList, knowledgeDigest, json: JSON.stringify(metadata) };
}

interface SessionListTarget {
  isLoadingMainFrame(): boolean;
  send(channel: typeof PUSH_CHANNELS.sessionsChanged, payload: SessionMeta[] | SessionListDelta): void;
  once(event: 'did-start-loading', listener: () => void): void;
}

type Snapshot = { revision: number; rows: Map<string, ReturnType<typeof stamp>> };
const snapshots = new WeakMap<SessionListTarget, Snapshot>();

/** Only called on the ordinary-session side of the desktop fan-out. No batching: a new
 * session must still reach the renderer before the create reply and subsequent events. */
export function pushSessionList(contents: SessionListTarget, sessions: SessionMeta[]): void {
  const channel = PUSH_CHANNELS.sessionsChanged;
  if (contents.isLoadingMainFrame()) {
    contents.send(channel, sessions);
    return;
  }
  const previous = snapshots.get(contents);
  const rows: Snapshot['rows'] = new Map();
  const changed: SessionMeta[] = [];
  const ids = previous?.rows.keys();
  let reordered = previous?.rows.size !== sessions.length;
  for (const session of sessions) {
    const next = stamp(session);
    const prior = previous?.rows.get(session.id);
    if (!prior || prior.json !== next.json || prior.knowledgeDigest !== next.knowledgeDigest ||
        prior.harnessCommands !== next.harnessCommands || prior.harnessCommandList !== next.harnessCommandList) {
      changed.push(session);
    }
    if (!reordered && ids?.next().value !== session.id) reordered = true;
    rows.set(session.id, next);
  }
  // A malformed index with duplicate IDs cannot be reconstructed by ID. Keep sending
  // snapshots until it is unambiguous, including the first list after repair.
  const unique = rows.size === sessions.length;
  const revision = previous && unique && previous.rows.size ? previous.revision + 1 : 0;
  const delta: SessionListDelta = { revision, changed, ...(reordered ? { order: [...rows.keys()] } : {}) };
  contents.send(channel, revision ? delta : sessions);
  // Only advance after send succeeded. A reload reuses WebContents but not the store.
  if (!previous) contents.once('did-start-loading', () => snapshots.delete(contents));
  snapshots.set(contents, { revision, rows: unique ? rows : new Map() });
}
