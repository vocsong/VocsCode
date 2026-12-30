/** Deep session search: an FTS5 index (node:sqlite in the shared SQLite worker) over transcript
 *  items and session meta.
 *
 * The index is derived state: `sessions/<id>/transcript.jsonl` stays the source of truth, and
 * deleting search.db just triggers a rebuild on the next boot. Text per transcript item is
 * extracted (user/assistant text, tool name/summary/output, info lines); titles, status labels,
 * project roots and goal objectives go into a second, title-boosted tier.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { SearchFilters, SearchResponse, SearchResult, SessionMeta, TranscriptItem } from '../shared/types';
import { SqliteWorkerHost } from './sqlite/host';
import {
  isSqliteWorkerError,
  type SearchIndexedItem,
  type SearchMetaRow,
  type SqlitePriority
} from './sqlite/protocol';

/** Per-item text cap for prose items (user/assistant/info). */
const MAX_ITEM_TEXT = 50_000;
/** Tighter FTS5 cap for tool outputs so huge command/file dumps do not bloat search.db. */
export const MAX_TOOL_OUTPUT_SEARCH_CHARS = 8_000;
/** Debounce for incremental transcript appends before they hit the index. */
const FLUSH_MS = 400;

export interface SearchStore {
  list(): SessionMeta[];
  get(id: string): SessionMeta | undefined;
  readTranscript(id: string): Promise<TranscriptItem[]>;
  sessionDir(id: string): string;
  transcriptWritePending(id: string): boolean;
}

export interface SearchIndexDeps {
  store: SearchStore;
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** Shared main-process SQLite worker host; when omitted, SearchIndex manages its own worker. */
  worker?: SqliteWorkerHost;
}

function capToolOutputForSearch(output: string | undefined): string | undefined {
  if (!output || output.length <= MAX_TOOL_OUTPUT_SEARCH_CHARS) return output;
  const half = Math.floor(MAX_TOOL_OUTPUT_SEARCH_CHARS / 2);
  return `${output.slice(0, half)}\n${output.slice(output.length - half)}`;
}

/**
 * Builds the searchable text for one transcript item. Kinds that never carry user-meaningful
 * prose (turn footers, approval cards, plan state) are skipped.
 */
export function itemText(item: TranscriptItem): { kind: SearchResult['kind']; text: string } | null {
  switch (item.kind) {
    case 'user':
      return { kind: 'user', text: item.text };
    case 'assistant':
      return { kind: 'assistant', text: item.text };
    case 'tool':
      return { kind: 'tool', text: [item.name, item.title, item.summary, capToolOutputForSearch(item.output)].filter((t): t is string => !!t).join('\n') };
    case 'info':
      return { kind: 'info', text: item.text };
    default:
      return null;
  }
}

/**
 * Turns free user input into a safe FTS5 MATCH expression: every term is quoted (so FTS syntax
 * characters cannot inject operators or throw), joined implicitly with AND. A trailing `*` on a
 * term becomes a prefix search.
 */
export function ftsQuery(q: string): string | null {
  const terms = q.trim().split(/\s+/).slice(0, 12);
  const out: string[] = [];
  for (const term of terms) {
    const prefix = term.endsWith('*');
    const core = prefix ? term.slice(0, -1) : term;
    if (!core) continue;
    out.push(`"${core.replace(/"/g, '""')}"${prefix ? '*' : ''}`);
    if (out.length >= 8) break;
  }
  return out.length ? out.join(' ') : null;
}

function toIndexedItems(items: Iterable<TranscriptItem>): SearchIndexedItem[] {
  const out: SearchIndexedItem[] = [];
  for (const item of items) {
    const t = itemText(item);
    if (t) {
      out.push({ itemId: item.id, kind: t.kind, ts: item.ts, text: t.text.slice(0, MAX_ITEM_TEXT) });
    }
  }
  return out;
}

function metaRowFor(s: SessionMeta): SearchMetaRow {
  return {
    sessionId: s.id,
    title: s.title,
    goal: s.goal?.objective ?? '',
    context: s.statusLabel ? `${s.statusLabel}\n${s.config.projectRoot}` : s.config.projectRoot
  };
}

type TranscriptCoverage = {
  validated: boolean;
  version: number;
  loading?: boolean;
  /** Latest appends received while the disk snapshot is in flight. */
  replay?: Map<string, TranscriptItem>;
};

export class SearchIndex {
  readonly dbPath: string;
  private host: SqliteWorkerHost | null = null;
  private ownsWorker = false;
  private opened = false;
  private generation = 0;
  /** Queued item upserts per session, drained on a debounce. */
  private pending = new Map<string, Map<string, TranscriptItem>>();
  /** Rewrites and removals invalidate the identity held by in-flight reads and stats. */
  private coverage = new Map<string, TranscriptCoverage>();
  /** Sessions whose transcript changed wholesale (rewrite/clear); re-synced from disk. */
  private resync = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  /** Last synced metadata per session, so unchanged pushes execute zero SQL statements. */
  private metaCache = new Map<string, { title: string; goal: string; context: string }>();
  /** Foreground mutation promises (syncMeta/dropSession/resync/flush) awaited by reads & close. */
  private inFlightMutations = new Set<Promise<unknown>>();
  /** Async coverage stamp updates awaited by close() so warm restarts don't miss them. */
  private inFlightCoverage = new Set<Promise<unknown>>();

  constructor(
    private readonly userData: string,
    private readonly deps: SearchIndexDeps
  ) {
    this.dbPath = path.join(this.userData, 'search.db');
  }

  get available(): boolean {
    return this.opened && this.host !== null && !this.host.degraded && this.host.state !== 'closed';
  }

  /** Opens the database in the SQLite worker and kicks off non-blocking background backfill. */
  async init(): Promise<void> {
    if (this.available) return;
    const host = this.deps.worker ?? new SqliteWorkerHost({ log: this.deps.log });
    const owns = !this.deps.worker;
    this.host = host;
    this.ownsWorker = owns;

    try {
      const initialMeta = this.collectInitialMeta(this.deps.store.list());
      const opened = await host.call('search.open', { dbPath: this.dbPath, initialMeta }, 'write');
      this.metaCache.clear();
      for (const row of opened.existingMeta) {
        this.metaCache.set(row.sessionId, { title: row.title, goal: row.goal, context: row.context });
      }
      this.opened = true;
      this.generation++;
    } catch (e) {
      this.opened = false;
      this.metaCache.clear();
      if (isSqliteWorkerError(e) && e.code === 'SQLITE_UNAVAILABLE') {
        this.deps.log('warn', 'node:sqlite unavailable; deep session search is disabled');
      } else {
        this.deps.log('warn', `search index failed to open: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (owns) {
        await host.close().catch((err) => {
          this.deps.log('debug', `search worker cleanup after failed init: ${err instanceof Error ? err.message : String(err)}`);
        });
        this.host = null;
        this.ownsWorker = false;
      }
      return;
    }

    // Backfill runs in the background; the window must not wait on a first-run full scan.
    const gen = this.generation;
    void this.backfill(gen);
  }

  async close(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const host = this.host;
    const owns = this.ownsWorker;
    if (this.opened && host && !host.degraded && host.state !== 'closing' && host.state !== 'closed') {
      await this.flushNow();
      await this.drainMutations();
      await this.drainCoverage();
    }
    this.opened = false;
    this.generation++;
    this.pending.clear();
    this.coverage.clear();
    this.resync.clear();
    this.metaCache.clear();
    if (host && !host.degraded && host.state !== 'closing' && host.state !== 'closed') {
      try {
        await host.call('search.close', { dbPath: this.dbPath }, 'write');
      } catch (e) {
        if (!isSqliteWorkerError(e) || (e.code !== 'SHUTDOWN' && e.code !== 'WORKER_CRASHED')) {
          this.deps.log('debug', `search index close error: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    if (owns && host) {
      await host.close();
      this.host = null;
      this.ownsWorker = false;
    }
  }

  // -- incremental updates -------------------------------------------------

  /** Queues one transcript item (last write wins per item id); drained on a debounce. */
  indexItem(sessionId: string, item: TranscriptItem): void {
    if (!this.available) return;
    let coverage = this.coverage.get(sessionId);
    if (!coverage) {
      // Existing transcripts are registered before startup backfill yields. A new session has
      // no older items to validate; imports and forks explicitly enter via resyncSession.
      coverage = { validated: !this.resync.has(sessionId), version: 0 };
      this.coverage.set(sessionId, coverage);
    }
    coverage.version++;
    if (!itemText(item)) return;
    let byId = this.pending.get(sessionId);
    if (!byId) {
      byId = new Map();
      this.pending.set(sessionId, byId);
    }
    byId.set(item.id, item);
    coverage.replay?.set(item.id, item);
    this.scheduleFlush();
  }

  /** A transcript was rewritten (clear, fork); re-sync that session from disk after a beat. */
  resyncSession(sessionId: string): void {
    if (!this.available) return;
    const host = this.host;
    if (!host) return;
    this.pending.delete(sessionId);
    this.coverage.delete(sessionId);
    this.resync.add(sessionId);
    void this.trackMutation(
      host.call('search.deleteFileCoverage', { dbPath: this.dbPath, sessionId }, 'write').catch((e) => {
        this.deps.log('warn', `search coverage clear failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      })
    );
    this.scheduleFlush();
  }

  /** Session deleted: drop everything indexed for it. */
  dropSession(sessionId: string): Promise<void> {
    if (!this.available) return Promise.resolve();
    const host = this.host;
    if (!host) return Promise.resolve();
    this.pending.delete(sessionId);
    this.coverage.delete(sessionId);
    this.resync.delete(sessionId);
    this.metaCache.delete(sessionId);
    return this.trackMutation(
      host
        .call('search.dropSession', { dbPath: this.dbPath, sessionId }, 'write')
        .then(() => undefined)
        .catch((e) => {
          this.deps.log('warn', `search dropSession failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
        })
    );
  }

  /** Keeps the meta tier in sync with the current session list (called on every pushSessions). */
  syncMeta(list: SessionMeta[]): Promise<void> {
    if (!this.available) return Promise.resolve();
    const host = this.host;
    if (!host) return Promise.resolve();
    const alive = new Set<string>();
    const toUpsert: SearchMetaRow[] = [];
    for (const s of list) {
      alive.add(s.id);
      const row = metaRowFor(s);
      const cached = this.metaCache.get(s.id);
      if (cached && cached.title === row.title && cached.goal === row.goal && cached.context === row.context) continue;
      toUpsert.push(row);
    }
    const toDelete: string[] = [];
    for (const id of this.metaCache.keys()) {
      if (!alive.has(id)) toDelete.push(id);
    }
    if (!toUpsert.length && !toDelete.length) {
      return this.drainMutations();
    }
    for (const row of toUpsert) {
      this.metaCache.set(row.sessionId, { title: row.title, goal: row.goal, context: row.context });
    }
    for (const id of toDelete) {
      this.metaCache.delete(id);
    }
    return this.trackMutation(
      host
        .call('search.syncMeta', { dbPath: this.dbPath, upsert: toUpsert, removeIds: toDelete }, 'write')
        .then(() => undefined)
        .catch((e) => {
          // Invalidate affected cache entries so the next push retries them if the worker recovers.
          for (const row of toUpsert) this.metaCache.delete(row.sessionId);
          this.deps.log('warn', `search syncMeta failed: ${e instanceof Error ? e.message : String(e)}`);
        })
    );
  }

  // -- querying ------------------------------------------------------------

  async search({ q, filters, limit }: { q: string; filters?: SearchFilters; limit?: number }): Promise<SearchResponse> {
    if (!this.available) return { available: false, results: [] };
    const host = this.host;
    if (!host) return { available: false, results: [] };
    const match = ftsQuery(q ?? '');
    if (!match) return { available: true, results: [] };
    const cap = Math.min(Math.max(0, Math.trunc(limit ?? 60) || 0), 200);
    const ids = [...this.sessionScope(filters)];
    if (!ids.length || cap === 0) return { available: true, results: [] };
    const category = filters?.category ?? 'all';

    await this.drainMutations();
    if (!this.available) return { available: false, results: [] };

    try {
      const { metaRows, bodyRows } = await host.call(
        'search.query',
        { dbPath: this.dbPath, match, sessionIds: ids, category, limit: cap },
        'interactive'
      );
      const results: SearchResult[] = [];
      for (const r of metaRows) {
        const s = this.deps.store.get(r.sessionId);
        results.push({ sessionId: r.sessionId, kind: 'meta', ts: s?.updatedAt ?? 0, snippet: r.snip });
      }
      for (const r of bodyRows) {
        results.push({ sessionId: r.sessionId, itemId: r.itemId, kind: r.kind, ts: r.ts, snippet: r.snip });
      }
      return { available: true, results };
    } catch (e) {
      if (isSqliteWorkerError(e) && (e.code === 'SQLITE_UNAVAILABLE' || e.code === 'WORKER_CRASHED' || e.code === 'WORKER_TIMEOUT' || e.code === 'SHUTDOWN')) {
        this.deps.log('warn', `search degraded: ${e.message}`);
        return { available: false, results: [] };
      }
      this.deps.log('warn', `search query failed: ${e instanceof Error ? e.message : String(e)}`);
      return { available: true, results: [] };
    }
  }

  /**
   * Transcript recall for the intelligence core: body rows only, restricted in SQL to the session
   * ids the caller already resolved as in scope, so a row from another project is never read.
   * Every term must match first; unless `strict`, a natural-language question nothing holds in full
   * falls back to any term, and those hits are flagged partial.
   */
  async recall({
    q,
    sessionIds,
    limit,
    strict
  }: {
    q: string;
    sessionIds: string[];
    limit?: number;
    strict?: boolean;
  }): Promise<{ available: boolean; partial: boolean; results: SearchResult[] }> {
    if (!this.available) return { available: false, partial: false, results: [] };
    const host = this.host;
    if (!host) return { available: false, partial: false, results: [] };
    const ids = [...new Set(sessionIds)].slice(0, 2000);
    const terms = (q ?? '')
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((t) => t.length > 1)
      .slice(0, 8);
    if (!ids.length || !terms.length) return { available: true, partial: false, results: [] };
    const cap = Math.min(Math.max(limit ?? 6, 1), 40);

    await this.drainMutations();
    if (!this.available) return { available: false, partial: false, results: [] };

    try {
      const res = await host.call(
        'search.recall',
        { dbPath: this.dbPath, terms, sessionIds: ids, limit: cap, strict: strict === true },
        'interactive'
      );
      return { available: true, partial: res.partial, results: res.results };
    } catch (e) {
      if (isSqliteWorkerError(e) && (e.code === 'SQLITE_UNAVAILABLE' || e.code === 'WORKER_CRASHED' || e.code === 'WORKER_TIMEOUT' || e.code === 'SHUTDOWN')) {
        this.deps.log('warn', `search recall degraded: ${e.message}`);
        return { available: false, partial: false, results: [] };
      }
      this.deps.log('warn', `search recall failed: ${e instanceof Error ? e.message : String(e)}`);
      return { available: true, partial: false, results: [] };
    }
  }

  /** The set of session ids a query may touch; archived sessions stay out unless opted in. */
  private sessionScope(filters?: SearchFilters): Set<string> {
    const f = filters;
    return new Set(
      this.deps.store
        .list()
        .filter((s) => (f?.archived ? true : !s.archived))
        .filter((s) => !f?.harness || s.config.harness === f.harness)
        .filter((s) => !f?.projectRoot || s.config.projectRoot === f.projectRoot)
        .map((s) => s.id)
    );
  }

  // -- internals -----------------------------------------------------------

  protected collectInitialMeta(list: SessionMeta[]): SearchMetaRow[] {
    return list.map(metaRowFor);
  }

  private trackMutation<T>(promise: Promise<T>): Promise<T> {
    this.inFlightMutations.add(promise);
    const cleanup = (): void => {
      this.inFlightMutations.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private async drainMutations(): Promise<void> {
    while (this.inFlightMutations.size > 0) {
      await Promise.allSettled([...this.inFlightMutations]);
    }
  }

  private async drainCoverage(): Promise<void> {
    while (this.inFlightCoverage.size > 0) {
      await Promise.allSettled([...this.inFlightCoverage]);
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushNow();
    }, FLUSH_MS);
  }

  /** Drains queued appends and resyncs; also refreshes the mtime/size coverage rows. */
  async flushNow(): Promise<void> {
    if (!this.available) return;
    const host = this.host;
    if (!host) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const gen = this.generation;
    const resyncIds = [...this.resync];
    this.resync.clear();
    for (const id of resyncIds) {
      void this.syncSessionFromDisk(id, gen, 'write');
    }

    const batches = [...this.pending.entries()];
    this.pending.clear();

    const tasks: Promise<void>[] = [];
    for (const [sessionId, byId] of batches) {
      const coverage = this.coverage.get(sessionId);
      const indexed = toIndexedItems(byId.values());
      if (indexed.length === 0) continue;
      const op = this.trackMutation(
        host
          .call('search.upsertItems', { dbPath: this.dbPath, sessionId, items: indexed }, 'write')
          .then(() => {
            if (coverage?.validated && this.generation === gen) {
              this.recordCoverage(sessionId, coverage, gen);
            }
          })
          .catch((e) => {
            if (coverage) coverage.validated = false;
            this.deps.log('warn', `search index flush failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
          })
      );
      tasks.push(op);
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  /** Validates an existing stamp or reindexes the transcript from disk. */
  private async syncSessionFromDisk(sessionId: string, gen: number, priority: SqlitePriority): Promise<void> {
    const host = this.host;
    if (!host || !this.available || this.generation !== gen) return;
    const coverage = this.coverage.get(sessionId) ?? { validated: false, version: 0 };
    if (coverage.loading || coverage.validated) return;
    coverage.loading = true;
    this.coverage.set(sessionId, coverage);
    try {
      const file = path.join(this.deps.store.sessionDir(sessionId), 'transcript.jsonl');
      const st = await fsStat(file);
      if (!st || this.generation !== gen || !this.available || this.coverage.get(sessionId) !== coverage) return;
      const covered = await host.call('search.getFileCoverage', { dbPath: this.dbPath, sessionId }, priority);
      if (this.generation !== gen || !this.available || this.coverage.get(sessionId) !== coverage) return;
      if (covered && covered.mtime === st.mtimeMs && covered.size === st.size) {
        coverage.validated = true;
        return;
      }
      const version = coverage.version;
      const replay = (coverage.replay = new Map<string, TranscriptItem>());
      const items = await this.deps.store.readTranscript(sessionId);
      if (this.generation !== gen || !this.available || this.coverage.get(sessionId) !== coverage) return;
      // Merge snapshot items with later appends (last write wins per item id).
      const merged = new Map<string, TranscriptItem>();
      for (const item of items) merged.set(item.id, item);
      for (const [itemId, item] of replay) merged.set(itemId, item);
      await host.call(
        'search.replaceSessionItems',
        {
          dbPath: this.dbPath,
          sessionId,
          items: toIndexedItems(merged.values()),
          coverage: { mtime: st.mtimeMs, size: st.size }
        },
        priority
      );
      if (this.generation !== gen || this.coverage.get(sessionId) !== coverage) return;
      this.pending.delete(sessionId);
      coverage.validated = coverage.version === version;
    } catch (e) {
      if (!isSqliteWorkerError(e) || e.code !== 'SHUTDOWN') {
        this.deps.log('warn', `search resync failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      delete coverage.replay;
      delete coverage.loading;
    }
  }

  /** Remembers a transcript stat only for a validated, still-current append batch. */
  private recordCoverage(sessionId: string, coverage: TranscriptCoverage, gen: number): void {
    if (this.deps.store.transcriptWritePending(sessionId)) return;
    const host = this.host;
    if (!host) return;
    const version = coverage.version;
    const job = (async () => {
      try {
        const file = path.join(this.deps.store.sessionDir(sessionId), 'transcript.jsonl');
        const st = await fsStat(file);
        if (
          st &&
          this.generation === gen &&
          this.available &&
          this.coverage.get(sessionId) === coverage &&
          coverage.validated &&
          coverage.version === version &&
          !this.deps.store.transcriptWritePending(sessionId)
        ) {
          await host.call(
            'search.setFileCoverage',
            { dbPath: this.dbPath, sessionId, mtime: st.mtimeMs, size: st.size },
            'background'
          );
        }
      } catch (e) {
        // Coverage is an optimization only; next boot simply re-reads the session.
        this.deps.log('debug', `search coverage update skipped for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    this.inFlightCoverage.add(job);
    const cleanup = (): void => {
      this.inFlightCoverage.delete(job);
    };
    job.then(cleanup, cleanup);
  }

  /** Boot-time: index sessions missing or stale in the coverage table; drop deleted ones. */
  private async backfill(gen: number): Promise<void> {
    const host = this.host;
    if (!host || !this.available || this.generation !== gen) return;
    try {
      const alive = new Set(this.deps.store.list().map((s) => s.id));
      for (const id of alive) this.coverage.set(id, { validated: false, version: 0 });
      const { sessionIds: known } = await host.call('search.listCoveredSessions', { dbPath: this.dbPath }, 'background');
      if (this.generation !== gen || !this.available) return;
      for (const sessionId of known) {
        if (!alive.has(sessionId)) {
          await host.call('search.dropSession', { dbPath: this.dbPath, sessionId }, 'background');
        }
      }
      for (const id of alive) {
        if (this.generation !== gen || !this.available) return;
        if (this.deps.store.get(id) && !this.resync.has(id)) {
          await this.syncSessionFromDisk(id, gen, 'background');
        }
      }
    } catch (e) {
      if (!isSqliteWorkerError(e) || e.code !== 'SHUTDOWN') {
        this.deps.log('warn', `search backfill failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

async function fsStat(file: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const st = await fs.stat(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}
