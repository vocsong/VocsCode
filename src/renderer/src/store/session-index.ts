import type { SessionIndexChange, SessionIndexSnapshot } from '../../../shared/ipc';
import type { SessionMeta } from '../../../shared/types';

/** The desktop subscribes first, then reads a snapshot. Its revision is independent of the
 * transcript sequence: a gap here must not invalidate a transcript page or an approval. */
export type SessionRowTransition = { previous: SessionMeta | undefined; next: SessionMeta };

export class DesktopSessionIndex {
  private revision: number | undefined;
  private pending = new Map<number, SessionIndexChange>();
  private order = new Map<string, number>();
  private positions = new Map<string, number>();

  constructor(
    private readonly current: () => SessionMeta[],
    private readonly apply: (rows: SessionMeta[], removed?: string[], changed?: SessionRowTransition[]) => void
  ) {}

  reset(): void {
    this.revision = undefined;
    this.pending.clear();
    this.order.clear();
    this.positions.clear();
  }

  change(change: SessionIndexChange): void {
    if (this.revision !== undefined && change.revision <= this.revision) return;
    this.pending.set(change.revision, change);
    this.drain();
  }

  get needsSnapshot(): boolean {
    return this.revision === undefined || this.pending.size > 0;
  }

  snapshot(snapshot: SessionIndexSnapshot): void {
    if (this.revision !== undefined && snapshot.revision < this.revision) return;
    const previous = new Map(this.current().map((s) => [s.id, s]));
    this.order = new Map(snapshot.rows.map(({ order, session }) => [session.id, order]));
    this.positions = new Map(snapshot.rows.map(({ session }, i) => [session.id, i]));
    this.revision = snapshot.revision;
    for (const revision of this.pending.keys()) if (revision <= snapshot.revision) this.pending.delete(revision);
    this.apply(snapshot.rows.map(({ session }) => retain(previous.get(session.id), session)));
    this.drain();
  }

  private drain(): void {
    while (this.revision !== undefined) {
      const change = this.pending.get(this.revision + 1);
      if (!change) break;
      this.revision = change.revision;
      this.pending.delete(change.revision);
      const before = this.current();
      let next: SessionMeta[] | undefined;
      const insert: SessionMeta[] = [];
      const changed: SessionRowTransition[] = [];
      for (const { order, session } of change.rows) {
        const position = this.positions.get(session.id);
        const previous = position === undefined ? undefined : before[position];
        if (position === undefined || this.order.get(session.id) !== order) {
          insert.push(session);
          changed.push({ previous, next: session });
        } else if (retain(previous, session) !== previous) {
          (next ??= before.slice())[position] = session;
          changed.push({ previous, next: session });
        }
        this.order.set(session.id, order);
      }
      if (change.removed.length || insert.length) {
        const departing = new Set([...change.removed, ...insert.map(({ id }) => id)]);
        for (const id of change.removed) this.order.delete(id);
        next = (next ?? before).filter(({ id }) => !departing.has(id));
        for (const row of insert) {
          const order = this.order.get(row.id);
          if (order === undefined) continue;
          const position = next.findIndex((other) => (this.order.get(other.id) ?? 0) < order);
          next.splice(position < 0 ? next.length : position, 0, row);
        }
        this.positions = new Map(next.map(({ id }, i) => [id, i]));
      }
      if (next) this.apply(next, change.removed, changed);
    }
  }
}

function retain(previous: SessionMeta | undefined, next: SessionMeta): SessionMeta {
  // Only changed rows (or a full snapshot) cross this comparison. Never compare the rest of the
  // list on a steady-state update. IPC has already cloned the handoff values.
  return previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}
