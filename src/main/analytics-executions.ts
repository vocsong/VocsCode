/**
 * Execution log behind the reliability analytics: one record per finished tool call and one per
 * agent turn, kept as JSONL beside analytics.json. Raw facts and derived classification are stored
 * side by side; when the classifier version moves, every record is re-derived from its facts on load
 * and the file is rewritten, so history is never reinterpreted silently.
 *
 * Retention is bounded (records and days). Long-horizon totals live in the day buckets of the
 * usage store; this log answers the questions that need individual executions: signatures,
 * incidents, recovery, drill-down.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelRef, SubagentCompletion, TranscriptItem } from '../shared/types';
import { UNKNOWN_MODEL_KEY } from '../shared/model-names';
import { classifyExecution, deriveOutcome, type ExecutionFacts } from '../shared/analytics/classify';
import { addedLinesOf } from '../shared/analytics/lines';
import { EXECUTION_RETENTION, modelKeyOf, usageTokens, type ExecutionRecord, type IngestKind, type TurnRecord, type TurnUsageFacts } from '../shared/analytics/records';
import { ANALYTICS_SCHEMA_VERSION, OUTCOME_CLASSIFIER_VERSION } from '../shared/analytics/taxonomy';
import type { DiagnosticsLogger } from './diagnostics';
import { SqliteWorkerHost } from './sqlite/host';
import { isSqliteWorkerError, type AnalyticsExecutionMeta, type AnalyticsOpenResult } from './sqlite/protocol';
import { appendLine, exists, readJson, readJsonl, writeJson, writeText } from './util/fs';

export { EXECUTION_RETENTION };

const DEFAULT_EAGER_HYDRATE_LIMIT = 2_000;

export interface ExecutionLogDeps {
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** Shared main-process SQLite worker host; when omitted, ExecutionLog manages its own worker. */
  worker?: SqliteWorkerHost;
  diagnostics?: Pick<DiagnosticsLogger, 'emit'>;
  /** Force the JSONL fallback backend (primarily for tests). */
  disableSqlite?: boolean;
  /** Hydrate all execution records into RAM on boot only when row count is at or below this limit. */
  eagerHydrateLimit?: number;
  /** Overridable for tests; default to the running process. */
  platform?: string;
  release?: string;
  arch?: string;
  retention?: { maxRecords: number; maxDays: number };
}

/** What the log needs to know about the session a call belongs to. */
export interface ExecutionContext {
  harness: string;
  projectRoot: string;
  /** The session's active model (the parent agent's). */
  activeModel?: ModelRef;
  /** The model captured when the call began, when the manager tracked it. */
  model?: ModelRef;
  harnessVersion?: string;
  ingest: IngestKind;
  now: number;
}

interface LogMeta {
  version: number;
  classifierVersion: number;
  /** Sessions whose transcripts were replayed into the log, with the count of items taken. */
  backfilled: Record<string, number>;
}

type StoredTurn = TurnRecord & { userItemId?: string; turnItemId?: string };
type Line = ({ k: 'x' } & ExecutionRecord) | ({ k: 't' } & StoredTurn);

interface TurnHistory {
  rows: StoredTurn[];
  lastNumber: number;
}

export type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;
export type TurnItem = Extract<TranscriptItem, { kind: 'turn' }>;
export type UserItem = Extract<TranscriptItem, { kind: 'user' }>;
type ReplayItem = ToolItem | TurnItem | UserItem;

export interface ExecutionQuery {
  ids?: string[];
  signature?: string;
  sessionId?: string;
  /** Only records started within the last `days` days; 0 or absent = all retained. */
  days?: number;
  limit?: number;
}

export class ExecutionLog {
  private records: ExecutionRecord[] = [];
  private turns: StoredTurn[] = [];
  private turnHistory = new Map<string, TurnHistory>();
  private ids = new Set<string>();
  private latestTurn = new Map<string, StoredTurn>();
  private openTurns = new Map<string, StoredTurn>();
  private meta: LogMeta = { version: ANALYTICS_SCHEMA_VERSION, classifierVersion: OUTCOME_CLASSIFIER_VERSION, backfilled: {} };
  private pending: string[] = [];
  private pendingExecutions: ExecutionRecord[] = [];
  private pendingTurns: StoredTurn[] = [];
  private writeTimer: NodeJS.Timeout | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private host: SqliteWorkerHost | null = null;
  private ownsWorker = false;
  private closed = false;
  private _storageMode: 'sqlite' | 'jsonl' = 'jsonl';
  private _hydrated = true;
  private retainedFirstTsCache: number | undefined = undefined;
  private persistedExecutionCount = 0;
  readonly dbPath: string;
  private readonly file: string;
  private readonly metaFile: string;
  private readonly osKey: string;
  private readonly arch: string;
  private readonly platform: string;
  private readonly eagerHydrateLimit: number;
  readonly retention: { maxRecords: number; maxDays: number };
  /** Increments on every accepted record, so a summary cache can tell whether anything changed. */
  version = 0;

  constructor(userData: string, private readonly deps: ExecutionLogDeps) {
    this.dbPath = path.join(userData, 'analytics-executions.db');
    this.file = path.join(userData, 'analytics-executions.jsonl');
    this.metaFile = path.join(userData, 'analytics-executions.meta.json');
    this.platform = deps.platform ?? process.platform;
    this.osKey = `${this.platform}-${deps.release ?? os.release()}`;
    this.arch = deps.arch ?? process.arch;
    this.retention = deps.retention ?? EXECUTION_RETENTION;
    this.eagerHydrateLimit = Math.max(0, Math.floor(deps.eagerHydrateLimit ?? DEFAULT_EAGER_HYDRATE_LIMIT));
  }

  get storageMode(): 'sqlite' | 'jsonl' {
    return this._storageMode;
  }

  get hydrated(): boolean {
    return this._hydrated;
  }

  get totalRecords(): number {
    return this._hydrated ? this.records.length : Math.max(this.persistedExecutionCount, this.records.length);
  }

  /** Loads the log (worker-owned SQLite with one-way JSONL migration, or JSONL fallback), reclassifies, and applies retention. */
  async load(): Promise<void> {
    const t0 = performance.now();
    if (!this.deps.disableSqlite) {
      const loadedSqlite = await this.loadSqlite(t0);
      if (loadedSqlite) return;
    }
    await this.loadJsonl(t0);
  }

  private async loadSqlite(t0: number): Promise<boolean> {
    const host = this.deps.worker ?? new SqliteWorkerHost({ log: this.deps.log, diagnostics: this.deps.diagnostics });
    const owns = !this.deps.worker;
    this.host = host;
    this.ownsWorker = owns;

    const nowMs = Date.now();
    let opened: Omit<AnalyticsOpenResult, 'available'> | null = null;
    try {
      opened = await this.openSqliteWithRecovery(host, nowMs);
    } catch (error) {
      this.deps.log('warn', `analytics: sqlite load failed, falling back to JSONL: ${error instanceof Error ? error.message : String(error)}`);
      opened = null;
    }

    if (!opened) {
      if (owns) {
        await host.close().catch((error) => {
          this.deps.log('debug', `analytics: sqlite worker cleanup after fallback failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      this.host = null;
      this.ownsWorker = false;
      this._storageMode = 'jsonl';
      return false;
    }

    // One-way forward migration whenever legacy `analytics-executions.jsonl` exists on disk.
    let summary = opened;
    if (await isRegularFile(this.file)) {
      const tMig = performance.now();
      try {
        const hasMeta = await isRegularFile(this.metaFile);
        const migrated = await host.call(
          'analytics.migrateJsonl',
          {
            dbPath: this.dbPath,
            jsonlPath: this.file,
            ...(hasMeta ? { metaPath: this.metaFile } : {}),
            nowMs,
            retention: this.retention,
            classifierVersion: OUTCOME_CLASSIFIER_VERSION,
            eagerLimit: this.eagerHydrateLimit
          },
          'write'
        );
        summary = migrated;
        await renameToBackup(this.file, `${this.file}.migrated`);
        if (hasMeta) {
          await renameToBackup(this.metaFile, `${this.metaFile}.migrated`);
        }
        const migMs = Math.round(performance.now() - tMig);
        this.deps.diagnostics?.emit({
          level: 'info',
          subsystem: 'storage',
          event: 'storage.analytics_migrate',
          durationMs: migMs,
          ok: true,
          meta: {
            importedExecutions: migrated.importedExecutions,
            importedTurns: migrated.importedTurns,
            reclassified: migrated.reclassified,
            pruned: migrated.pruned,
            skippedLines: migrated.skippedLines
          }
        });
        this.deps.log(
          'info',
          `analytics: migrated ${migrated.importedExecutions} execution(s) and ${migrated.importedTurns} turn(s) from JSONL to SQLite in ${migMs}ms`
        );
      } catch (error) {
        this.deps.log('warn', `analytics: JSONL->SQLite migration failed, falling back to JSONL: ${error instanceof Error ? error.message : String(error)}`);
        await host.call('analytics.close', { dbPath: this.dbPath }, 'write').catch((closeErr) => {
          this.deps.log('debug', `analytics: sqlite close during migration fallback failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
        });
        if (owns) {
          await host.close().catch((closeErr) => {
            this.deps.log('debug', `analytics: sqlite worker close during migration fallback failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
          });
        }
        this.host = null;
        this.ownsWorker = false;
        this._storageMode = 'jsonl';
        return false;
      }
    }

    this._storageMode = 'sqlite';
    this.applyLoadedSummary(summary);
    if (summary.reclassified > 0) {
      this.deps.log('info', `analytics: reclassified ${summary.reclassified} execution record(s) with outcome classifier v${OUTCOME_CLASSIFIER_VERSION}`);
    }
    const loadMs = Math.round(performance.now() - t0);
    this.deps.diagnostics?.emit({
      level: 'info',
      subsystem: 'storage',
      event: 'storage.analytics_load',
      durationMs: loadMs,
      ok: true,
      meta: {
        mode: 'sqlite',
        executionCount: summary.executionCount,
        turnCount: summary.turnCount,
        hydrated: this._hydrated,
        pruned: summary.pruned,
        reclassified: summary.reclassified
      }
    });
    return true;
  }

  private async openSqliteWithRecovery(
    host: SqliteWorkerHost,
    nowMs: number
  ): Promise<Omit<AnalyticsOpenResult, 'available'> | null> {
    const openParams = {
      dbPath: this.dbPath,
      nowMs,
      retention: this.retention,
      classifierVersion: OUTCOME_CLASSIFIER_VERSION,
      eagerLimit: this.eagerHydrateLimit
    };
    try {
      return await host.call('analytics.open', openParams, 'write');
    } catch (error) {
      if (isSqliteWorkerError(error) && (error.code === 'SQLITE_UNAVAILABLE' || error.code === 'SHUTDOWN' || error.code === 'WORKER_CRASHED')) {
        if (error.code === 'SQLITE_UNAVAILABLE') {
          this.deps.log('warn', 'analytics: node:sqlite unavailable; using JSONL fallback for execution log');
        }
        return null;
      }
      // Corrupt or unreadable DB: quarantine with backup and rebuild cleanly.
      const quarantined = await this.quarantineCorruptDb(error);
      if (!quarantined) return null;
      try {
        let reopened: Omit<AnalyticsOpenResult, 'available'> = await host.call('analytics.open', openParams, 'write');
        // If a `.migrated` backup exists and no active JSONL is waiting, recover records from backup.
        const migratedBackup = `${this.file}.migrated`;
        if (!(await isRegularFile(this.file)) && (await isRegularFile(migratedBackup))) {
          const metaBackup = `${this.metaFile}.migrated`;
          const hasMetaBackup = await isRegularFile(metaBackup);
          reopened = await host.call(
            'analytics.migrateJsonl',
            {
              dbPath: this.dbPath,
              jsonlPath: migratedBackup,
              ...(hasMetaBackup ? { metaPath: metaBackup } : {}),
              nowMs,
              retention: this.retention,
              classifierVersion: OUTCOME_CLASSIFIER_VERSION,
              eagerLimit: this.eagerHydrateLimit
            },
            'write'
          );
        }
        return reopened;
      } catch (retryError) {
        this.deps.log('warn', `analytics: SQLite rebuild after quarantine failed, falling back to JSONL: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
        return null;
      }
    }
  }

  private async quarantineCorruptDb(error: unknown): Promise<boolean> {
    const stamp = Date.now();
    const backupBase = `${this.dbPath}.corrupt-${stamp}`;
    let movedAny = false;
    for (const suffix of ['', '-wal', '-shm']) {
      const src = `${this.dbPath}${suffix}`;
      if (!(await exists(src))) continue;
      try {
        await fs.rename(src, `${backupBase}${suffix}`);
        movedAny = true;
      } catch {
        try {
          await fs.copyFile(src, `${backupBase}${suffix}`);
          await fs.rm(src, { force: true });
          movedAny = true;
        } catch {
          return false;
        }
      }
    }
    const detail = error instanceof Error ? error.message : String(error);
    this.deps.log('warn', `analytics: quarantined corrupt ${this.dbPath} to ${backupBase} (${detail}); rebuilding cleanly`);
    this.deps.diagnostics?.emit({
      level: 'warn',
      subsystem: 'storage',
      event: 'storage.analytics_quarantine',
      ok: false,
      meta: { error: detail, quarantined: movedAny }
    });
    return true;
  }

  private applyLoadedSummary(summary: {
    meta: AnalyticsExecutionMeta;
    executionCount: number;
    retainedFirstTs: number | null;
    turns: StoredTurn[];
    records: ExecutionRecord[] | null;
  }): void {
    this.meta = {
      version: ANALYTICS_SCHEMA_VERSION,
      classifierVersion: summary.meta.classifierVersion,
      backfilled: { ...summary.meta.backfilled }
    };
    this.persistedExecutionCount = summary.executionCount;
    this.retainedFirstTsCache = summary.retainedFirstTs ?? undefined;
    this.turns = [...summary.turns].sort((a, b) => a.startTs - b.startTs || a.id.localeCompare(b.id));
    if (summary.records !== null) {
      this.records = [...summary.records].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
      this.ids = new Set(this.records.map((r) => r.id));
      this._hydrated = true;
    } else {
      this.records = [];
      this.ids = new Set();
      this._hydrated = false;
    }
    this.rebuildTurnIndexes();
  }

  private rebuildTurnIndexes(): void {
    this.turnHistory.clear();
    this.latestTurn.clear();
    this.openTurns.clear();
    // Keep the sequence across restarts. An unfinished row is historical and cannot own a live completion.
    for (const t of this.turns) {
      const history = this.historyFor(t.sessionId);
      history.rows.push(t);
      history.lastNumber = Math.max(history.lastNumber, t.turn);
      const latest = this.latestTurn.get(t.sessionId);
      if (!latest || (latest.ingest === 'backfill' && t.ingest === 'live') || (t.ingest === latest.ingest && t.turn > latest.turn)) {
        this.latestTurn.set(t.sessionId, t);
      }
    }
  }

  /** JSONL fallback load path when `node:sqlite` is unavailable or disabled. */
  private async loadJsonl(t0: number): Promise<void> {
    this._storageMode = 'jsonl';
    const meta = await readJson<Partial<LogMeta> | undefined>(this.metaFile, undefined, { log: this.deps.log });
    this.meta = {
      version: ANALYTICS_SCHEMA_VERSION,
      classifierVersion: typeof meta?.classifierVersion === 'number' ? meta.classifierVersion : OUTCOME_CLASSIFIER_VERSION,
      backfilled: meta?.backfilled && typeof meta.backfilled === 'object' ? meta.backfilled : {}
    };
    const lines = await readJsonl<Partial<Line>>(this.file, { log: this.deps.log });
    const records = new Map<string, ExecutionRecord>();
    const turns = new Map<string, StoredTurn>();
    let reclassified = 0;
    for (const line of lines) {
      if (!line || typeof line !== 'object' || typeof line.id !== 'string') continue;
      if (line.k === 'x') {
        const r = line as ExecutionRecord;
        if (!r.facts || typeof r.facts !== 'object' || typeof r.ts !== 'number') continue;
        if (!r.derived || r.derived.classifier !== OUTCOME_CLASSIFIER_VERSION) {
          r.derived = deriveOutcome(r.facts);
          reclassified++;
        }
        records.set(r.id, stripKind(r));
      } else if (line.k === 't') {
        const t = line as StoredTurn;
        if (typeof t.startTs !== 'number' || typeof t.turn !== 'number') continue;
        turns.set(t.id, stripKind(t));
      }
    }
    this.records = [...records.values()].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    this.turns = [...turns.values()].sort((a, b) => a.startTs - b.startTs || a.id.localeCompare(b.id));
    const pruned = this.prune(Date.now());
    this.ids = new Set(this.records.map((r) => r.id));
    this.persistedExecutionCount = this.records.length;
    this.retainedFirstTsCache = this.records[0]?.ts;
    this._hydrated = true;
    this.rebuildTurnIndexes();
    const duplicates = lines.length - records.size - turns.size;
    if (reclassified) this.deps.log('info', `analytics: reclassified ${reclassified} execution record(s) with outcome classifier v${OUTCOME_CLASSIFIER_VERSION}`);
    if (reclassified || pruned || duplicates > 0) await this.rewrite();
    if (this.meta.classifierVersion !== OUTCOME_CLASSIFIER_VERSION) {
      this.meta.classifierVersion = OUTCOME_CLASSIFIER_VERSION;
      await this.saveMeta();
    }
    this.deps.diagnostics?.emit({
      level: 'info',
      subsystem: 'storage',
      event: 'storage.analytics_load',
      durationMs: Math.round(performance.now() - t0),
      ok: true,
      meta: {
        mode: 'jsonl',
        executionCount: this.records.length,
        turnCount: this.turns.length,
        hydrated: true,
        pruned,
        reclassified
      }
    });
  }

  /** Ensures full retained execution records are hydrated in RAM (on-demand for large SQLite stores). */
  async ensureHydrated(): Promise<void> {
    if (this._hydrated || this._storageMode !== 'sqlite' || !this.host) return;
    await this.flush();
    const loaded = await this.host.call('analytics.loadAll', { dbPath: this.dbPath }, 'interactive');
    const byId = new Map<string, ExecutionRecord>();
    for (const r of loaded.records) byId.set(r.id, r);
    for (const r of this.records) byId.set(r.id, r);
    this.records = [...byId.values()].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    this.ids = new Set(this.records.map((r) => r.id));
    this.persistedExecutionCount = this.records.length;
    this.retainedFirstTsCache = this.records[0]?.ts ?? loaded.retainedFirstTs ?? undefined;
    this._hydrated = true;
  }

  /** Flushes pending writes and closes the SQLite DB handle (and worker if owned by this instance). */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    const host = this.host;
    const owns = this.ownsWorker;
    if (this._storageMode === 'sqlite' && host && !host.degraded && host.state !== 'closing' && host.state !== 'closed') {
      try {
        await host.call('analytics.close', { dbPath: this.dbPath }, 'write');
      } catch (error) {
        if (!isSqliteWorkerError(error) || (error.code !== 'SHUTDOWN' && error.code !== 'WORKER_CRASHED')) {
          this.deps.log('debug', `analytics: sqlite close error: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (owns && host) {
      await host.close();
      this.host = null;
      this.ownsWorker = false;
    }
  }

  /** Drops records past the retention window; returns how many went. */
  private prune(now: number): number {
    const cutoff = now - this.retention.maxDays * 86_400_000;
    const before = this.records.length + this.turns.length;
    this.records = this.records.filter((r) => r.ts >= cutoff);
    if (this.records.length > this.retention.maxRecords) this.records = this.records.slice(this.records.length - this.retention.maxRecords);
    const oldest = this.records[0]?.ts ?? cutoff;
    this.turns = this.turns.filter((t) => t.startTs >= Math.min(cutoff, oldest));
    return before - (this.records.length + this.turns.length);
  }

  /** Whether the session's transcript has already been replayed into the log. */
  isBackfilled(sessionId: string): boolean {
    return this.meta.backfilled[sessionId] !== undefined;
  }

  /** Marks a session replayed once its records are on disk, so a crash in between replays rather than loses. */
  async markBackfilled(sessionId: string, count: number): Promise<void> {
    if (this.closed) return;
    if (!await this.flushRecords()) return;
    if (this.closed) return;
    if (this._storageMode === 'sqlite' && this.host) {
      try {
        await this.host.call('analytics.setBackfilled', { dbPath: this.dbPath, sessionId, count }, 'write');
        this.meta.backfilled[sessionId] = count;
      } catch (e) {
        this.deps.log('warn', `analytics: execution log meta update failed: ${String(e)}`);
      }
      return;
    }
    this.meta.backfilled[sessionId] = count;
    await this.saveMeta();
  }

  /** Every retained execution, oldest first. */
  all(): readonly ExecutionRecord[] {
    return this.records;
  }

  allTurns(): readonly StoredTurn[] {
    return this.turns;
  }

  /** Start of the oldest retained record, for "the log begins here" notes. */
  retainedFirstTs(): number | undefined {
    return this._hydrated ? this.records[0]?.ts : (this.retainedFirstTsCache ?? this.records[0]?.ts);
  }

  query(q: ExecutionQuery, now = Date.now()): ExecutionRecord[] {
    const ids = q.ids ? new Set(q.ids) : undefined;
    const cutoff = q.days && q.days > 0 ? now - q.days * 86_400_000 : -Infinity;
    const out: ExecutionRecord[] = [];
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (ids && !ids.has(r.id)) continue;
      if (q.signature !== undefined && r.derived.signature !== q.signature) continue;
      if (q.sessionId !== undefined && r.sessionId !== q.sessionId) continue;
      if (r.ts < cutoff) continue;
      out.push(r);
      if (out.length >= (q.limit ?? 50)) break;
    }
    return out;
  }

  /** Indexed async query executed in the SQLite worker when available, or in-memory in JSONL fallback mode. */
  async queryAsync(q: ExecutionQuery, now = Date.now()): Promise<ExecutionRecord[]> {
    const t0 = performance.now();
    if (this._storageMode === 'sqlite' && this.host && !this.host.degraded && this.host.state !== 'closed') {
      await this.flush();
      const { records } = await this.host.call(
        'analytics.query',
        {
          dbPath: this.dbPath,
          ...(q.ids ? { ids: q.ids } : {}),
          ...(q.signature !== undefined ? { signature: q.signature } : {}),
          ...(q.sessionId !== undefined ? { sessionId: q.sessionId } : {}),
          ...(q.days !== undefined ? { days: q.days } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
          nowMs: now
        },
        'interactive'
      );
      const durationMs = Math.round(performance.now() - t0);
      this.deps.diagnostics?.emit({
        level: durationMs >= 50 ? 'info' : 'debug',
        subsystem: 'storage',
        event: 'storage.analytics_query',
        durationMs,
        ok: true,
        meta: { mode: 'sqlite', results: records.length }
      });
      return records;
    }
    return this.query(q, now);
  }

  /** Records a finished tool call once; a running item or a repeat of a known id records nothing. */
  recordTool(sessionId: string, item: ToolItem, ctx: ExecutionContext): ExecutionRecord | null {
    return this.collectTool(sessionId, item, ctx, this.turnForExecution(sessionId, ctx.harness));
  }

  private collectTool(sessionId: string, item: ToolItem, ctx: ExecutionContext, turn: number): ExecutionRecord | null {
    if (item.status === 'running') return null;
    const id = `${sessionId}:${item.id}`;
    if (this.ids.has(id)) return null;
    const { facts, derived } = classifyExecution({
      harness: ctx.harness,
      tool: item.name,
      hint: item.hint,
      status: item.status,
      exitCode: item.exitCode,
      output: item.output,
      input: item.input,
      durationMs: item.durationMs,
      platform: this.platform
    });
    const attribution = attributeModel(item, ctx);
    const record: ExecutionRecord = {
      v: ANALYTICS_SCHEMA_VERSION,
      id,
      sessionId,
      ts: item.ts,
      endTs: ctx.ingest === 'live' ? ctx.now : item.ts + (item.durationMs ?? 0),
      harness: ctx.harness,
      harnessVersion: ctx.harnessVersion,
      model: attribution.model,
      parentModel: attribution.parentModel,
      role: item.parentId ? 'subagent' : 'parent',
      projectRoot: ctx.projectRoot,
      os: this.osKey,
      arch: this.arch,
      turn,
      ingest: ctx.ingest,
      facts,
      derived,
      addedLines: addedLinesOf(item.changes)
    };
    this.push(record);
    return record;
  }

  /**
   * Records a finished pi subagent run as one delegated-work summary. Its internal tool calls never
   * reach the transcript, so they carry `weight` and stay out of the execution denominators.
   */
  recordSubagent(sessionId: string, completion: SubagentCompletion, ctx: ExecutionContext): ExecutionRecord | null {
    const id = `${sessionId}:subagent:${completion.agentId}`;
    if (this.ids.has(id)) return null;
    const status: ExecutionFacts['status'] = completion.status === 'completed' ? 'done' : 'error';
    const { facts, derived } = classifyExecution({
      harness: ctx.harness,
      tool: 'subagent',
      hint: 'agent',
      status,
      output: completion.status === 'completed' ? undefined : `Subagent ${completion.status}${completion.error ? `: ${completion.error}` : ''}${/^(?:stopped|aborted|cancelled)$/i.test(completion.status) ? '\nCommand aborted' : ''}`,
      durationMs: completion.durationMs,
      platform: this.platform
    });
    const record: ExecutionRecord = {
      v: ANALYTICS_SCHEMA_VERSION,
      id,
      sessionId,
      ts: ctx.now - Math.max(0, completion.durationMs ?? 0),
      endTs: ctx.now,
      harness: ctx.harness,
      harnessVersion: ctx.harnessVersion,
      model: completion.model === null ? UNKNOWN_MODEL_KEY : modelKeyOf(completion.model) ?? modelKeyOf(ctx.activeModel),
      parentModel: completion.model === null || completion.model && modelKeyOf(completion.model) !== modelKeyOf(ctx.activeModel) ? modelKeyOf(ctx.activeModel) : undefined,
      role: 'subagent',
      projectRoot: ctx.projectRoot,
      os: this.osKey,
      arch: this.arch,
      turn: this.turnForExecution(sessionId, ctx.harness),
      ingest: ctx.ingest,
      facts,
      derived,
      weight: Math.max(0, Math.floor(completion.toolUses))
    };
    this.push(record);
    return record;
  }

  /**
   * A user message starts a turn unless it was queued into a running one (steer / follow-up). A turn
   * still open when the next one starts stays `open`: its end was never observed.
   */
  recordUser(sessionId: string, item: UserItem, ctx: ExecutionContext): TurnRecord | null {
    if (item.queuedAs && this.openTurns.has(sessionId)) return null;
    const record = this.createTurn(sessionId, item.ts, ctx, item.id);
    this.openTurns.set(sessionId, record);
    this.latestTurn.set(sessionId, record);
    return record;
  }

  private historyFor(sessionId: string): TurnHistory {
    const history = this.turnHistory.get(sessionId) ?? { rows: [], lastNumber: 0 };
    this.turnHistory.set(sessionId, history);
    return history;
  }

  private createTurn(sessionId: string, startTs: number, ctx: ExecutionContext, userItemId?: string): StoredTurn {
    const history = this.historyFor(sessionId);
    const turn = ++history.lastNumber;
    const record: StoredTurn = {
      v: ANALYTICS_SCHEMA_VERSION,
      id: `${sessionId}:turn:${turn}`,
      sessionId,
      turn,
      harness: ctx.harness,
      model: modelKeyOf(ctx.model ?? ctx.activeModel),
      projectRoot: ctx.projectRoot,
      startTs,
      status: 'open',
      ingest: ctx.ingest,
      userItemId
    };
    history.rows.push(record);
    this.turns.push(record);
    if (userItemId !== undefined) this.saveTurn(record);
    return record;
  }

  /** Drops any still-open turn record when a session switches harnesses in place. */
  closeOpenTurn(sessionId: string): void {
    this.openTurns.delete(sessionId);
  }

  private turnForExecution(sessionId: string, harness: string): number {
    const latest = this.latestTurn.get(sessionId);
    return latest?.harness === harness ? latest.turn : 0;
  }

  /** Closes the session's open turn with the harness's verdict; a turn without a known start gets one. */
  recordTurn(sessionId: string, item: TurnItem, ctx: ExecutionContext): TurnRecord {
    const endTs = ctx.ingest === 'live' ? ctx.now : item.ts;
    const record = this.openTurns.get(sessionId) ?? this.createTurn(sessionId, endTs - Math.max(0, item.durationMs ?? 0), ctx);
    this.openTurns.delete(sessionId);
    this.latestTurn.set(sessionId, record);
    this.finishTurn(record, item, endTs);
    return record;
  }

  private finishTurn(record: StoredTurn, item: TurnItem, endTs: number): void {
    record.status = item.status;
    record.endTs = endTs;
    record.turnItemId = item.id;
    const usage = turnUsageFacts(item);
    if (usage) record.usage = usage;
    this.saveTurn(record);
  }

  private saveTurn(record: StoredTurn): void {
    this.enqueueTurn(record);
    this.version++;
  }

  /**
   * Replays a stored transcript in timestamp order so executions land in their turns. Returns the
   * number of executions taken; the caller marks the session backfilled.
   */
  backfillTranscript(sessionId: string, items: TranscriptItem[], ctx: Omit<ExecutionContext, 'ingest' | 'now'>): number {
    const ordered = items
      .filter((it) => it.kind === 'tool' || it.kind === 'turn' || it.kind === 'user')
      .sort((a, b) => a.ts - b.ts);
    const { users, terminals, tools } = matchReplayItems(ordered, this.turnHistory.get(sessionId)?.rows ?? []);
    const claimed = new Map([...terminals].map(([item, turn]) => [turn, item.ts]));
    // The local cursor follows transcript order. Allocation still uses the session's shared ordinal
    // so any live turn admitted during the transcript read keeps its identity and tool links.
    const liveOpen = this.openTurns.get(sessionId);
    let open: StoredTurn | undefined;
    let latest: StoredTurn | undefined;
    let count = 0;
    for (const it of ordered) {
      const c: ExecutionContext = { ...ctx, ingest: 'backfill', now: it.ts };
      if (it.kind === 'user') {
        const known = users.get(it);
        const retainedEnd = open && claimed.get(open);
        const sentDuringRetainedTurn = it.queuedAs === 'now' && retainedEnd !== undefined && it.ts <= retainedEnd;
        if (!known && open && (isQueuedUser(it) || sentDuringRetainedTurn)) continue;
        open = latest = known ?? this.createTurn(sessionId, it.ts, c, it.id);
      } else if (it.kind === 'turn') {
        // A matched start also reconciles a legacy terminal whose live receipt time is later.
        let known = terminals.get(it);
        if (!known && open && !claimed.has(open) && !open.turnItemId && open.status === it.status && open.endTs !== undefined && open.endTs >= it.ts) {
          known = open;
          claimed.set(open, it.ts);
        }
        if (known || (open && open === liveOpen)) {
          latest = known ?? open;
        } else {
          latest = open?.status === 'open'
            ? open
            : this.createTurn(sessionId, it.ts - Math.max(0, it.durationMs ?? 0), c);
          this.finishTurn(latest, it, it.ts);
        }
        open = undefined;
      } else {
        const owner = tools.get(it) ?? latest;
        if (this.collectTool(sessionId, it, replayContext(c, owner), owner?.turn ?? 0)) count++;
      }
    }
    return count;
  }

  private push(record: ExecutionRecord): void {
    this.ids.add(record.id);
    this.records.push(record);
    if (this.retainedFirstTsCache === undefined || record.ts < this.retainedFirstTsCache) {
      this.retainedFirstTsCache = record.ts;
    }
    this.persistedExecutionCount++;
    this.version++;
    this.enqueueExecution(record);
  }

  private enqueueExecution(record: ExecutionRecord): void {
    if (this._storageMode === 'sqlite') {
      this.pendingExecutions.push(structuredClone(record));
    } else {
      this.pending.push(JSON.stringify({ k: 'x', ...record }));
    }
    this.scheduleFlush();
  }

  private enqueueTurn(record: StoredTurn): void {
    if (this._storageMode === 'sqlite') {
      this.pendingTurns.push(structuredClone(record));
    } else {
      this.pending.push(JSON.stringify({ k: 't', ...record }));
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.flush();
    }, 500);
    this.writeTimer.unref?.();
  }

  /** Appends everything queued; a failed append keeps the lines/rows for the next attempt. */
  async flush(): Promise<void> {
    await this.flushRecords();
  }

  private flushRecords(): Promise<boolean> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    const write = this.writeQueue.then(async () => {
      if (this.closed) return false;
      if (this._storageMode === 'sqlite') {
        const executions = this.pendingExecutions;
        const turns = this.pendingTurns;
        this.pendingExecutions = [];
        this.pendingTurns = [];
        if (executions.length === 0 && turns.length === 0) return true;
        const host = this.host;
        if (!host || host.degraded || host.state === 'closed') {
          this.pendingExecutions = [...executions, ...this.pendingExecutions];
          this.pendingTurns = [...turns, ...this.pendingTurns];
          return false;
        }
        try {
          await host.call('analytics.appendBatch', { dbPath: this.dbPath, executions, turns }, 'write');
          return true;
        } catch (e) {
          this.pendingExecutions = [...executions, ...this.pendingExecutions];
          this.pendingTurns = [...turns, ...this.pendingTurns];
          this.deps.log('warn', `analytics: execution log sqlite append failed: ${String(e)}`);
          return false;
        }
      }

      // Drain inside the queue so a retry writes older failed lines ahead of new updates.
      const lines = this.pending;
      this.pending = [];
      if (!lines.length) return true;
      try {
        // Start at a line boundary even if a previous append stopped partway through a row.
        await appendLine(this.file, `\n${lines.join('\n')}`);
        return true;
      } catch (e) {
        this.pending = [...lines, ...this.pending];
        this.deps.log('warn', `analytics: execution log append failed: ${String(e)}`);
        return false;
      }
    });
    this.writeQueue = write.then(() => undefined);
    return write;
  }

  /** Rewrites the whole file from memory (after reclassification or pruning). */
  private async rewrite(): Promise<void> {
    const lines: string[] = [];
    for (const t of this.turns) lines.push(JSON.stringify({ k: 't', ...t }));
    for (const r of this.records) lines.push(JSON.stringify({ k: 'x', ...r }));
    this.writeQueue = this.writeQueue.then(() => writeText(this.file, lines.length ? `${lines.join('\n')}\n` : '')).catch((e) => this.deps.log('warn', `analytics: execution log rewrite failed: ${String(e)}`));
    return this.writeQueue;
  }

  private async saveMeta(): Promise<void> {
    try {
      await writeJson(this.metaFile, this.meta);
    } catch (e) {
      this.deps.log('warn', `analytics: execution log meta write failed: ${String(e)}`);
    }
  }
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function renameToBackup(src: string, target: string): Promise<void> {
  const dest = (await exists(target)) ? `${target}.${Date.now()}` : target;
  await fs.rename(src, dest);
}

function isQueuedUser(item: UserItem): boolean {
  return item.queuedAs === 'steer' || item.queuedAs === 'queue';
}

function matchReplayItems(ordered: readonly ReplayItem[], retained: readonly StoredTurn[]) {
  const byUserId = new Map<string, StoredTurn>();
  const byTurnId = new Map<string, StoredTurn>();
  for (const row of retained) {
    if (row.userItemId) byUserId.set(row.userItemId, row);
    if (row.turnItemId) byTurnId.set(row.turnItemId, row);
  }
  const byLegacyStart = uniqueByTimestamp(retained, (row) => row.userItemId ? undefined : row.startTs);
  const byLegacyEnd = uniqueByTimestamp(retained, (row) => row.turnItemId ? undefined : row.endTs);
  const uniqueUsers = uniqueByTimestamp(ordered, (it) => it.kind === 'user' ? it.ts : undefined);
  const ordinaryUsers = uniqueByTimestamp(ordered, (it) => it.kind === 'user' && !isQueuedUser(it) ? it.ts : undefined);
  const uniqueEnds = uniqueByTimestamp(ordered, (it) => it.kind === 'turn' ? it.ts : undefined);
  const users = new Map<UserItem, StoredTurn>();
  const terminals = new Map<TurnItem, StoredTurn>();
  const tools = new Map<ToolItem, StoredTurn>();
  // A retained terminal can identify preceding tools even if the transcript lost its user item.
  // Its recorded time window and the next user or terminal boundary limit that association.
  let following: StoredTurn | undefined;
  for (const item of [...ordered].reverse()) {
    if (item.kind === 'user') {
      // A steer can share its timestamp with the user item that opened the turn. A queued item can
      // also be the only start, so prefer an ordinary send only when one actually exists.
      const start = ordinaryUsers.has(item.ts) ? ordinaryUsers.get(item.ts) : uniqueUsers.get(item.ts);
      const legacy = start === item ? byLegacyStart.get(item.ts) : undefined;
      const match = byUserId.get(item.id) ?? legacy;
      if (match) users.set(item, match);
      if (match || !isQueuedUser(item)) following = undefined;
    } else if (item.kind === 'turn') {
      const legacy = uniqueEnds.get(item.ts) === item ? byLegacyEnd.get(item.ts) : undefined;
      following = byTurnId.get(item.id) ?? (legacy?.status === item.status ? legacy : undefined);
      if (following) terminals.set(item, following);
    } else if (following && item.ts >= following.startTs) {
      tools.set(item, following);
    }
  }
  return { users, terminals, tools };
}

/** Old log rows can be matched by exact time when both sides have a single candidate. */
function uniqueByTimestamp<T>(items: readonly T[], timestamp: (item: T) => number | undefined): Map<number, T | null> {
  const unique = new Map<number, T | null>();
  for (const item of items) {
    const time = timestamp(item);
    if (time !== undefined) unique.set(time, unique.has(time) ? null : item);
  }
  return unique;
}

function replayContext(ctx: ExecutionContext, turn: TurnRecord | undefined): ExecutionContext {
  if (!turn) return ctx;
  const separator = turn.model?.indexOf('/') ?? -1;
  return {
    ...ctx,
    harness: turn.harness,
    projectRoot: turn.projectRoot,
    harnessVersion: turn.harness === ctx.harness ? ctx.harnessVersion : undefined,
    activeModel: turn.model && separator >= 0 ? { provider: turn.model.slice(0, separator), model: turn.model.slice(separator + 1) } : undefined,
    model: undefined
  };
}

function stripKind<T extends object>(line: T & { k?: string }): T {
  const { k, ...rest } = line;
  return rest as T;
}

/**
 * The model charged with a call. Claude reports the generating model on each message, so a
 * subagent's call names the subagent's model and keeps the parent's beside it; other harnesses
 * only know the session's active model.
 */
function attributeModel(item: ToolItem, ctx: ExecutionContext): { model?: string; parentModel?: string } {
  const parent = ctx.model ?? ctx.activeModel;
  const parentKey = modelKeyOf(parent);
  if (item.model && parent && item.model !== parent.model) return { model: `${parent.provider}/${item.model}`, parentModel: parentKey };
  if (item.model && !parent) return { model: `/${item.model}` };
  return { model: parentKey };
}

/**
 * The token facts of a finished turn, or undefined when the harness reported nothing.
 *
 * Cost alone is enough to store them: a harness can report what a turn cost without reporting the
 * counters behind it (Claude's `total_cost_usd` without `modelUsage`), and that cost belongs in the
 * ledger. A turn that reported nothing but zeros is unmeasured instead, so it can never be mistaken
 * for a turn that genuinely cost nothing.
 */
function turnUsageFacts(item: TurnItem): TurnUsageFacts | undefined {
  if (!item.usage && typeof item.costUsd !== 'number') return undefined;
  const usage = item.usage;
  const counter = (value: number | undefined): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0);
  const facts: TurnUsageFacts = {
    inputTokens: counter(usage?.inputTokens),
    outputTokens: counter(usage?.outputTokens),
    cacheReadTokens: counter(usage?.cacheReadTokens),
    cacheWriteTokens: counter(usage?.cacheWriteTokens),
    costUsd: counter(item.costUsd)
  };
  return usageTokens(facts) > 0 || facts.costUsd > 0 ? facts : undefined;
}
