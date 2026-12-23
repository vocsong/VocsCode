import type { SessionListDelta } from '../../../shared/ipc';
import type { SessionMeta } from '../../../shared/types';
import { invoke } from '../api';
import type { Getter, StoreRuntime } from './types';

/** Reuse untouched rows and leave removal, pane and draft reconciliation to setSessions. */
function merge(current: SessionMeta[], { changed, order }: SessionListDelta): SessionMeta[] | undefined {
  if (!order && !changed.length) return current;
  const rows = new Map(current.map((row) => [row.id, row]));
  for (const row of changed) rows.set(row.id, row);
  if (!order) return rows.size === current.length ? [...rows.values()] : undefined;
  const next: SessionMeta[] = [];
  for (const id of order) {
    const row = rows.get(id);
    if (!row) return undefined;
    next.push(row);
  }
  return next;
}

export async function receiveSessionList(rt: StoreRuntime, get: Getter, update: SessionMeta[] | SessionListDelta): Promise<void> {
  if (Array.isArray(update)) {
    rt.sessionPush = { revision: 0 };
    get().setSessions(update);
    return;
  }
  const previous = rt.sessionPush;
  if (previous && previous.revision + 1 === update.revision) {
    if (previous.recovering) {
      // Keep just the last value per ID and last complete ordering. Waiting for a
      // quiet gap to retry the full read could starve under continuous updates.
      for (const row of update.changed) previous.recovering.changed.set(row.id, row);
      if (update.order) previous.recovering.order = update.order;
      previous.revision = update.revision;
      return;
    }
    const rows = merge(get().sessions, update);
    if (rows) {
      rt.sessionPush = { revision: update.revision };
      if (rows !== get().sessions) get().setSessions(rows);
      return;
    }
  }
  // A late subscriber or a missed revision has no safe base. Share the read across a
  // burst; a newer full push or a host reset supersedes it even if it resolves last.
  const recovering: { changed: Map<string, SessionMeta>; order?: string[] } = { changed: new Map() };
  const recovery = { revision: update.revision, recovering };
  rt.sessionPush = recovery;
  try {
    const list = await invoke('sessions:list', undefined);
    if (rt.sessionPush !== recovery) return;
    const { revision } = recovery;
    const rows = merge(list, { revision, changed: [...recovering.changed.values()], order: recovering.order });
    if (rows) rt.sessionPush = { revision };
    get().setSessions(rows ?? list);
  } finally {
    if (rt.sessionPush === recovery) rt.sessionPush = undefined;
  }
}
