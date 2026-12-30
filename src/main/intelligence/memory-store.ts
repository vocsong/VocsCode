/**
 * The memory ledger: typed, scoped, stateful records in one app-owned SQLite file
 * (`<userData>/intelligence/memory.db`), with an FTS5 index kept in step by triggers,
 * executed off Electron's UI thread via the shared Node `worker_threads` SQLite worker.
 *
 * Three properties are enforced in SQL inside the worker rather than by callers:
 *
 *   scope before search   every read takes a `MemoryVisibility` and turns it into the WHERE clause,
 *                         so a row outside the caller's project, branch, session and granted
 *                         collections is never fetched, let alone filtered afterwards.
 *   forget means gone     deletes the record and its FTS entries in one transaction, leaving a
 *                         tombstone hash so the same statement is not re-captured. Secure delete
 *                         reduces remnants in the ledger; it does not erase backups or transcripts.
 *   state is checked      transitions go through the shared state machine, and every change of
 *                         state or scope leaves an audit row that never contains the content.
 *
 * Failure contract:
 *   - Without `node:sqlite`, `init()` marks the ledger unavailable so callers degrade to wiki + history.
 *   - Once opened, writes and mutations are **fail-closed**: worker crashes, timeouts, or degradation
 *     reject with `SqliteWorkerError` rather than silently dropping writes or tombstones.
 *
 * No Electron imports.
 */
import path from 'node:path';
import type {
  EvidenceSource,
  IntelligenceAuditEntry,
  MemoryRecord,
  MemoryRecordInput,
  MemoryState,
  MemoryVerification
} from '../../shared/intelligence';
import { errorMessage } from '../util/async';
import { SqliteWorkerHost } from '../sqlite/host';
import {
  LOCAL_LEARNING_ORIGIN,
  SqliteWorkerError,
  isSqliteWorkerError,
  memoryMatchQuery,
  memoryTombstoneKey,
  type MemoryFilter,
  type MemorySearchHit,
  type MemoryVisibility,
  type ScopeAddress
} from '../sqlite/protocol';

export {
  LOCAL_LEARNING_ORIGIN,
  memoryMatchQuery,
  memoryTombstoneKey,
  type MemoryFilter,
  type MemorySearchHit,
  type MemoryVisibility
};

export interface MemoryStoreDeps {
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  now?: () => number;
  /** Shared main-process SQLite worker host; when omitted, MemoryStore manages its own worker. */
  worker?: SqliteWorkerHost;
}

export class MemoryStore {
  private host: SqliteWorkerHost | null = null;
  private ownsWorker = false;
  private opened = false;
  private failure: string | null = null;
  readonly file: string;

  constructor(
    dir: string,
    private readonly deps: MemoryStoreDeps
  ) {
    this.file = path.join(dir, 'memory.db');
  }

  get available(): boolean {
    return this.opened && this.host !== null && !this.host.degraded && this.host.state !== 'closed';
  }

  /** Why the ledger is unavailable, for the panel; null while it is open. */
  get reason(): string | null {
    if (this.available) return null;
    if (this.host?.degraded) return 'The SQLite worker is degraded after repeated crashes.';
    return this.failure ?? 'The memory ledger has not been opened.';
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async init(): Promise<void> {
    if (this.available) return;
    const host = this.deps.worker ?? new SqliteWorkerHost({ log: this.deps.log });
    const owns = !this.deps.worker;
    this.host = host;
    this.ownsWorker = owns;

    try {
      await host.call('memory.open', { dbPath: this.file }, 'write');
      this.opened = true;
      this.failure = null;
    } catch (e) {
      this.opened = false;
      if (isSqliteWorkerError(e) && e.code === 'SQLITE_UNAVAILABLE') {
        this.failure = 'node:sqlite is unavailable in this runtime.';
        this.deps.log('warn', `intelligence: ${this.failure} Memory records are disabled.`);
      } else {
        this.failure = `The memory ledger could not be opened: ${errorMessage(e)}`;
        this.deps.log('warn', `intelligence: ${this.failure}`);
      }
      if (owns) {
        await host.close().catch((err) => {
          this.deps.log('debug', `intelligence: memory worker cleanup failed: ${errorMessage(err)}`);
        });
        this.host = null;
        this.ownsWorker = false;
      }
    }
  }

  async close(): Promise<void> {
    const host = this.host;
    const owns = this.ownsWorker;
    this.opened = false;
    if (host && !host.degraded && host.state !== 'closing' && host.state !== 'closed') {
      try {
        await host.call('memory.close', { dbPath: this.file }, 'write');
      } catch (e) {
        if (!isSqliteWorkerError(e) || (e.code !== 'SHUTDOWN' && e.code !== 'WORKER_CRASHED')) {
          this.deps.log('debug', `intelligence: memory ledger close error: ${errorMessage(e)}`);
        }
      }
    }
    if (owns && host) {
      await host.close();
      this.host = null;
      this.ownsWorker = false;
    }
  }

  private requireHost(): SqliteWorkerHost {
    if (!this.host || !this.opened) {
      throw new SqliteWorkerError('SQLITE_UNAVAILABLE', this.reason ?? 'The memory ledger is unavailable.');
    }
    if (this.host.degraded) {
      throw new SqliteWorkerError('WORKER_CRASHED', this.reason ?? 'The SQLite worker is degraded.');
    }
    if (this.host.state === 'closing' || this.host.state === 'closed') {
      throw new SqliteWorkerError('SHUTDOWN', 'The memory ledger is closed.');
    }
    return this.host;
  }

  /* ------------------------------------------------------------------ */
  /* Reading (interactive lane)                                         */
  /* ------------------------------------------------------------------ */

  /** One record by id, only if the caller may see it. */
  get(id: string, visibility: MemoryVisibility): Promise<MemoryRecord | null> {
    const host = this.requireHost();
    return host.call('memory.get', { dbPath: this.file, id, visibility, nowMs: this.now() }, 'interactive');
  }

  /** One record by id with no visibility check — for the app's own panel and maintenance only. */
  getAny(id: string): Promise<MemoryRecord | null> {
    const host = this.requireHost();
    return host.call('memory.getAny', { dbPath: this.file, id, nowMs: this.now() }, 'interactive');
  }

  list(visibility: MemoryVisibility, filter: MemoryFilter = {}): Promise<MemoryRecord[]> {
    const host = this.requireHost();
    return host.call('memory.list', { dbPath: this.file, visibility, filter, nowMs: this.now() }, 'interactive');
  }

  /**
   * Full-text recall inside the caller's visibility. Every term must match first; when nothing
   * does, any term may, and those hits are marked partial so the caller can say so.
   */
  search(visibility: MemoryVisibility, terms: string[], filter: MemoryFilter = {}): Promise<MemorySearchHit[]> {
    const host = this.requireHost();
    return host.call('memory.search', { dbPath: this.file, visibility, terms, filter, nowMs: this.now() }, 'interactive');
  }

  /** Records a session produced, across scopes — used when that session is deleted. */
  forSession(sessionId: string): Promise<MemoryRecord[]> {
    const host = this.requireHost();
    return host.call('memory.forSession', { dbPath: this.file, sessionId, nowMs: this.now() }, 'interactive');
  }

  /** Promoted copies of a record, in whatever scope they were promoted to. */
  derivedFrom(recordId: string): Promise<MemoryRecord[]> {
    const host = this.requireHost();
    return host.call('memory.derivedFrom', { dbPath: this.file, recordId, nowMs: this.now() }, 'interactive');
  }

  count(visibility: MemoryVisibility): Promise<number> {
    const host = this.requireHost();
    return host.call('memory.count', { dbPath: this.file, visibility }, 'interactive');
  }

  isTombstoned(projectId: string | null, text: string, address: ScopeAddress = {}): Promise<boolean> {
    const host = this.requireHost();
    return host.call('memory.isTombstoned', { dbPath: this.file, projectId, text, address }, 'interactive');
  }

  /* ------------------------------------------------------------------ */
  /* Writing (write lane, strictly fail-closed)                         */
  /* ------------------------------------------------------------------ */

  /** Store at most one local observation per user input, even after restart or Forget. */
  captureLocalTurn(
    projectId: string,
    sessionId: string,
    inputId: string,
    input: { kind: 'lesson' | 'episode'; title: string; text: string; branch?: string; sources: EvidenceSource[] }
  ): Promise<MemoryRecord | null> {
    const host = this.requireHost();
    return host.call(
      'memory.captureLocalTurn',
      { dbPath: this.file, projectId, sessionId, inputId, input, nowMs: this.now() },
      'write'
    );
  }

  async dropLocalTurnReceipts(sessionId: string): Promise<void> {
    const host = this.requireHost();
    await host.call('memory.dropLocalTurnReceipts', { dbPath: this.file, sessionId }, 'write');
  }

  /**
   * Stores a record. Returns null when the same text was forgotten or rejected before: a tombstone
   * refuses the capture rather than letting a job refile it every session. The same statement in
   * the same scope updates the existing record's evidence instead of creating a twin.
   */
  create(projectId: string | null, input: MemoryRecordInput, origin: string): Promise<MemoryRecord | null> {
    const host = this.requireHost();
    return host.call('memory.create', { dbPath: this.file, projectId, input, origin, nowMs: this.now() }, 'write');
  }

  /** Edits the user-correctable fields of a record; state and scope change only through their own methods. */
  update(
    id: string,
    patch: { title?: string; text?: string; sources?: EvidenceSource[]; expiresAt?: string | null; confidence?: MemoryRecord['confidence'] },
    actor: string
  ): Promise<MemoryRecord | null> {
    const host = this.requireHost();
    return host.call('memory.update', { dbPath: this.file, id, patch, actor, nowMs: this.now() }, 'write');
  }

  /** Moves a record through the state machine; throws with the reason when the move is not allowed. */
  transition(
    id: string,
    to: MemoryState,
    actor: 'human' | 'agent',
    opts: { verification?: MemoryVerification; supersededBy?: string; by?: string } = {}
  ): Promise<MemoryRecord> {
    const host = this.requireHost();
    return host.call('memory.transition', { dbPath: this.file, id, to, actor, opts, nowMs: this.now() }, 'write');
  }

  /**
   * Deletes a record for good and tombstones its text, so the same statement cannot be re-captured.
   * True only when a row was actually removed.
   */
  async forget(id: string, actor: string): Promise<boolean> {
    return (await this.forgetWithDerived(id, actor)).forgotten;
  }

  forgetWithDerived(id: string, actor: string): Promise<{ forgotten: boolean; derived: number }> {
    const host = this.requireHost();
    return host.call('memory.forgetWithDerived', { dbPath: this.file, id, actor, nowMs: this.now() }, 'write');
  }

  /** A rejected/deleted wiki page no longer backs any live shared snapshot. */
  async retireWikiPromotions(projectId: string, pageId: string): Promise<void> {
    const host = this.requireHost();
    await host.call('memory.retireWikiPromotions', { dbPath: this.file, projectId, pageId, nowMs: this.now() }, 'write');
  }

  /** Removes rows without a tombstone: the cleanup for a deleted session's unverified leftovers. */
  purge(ids: string[], actor: string, reason: string): Promise<number> {
    const host = this.requireHost();
    return host.call('memory.purge', { dbPath: this.file, ids, actor, reason, nowMs: this.now() }, 'write');
  }

  /** Records carried in an export bundle; ids are kept, an existing id is left untouched. */
  importRecords(projectId: string, records: MemoryRecord[], actor: string): Promise<{ imported: number; skipped: number }> {
    const host = this.requireHost();
    return host.call('memory.importRecords', { dbPath: this.file, projectId, records, actor, nowMs: this.now() }, 'write');
  }

  /** Drops every record of a deleted collection: nothing may keep serving a scope that is gone. */
  removeCollection(collectionId: string, actor: string): Promise<number> {
    const host = this.requireHost();
    return host.call('memory.removeCollection', { dbPath: this.file, collectionId, actor, nowMs: this.now() }, 'write');
  }

  /* ------------------------------------------------------------------ */
  /* Audit                                                              */
  /* ------------------------------------------------------------------ */

  /** Who changed authority or scope, and when — never what the record said. */
  async audit(entry: Omit<IntelligenceAuditEntry, 'at'>): Promise<void> {
    if (!this.available || !this.host) return;
    try {
      await this.host.call('memory.audit', { dbPath: this.file, entry, nowMs: this.now() }, 'write');
    } catch (e) {
      this.deps.log('debug', `intelligence: audit write failed: ${errorMessage(e)}`);
    }
  }

  async auditTrail(projectId: string, limit = 40): Promise<IntelligenceAuditEntry[]> {
    if (!this.available || !this.host) return [];
    return this.host.call('memory.auditTrail', { dbPath: this.file, projectId, limit }, 'interactive');
  }
}
