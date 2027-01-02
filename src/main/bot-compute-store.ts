import { DatabaseSync } from 'node:sqlite';
import { computeReply, parseReply, startJob, type ComputeReply } from '../shared/bot-compute';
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

type Entry = { start: Start; attempted: boolean; receipt?: string; cursor: number; events: ComputeReply[] };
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
