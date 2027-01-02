import { DatabaseSync } from 'node:sqlite';
import { computeReply, computeRequest, parseReply, startJob, type ComputeReply, type ComputeRequest } from '../shared/bot-compute';
import { decodeUpdate, type Start } from '../shared/bot-compute-runner';

/** One main-process owner. SQLite CAS also fences a stale writer after reopen. */
export class Snapshot<T> {
  private db: DatabaseSync;
  private revision = 0;
  protected state: T;
  constructor(path: string, name: string, initial: T) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY, name TEXT, revision INTEGER, data TEXT)');
    this.db.prepare('INSERT OR IGNORE INTO snapshot VALUES (1, ?, 0, ?)').run(name, JSON.stringify(initial));
    const row = this.db.prepare('SELECT * FROM snapshot WHERE id=1').get();
    if (!row || row.name !== name) throw Error('Wrong compute store');
    this.revision = Number(row.revision);
    this.state = JSON.parse(String(row.data));
  }
  protected commit(next: T) {
    const result = this.db.prepare('UPDATE snapshot SET revision=revision+1, data=? WHERE id=1 AND revision=?')
      .run(JSON.stringify(next), this.revision);
    if (!result.changes) throw Error('Stale compute writer');
    this.revision++;
    this.state = next;
  }
  close() { if (this.db.isOpen) this.db.close(); }
}

export type ComputeAction = { kind: 'stop' } | { kind: 'answer'; approval: string; allow: boolean } | { kind: 'followUp'; prompt: string };
type Entry = { start: Start; attempted: boolean; receipt?: string; cursor: number; events: ComputeReply[];
  seq?: number; pending?: Extract<ComputeRequest, { seq: number }>; missing?: { first: number; last: number } };
export class ControllerQueue extends Snapshot<Entry[]> {
  constructor(path: string) { super(path, 'controller-v1', []); }
  list() { return structuredClone(this.state); }
  private entry(job: string) {
    const entry = this.list().find(e => e.start.job === job);
    if (!entry) throw Error('Unknown queued job');
    return entry;
  }
  private save(entry: Entry) { this.commit(this.state.map(e => e.start.job === entry.start.job ? entry : e)); }
  enqueue(input: Start) {
    const start = startJob.parse(input);
    if (this.state.some(e => e.start.job === start.job)) throw Error('Duplicate job');
    this.commit([...this.state, { start, attempted: false, cursor: 0, events: [] }]);
  }
  cancel(job: string) {
    if (this.entry(job).attempted) throw Error('Delivery already attempted');
    this.commit(this.state.filter(e => e.start.job !== job));
  }
  retarget(job: string, host: string, grant: string) {
    const entry = this.entry(job);
    if (entry.attempted) throw Error('Delivery already attempted');
    this.save({ ...entry, start: startJob.parse({ ...entry.start, host, grant }) });
  }
  attempt(job: string) {
    const entry = this.entry(job);
    if (entry.receipt) throw Error('Already accepted');
    this.save({ ...entry, attempted: true });
    return structuredClone(entry.start);
  }
  control(job: string, action: ComputeAction) {
    const entry = this.entry(job);
    if (!entry.receipt || entry.pending) throw Error('Reconcile delivery first');
    const { version, host, peer, grant } = entry.start;
    const command = computeRequest.parse({ ...action, version, host, peer, job, grant, seq: (entry.seq ?? 0) + 1 });
    if (!('seq' in command)) throw Error('Invalid control');
    this.save({ ...entry, pending: command });
  }
  applied(host: string, raw: unknown) {
    const entry = this.entry(computeReply.parse(raw).job);
    const reply = parseReply(host, entry.start, raw);
    if (reply.kind !== 'applied' || reply.seq !== entry.pending?.seq) throw Error('Unexpected control receipt');
    entry.seq = reply.seq;
    delete entry.pending;
    this.save(entry);
  }
  reconcile(job: string, after: number, frames: ComputeReply[]) {
    const entry = this.entry(job);
    if (!entry.receipt || entry.cursor !== after || frames.length > 256) throw Error('Stale history');
    for (const raw of frames) {
      const reply = parseReply(entry.start.host, entry.start, raw);
      if (!('cursor' in reply)) throw Error('Unexpected history');
      if (reply.cursor !== entry.cursor + 1) {
        if (entry.cursor !== after || frames.length !== 256 || reply.cursor <= after) throw Error('Incomplete history');
        entry.missing = { first: after + 1, last: reply.cursor - 1 };
        entry.events = [];
      }
      if (reply.kind === 'event') {
        const update = decodeUpdate(reply);
        // A host-side winner consumed the card, not the controller sequence. An ordinary
        // decision might instead be our own lost ACK and must still be replayed exactly.
        if (entry.pending?.kind === 'answer' && update.channel === 'session' && update.value.kind === 'decision' &&
            update.value.byHost && update.value.approval === entry.pending.approval) delete entry.pending;
      }
      entry.events.push(reply);
      entry.cursor = reply.cursor;
    }
    if (frames.length) this.save({ ...entry, events: entry.events.slice(-256) });
  }
  accept(host: string, raw: unknown) {
    const entry = this.entry(computeReply.parse(raw).job);
    const reply = parseReply(host, entry.start, raw);
    if (!entry.attempted) throw Error('Unsent job');
    if (reply.kind === 'accepted') {
      if (entry.receipt && entry.receipt !== reply.receipt) throw Error('Changed receipt');
      entry.receipt = reply.receipt;
    } else if (reply.kind === 'event' || reply.kind === 'approval') {
      if (!entry.receipt) throw Error('Missing receipt');
      if (reply.cursor <= entry.cursor) return false;
      if (reply.cursor !== entry.cursor + 1) throw Error(`Resume after ${entry.cursor}`);
      if (reply.kind === 'event') decodeUpdate(reply);
      entry.cursor = reply.cursor;
      entry.events = [...entry.events, reply].slice(-256);
    } else throw Error('Expected receipt or history');
    this.save(entry);
    return true;
  }
}
