/** The SQLite worker's analytics part: owns `analytics-executions.db` connections and handles every `analytics.*` request. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import path from 'node:path';
import { deriveOutcome } from '../../shared/analytics/classify';
import type { ExecutionRecord } from '../../shared/analytics/records';
import { ANALYTICS_SCHEMA_VERSION } from '../../shared/analytics/taxonomy';
import type {
  AnalyticsExecutionMeta,
  AnalyticsMigrateResult,
  AnalyticsOpenResult,
  AnalyticsRetentionPolicy,
  SqliteOp,
  SqliteOpMap,
  StoredTurnRecord
} from './protocol';
import { castRows, checkpointAndClose, normalizeDbPath, requireSqlite, tryClose, tryExec, type Database } from './worker-db';

export const analyticsDbs = new Map<string, Database>();

const ANALYTICS_MIGRATE_CHUNK_BYTES = 256 * 1024;

function ensureAnalyticsDbOpen(dbPath: string): Database {
  const key = normalizeDbPath(dbPath);
  const existing = analyticsDbs.get(key);
  if (existing) return existing;
  const Ctor = requireSqlite();
  mkdirSync(path.dirname(key), { recursive: true });
  const db = new Ctor(key);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    const check = db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined;
    const verdict = check ? Object.values(check)[0] : undefined;
    if (verdict !== 'ok') {
      throw new Error(`SQLITE_CORRUPT: quick_check returned ${String(verdict)}`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        sessionId TEXT NOT NULL,
        ts INTEGER NOT NULL,
        signature TEXT NOT NULL,
        classifier INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS executions_ts ON executions(ts);
      CREATE INDEX IF NOT EXISTS executions_session ON executions(sessionId, ts);
      CREATE INDEX IF NOT EXISTS executions_signature ON executions(signature, ts);

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        sessionId TEXT NOT NULL,
        turn INTEGER NOT NULL,
        startTs INTEGER NOT NULL,
        ingest TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turns_session ON turns(sessionId, turn);
      CREATE INDEX IF NOT EXISTS turns_start ON turns(startTs);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    analyticsDbs.set(key, db);
    return db;
  } catch (error) {
    tryClose(db);
    throw error;
  }
}

function closeAnalyticsDb(dbPath: string): { closed: boolean } {
  const key = normalizeDbPath(dbPath);
  const db = analyticsDbs.get(key);
  if (!db) return { closed: false };
  analyticsDbs.delete(key);
  checkpointAndClose(db);
  return { closed: true };
}

function readAnalyticsMeta(db: Database, defaultClassifierVersion: number): AnalyticsExecutionMeta {
  const rows = castRows<{ key: string; value: string }>(db.prepare('SELECT key, value FROM meta').all());
  const map = new Map(rows.map((r) => [r.key, r.value]));
  let backfilled: Record<string, number> = {};
  const rawBackfilled = map.get('backfilled');
  if (rawBackfilled) {
    try {
      const parsed = JSON.parse(rawBackfilled) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        backfilled = parsed as Record<string, number>;
      }
    } catch {
      backfilled = {};
    }
  }
  const parsedClassifier = Number(map.get('classifierVersion'));
  return {
    version: ANALYTICS_SCHEMA_VERSION,
    classifierVersion: Number.isFinite(parsedClassifier) && parsedClassifier > 0 ? parsedClassifier : defaultClassifierVersion,
    backfilled,
    ...(map.get('migrated_from_jsonl') === '1' ? { migratedFromJsonl: true } : {})
  };
}

function writeAnalyticsMetaKey(db: Database, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, value);
}

function applyAnalyticsRetention(db: Database, nowMs: number, retention: AnalyticsRetentionPolicy): number {
  const cutoff = nowMs - retention.maxDays * 86_400_000;
  let pruned = 0;
  pruned += Number(db.prepare('DELETE FROM executions WHERE ts < ?').run(cutoff).changes ?? 0);
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number };
  if (countRow.n > retention.maxRecords) {
    const excess = countRow.n - retention.maxRecords;
    pruned += Number(
      db
        .prepare('DELETE FROM executions WHERE id IN (SELECT id FROM executions ORDER BY ts ASC, id ASC LIMIT ?)')
        .run(excess).changes ?? 0
    );
  }
  const oldestRow = db.prepare('SELECT MIN(ts) AS minTs FROM executions').get() as { minTs: number | null };
  const turnCutoff = oldestRow.minTs !== null ? Math.min(cutoff, oldestRow.minTs) : cutoff;
  pruned += Number(db.prepare('DELETE FROM turns WHERE startTs < ?').run(turnCutoff).changes ?? 0);
  return pruned;
}

function reclassifyAnalyticsRows(db: Database, classifierVersion: number): number {
  const stale = castRows<{ id: string; data: string }>(
    db.prepare('SELECT id, data FROM executions WHERE classifier <> ?').all(classifierVersion)
  );
  if (stale.length === 0) return 0;
  const update = db.prepare('UPDATE executions SET signature = ?, classifier = ?, data = ? WHERE id = ?');
  let count = 0;
  for (const row of stale) {
    try {
      const record = JSON.parse(row.data) as ExecutionRecord;
      if (!record || typeof record !== 'object' || !record.facts) continue;
      record.derived = deriveOutcome(record.facts);
      update.run(record.derived.signature, record.derived.classifier, JSON.stringify(record), row.id);
      count++;
    } catch {
      continue;
    }
  }
  return count;
}

function summarizeAnalyticsDb(
  db: Database,
  classifierVersion: number,
  eagerLimit: number
): Omit<AnalyticsOpenResult, 'available' | 'pruned' | 'reclassified'> {
  const meta = readAnalyticsMeta(db, classifierVersion);
  const stats = db
    .prepare('SELECT COUNT(*) AS n, MIN(ts) AS minTs FROM executions')
    .get() as { n: number; minTs: number | null };
  const turnRows = castRows<{ data: string }>(
    db.prepare('SELECT data FROM turns ORDER BY startTs ASC, id ASC').all()
  );
  const turns: StoredTurnRecord[] = [];
  for (const row of turnRows) {
    try {
      turns.push(JSON.parse(row.data) as StoredTurnRecord);
    } catch {
      continue;
    }
  }
  let records: ExecutionRecord[] | null = null;
  if (stats.n <= eagerLimit) {
    const execRows = castRows<{ data: string }>(
      db.prepare('SELECT data FROM executions ORDER BY ts ASC, id ASC').all()
    );
    records = [];
    for (const row of execRows) {
      try {
        records.push(JSON.parse(row.data) as ExecutionRecord);
      } catch {
        continue;
      }
    }
  }
  return {
    meta,
    executionCount: stats.n,
    turnCount: turns.length,
    retainedFirstTs: stats.minTs,
    turns,
    records
  };
}

function stripJsonlKind<T>(line: Record<string, unknown>): T {
  const { k: _k, ...rest } = line;
  return rest as T;
}

function readLegacyMetaBackfilled(metaPath: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!existsSync(metaPath)) return out;
  try {
    const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as { backfilled?: unknown };
    if (rawMeta && typeof rawMeta === 'object' && rawMeta.backfilled && typeof rawMeta.backfilled === 'object' && !Array.isArray(rawMeta.backfilled)) {
      for (const [sid, count] of Object.entries(rawMeta.backfilled as Record<string, unknown>)) {
        if (typeof count === 'number' && Number.isFinite(count)) {
          out[sid] = count;
        }
      }
    }
    return out;
  } catch {
    return out;
  }
}

function migrateAnalyticsJsonl(
  db: Database,
  jsonlPath: string,
  metaPath: string | undefined,
  nowMs: number,
  retention: AnalyticsRetentionPolicy,
  classifierVersion: number,
  eagerLimit: number
): AnalyticsMigrateResult {
  const upsertExec = db.prepare(
    `INSERT OR REPLACE INTO executions(id, sessionId, ts, signature, classifier, data)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const upsertTurn = db.prepare(
    `INSERT OR REPLACE INTO turns(id, sessionId, turn, startTs, ingest, data)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  let importedExecutions = 0;
  let importedTurns = 0;
  let reclassified = 0;
  let skippedLines = 0;

  const processLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      skippedLines++;
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') {
      skippedLines++;
      return;
    }
    if (parsed.k === 'x') {
      const rec = stripJsonlKind<ExecutionRecord>(parsed);
      if (!rec.facts || typeof rec.facts !== 'object' || typeof rec.ts !== 'number') {
        skippedLines++;
        return;
      }
      if (!rec.derived || rec.derived.classifier !== classifierVersion) {
        rec.derived = deriveOutcome(rec.facts);
        reclassified++;
      }
      upsertExec.run(rec.id, rec.sessionId, rec.ts, rec.derived.signature, rec.derived.classifier, JSON.stringify(rec));
      importedExecutions++;
    } else if (parsed.k === 't') {
      const turn = stripJsonlKind<StoredTurnRecord>(parsed);
      if (typeof turn.startTs !== 'number' || typeof turn.turn !== 'number') {
        skippedLines++;
        return;
      }
      upsertTurn.run(turn.id, turn.sessionId, turn.turn, turn.startTs, turn.ingest, JSON.stringify(turn));
      importedTurns++;
    }
  };

  let pruned = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (existsSync(jsonlPath)) {
      const fd = openSync(jsonlPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(ANALYTICS_MIGRATE_CHUNK_BYTES);
        let leftover = '';
        for (;;) {
          const bytesRead = readSync(fd, buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          const chunk = leftover + buf.toString('utf8', 0, bytesRead);
          let start = 0;
          for (;;) {
            const nl = chunk.indexOf('\n', start);
            if (nl === -1) break;
            processLine(chunk.slice(start, nl));
            start = nl + 1;
          }
          leftover = chunk.slice(start);
        }
        if (leftover.length > 0) processLine(leftover);
      } finally {
        closeSync(fd);
      }
    }

    const existingMeta = readAnalyticsMeta(db, classifierVersion);
    const mergedBackfilled: Record<string, number> = {
      ...existingMeta.backfilled,
      ...(metaPath ? readLegacyMetaBackfilled(metaPath) : {})
    };

    reclassified += reclassifyAnalyticsRows(db, classifierVersion);
    pruned = applyAnalyticsRetention(db, nowMs, retention);
    writeAnalyticsMetaKey(db, 'version', String(ANALYTICS_SCHEMA_VERSION));
    writeAnalyticsMetaKey(db, 'classifierVersion', String(classifierVersion));
    writeAnalyticsMetaKey(db, 'backfilled', JSON.stringify(mergedBackfilled));
    writeAnalyticsMetaKey(db, 'migrated_from_jsonl', '1');
    db.exec('COMMIT');
  } catch (error) {
    tryExec(db, 'ROLLBACK');
    throw error;
  }

  const summary = summarizeAnalyticsDb(db, classifierVersion, eagerLimit);
  return {
    importedExecutions,
    importedTurns,
    reclassified,
    pruned,
    skippedLines,
    ...summary
  };
}

export function handleAnalyticsOp<K extends Extract<SqliteOp, `analytics.${string}`>>(
  op: K,
  params: SqliteOpMap[K]['params']
): SqliteOpMap[K]['result'] {
  switch (op) {
    case 'analytics.open': {
      const p = params as SqliteOpMap['analytics.open']['params'];
      const db = ensureAnalyticsDbOpen(p.dbPath);
      let reclassified = 0;
      let pruned = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        reclassified = reclassifyAnalyticsRows(db, p.classifierVersion);
        pruned = applyAnalyticsRetention(db, p.nowMs, p.retention);
        const currentMeta = readAnalyticsMeta(db, p.classifierVersion);
        if (currentMeta.classifierVersion !== p.classifierVersion || !db.prepare("SELECT 1 FROM meta WHERE key = 'classifierVersion'").get()) {
          writeAnalyticsMetaKey(db, 'version', String(ANALYTICS_SCHEMA_VERSION));
          writeAnalyticsMetaKey(db, 'classifierVersion', String(p.classifierVersion));
        }
        db.exec('COMMIT');
      } catch (error) {
        tryExec(db, 'ROLLBACK');
        throw error;
      }
      const summary = summarizeAnalyticsDb(db, p.classifierVersion, p.eagerLimit);
      return { available: true, pruned, reclassified, ...summary } as SqliteOpMap[K]['result'];
    }
    case 'analytics.close': {
      const p = params as SqliteOpMap['analytics.close']['params'];
      return closeAnalyticsDb(p.dbPath) as SqliteOpMap[K]['result'];
    }
    case 'analytics.migrateJsonl': {
      const p = params as SqliteOpMap['analytics.migrateJsonl']['params'];
      const db = ensureAnalyticsDbOpen(p.dbPath);
      return migrateAnalyticsJsonl(
        db,
        p.jsonlPath,
        p.metaPath,
        p.nowMs,
        p.retention,
        p.classifierVersion,
        p.eagerLimit
      ) as SqliteOpMap[K]['result'];
    }
    case 'analytics.appendBatch': {
      const p = params as SqliteOpMap['analytics.appendBatch']['params'];
      if (p.executions.length === 0 && p.turns.length === 0) {
        return { insertedExecutions: 0, upsertedTurns: 0 } as SqliteOpMap[K]['result'];
      }
      const db = ensureAnalyticsDbOpen(p.dbPath);
      let insertedExecutions = 0;
      let upsertedTurns = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (p.executions.length > 0) {
          const insertExec = db.prepare(
            `INSERT OR IGNORE INTO executions(id, sessionId, ts, signature, classifier, data)
             VALUES (?, ?, ?, ?, ?, ?)`
          );
          for (const rec of p.executions) {
            const res = insertExec.run(
              rec.id,
              rec.sessionId,
              rec.ts,
              rec.derived.signature,
              rec.derived.classifier,
              JSON.stringify(rec)
            );
            insertedExecutions += Number(res.changes ?? 0);
          }
        }
        if (p.turns.length > 0) {
          const upsertTurn = db.prepare(
            `INSERT OR REPLACE INTO turns(id, sessionId, turn, startTs, ingest, data)
             VALUES (?, ?, ?, ?, ?, ?)`
          );
          for (const turn of p.turns) {
            upsertTurn.run(turn.id, turn.sessionId, turn.turn, turn.startTs, turn.ingest, JSON.stringify(turn));
            upsertedTurns++;
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        tryExec(db, 'ROLLBACK');
        throw error;
      }
      return { insertedExecutions, upsertedTurns } as SqliteOpMap[K]['result'];
    }
    case 'analytics.setBackfilled': {
      const p = params as SqliteOpMap['analytics.setBackfilled']['params'];
      const db = ensureAnalyticsDbOpen(p.dbPath);
      db.exec('BEGIN IMMEDIATE');
      try {
        const meta = readAnalyticsMeta(db, 0);
        meta.backfilled[p.sessionId] = p.count;
        writeAnalyticsMetaKey(db, 'backfilled', JSON.stringify(meta.backfilled));
        db.exec('COMMIT');
      } catch (error) {
        tryExec(db, 'ROLLBACK');
        throw error;
      }
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'analytics.query': {
      const p = params as SqliteOpMap['analytics.query']['params'];
      if (p.ids && p.ids.length === 0) return { records: [] } as SqliteOpMap[K]['result'];
      const db = ensureAnalyticsDbOpen(p.dbPath);
      const clauses: string[] = [];
      const args: Array<string | number> = [];
      if (p.ids && p.ids.length > 0) {
        clauses.push(`id IN (${p.ids.map(() => '?').join(',')})`);
        args.push(...p.ids);
      }
      if (p.signature !== undefined) {
        clauses.push('signature = ?');
        args.push(p.signature);
      }
      if (p.sessionId !== undefined) {
        clauses.push('sessionId = ?');
        args.push(p.sessionId);
      }
      if (p.days && p.days > 0) {
        clauses.push('ts >= ?');
        args.push(p.nowMs - p.days * 86_400_000);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Math.max(1, Math.min(Math.floor(p.limit ?? 50), 2000));
      const rows = castRows<{ data: string }>(
        db.prepare(`SELECT data FROM executions ${where} ORDER BY ts DESC, id DESC LIMIT ?`).all(...args, limit)
      );
      const records: ExecutionRecord[] = [];
      for (const row of rows) {
        try {
          records.push(JSON.parse(row.data) as ExecutionRecord);
        } catch {
          continue;
        }
      }
      return { records } as SqliteOpMap[K]['result'];
    }
    case 'analytics.loadAll': {
      const p = params as SqliteOpMap['analytics.loadAll']['params'];
      const db = ensureAnalyticsDbOpen(p.dbPath);
      const execRows = castRows<{ data: string }>(
        db.prepare('SELECT data FROM executions ORDER BY ts ASC, id ASC').all()
      );
      const turnRows = castRows<{ data: string }>(
        db.prepare('SELECT data FROM turns ORDER BY startTs ASC, id ASC').all()
      );
      const minRow = db.prepare('SELECT MIN(ts) AS minTs FROM executions').get() as { minTs: number | null };
      const records: ExecutionRecord[] = [];
      for (const row of execRows) {
        try {
          records.push(JSON.parse(row.data) as ExecutionRecord);
        } catch {
          continue;
        }
      }
      const turns: StoredTurnRecord[] = [];
      for (const row of turnRows) {
        try {
          turns.push(JSON.parse(row.data) as StoredTurnRecord);
        } catch {
          continue;
        }
      }
      return { records, turns, retainedFirstTs: minRow.minTs } as SqliteOpMap[K]['result'];
    }
  }
}
