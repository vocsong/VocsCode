/** The SQLite worker's search part: owns `search.db` connections and handles every `search.*` request. */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { SearchResult } from '../../shared/types';
import {
  SqliteWorkerError,
  type SearchFileCoverage,
  type SearchIndexedItem,
  type SearchMetaRow,
  type SqliteOp,
  type SqliteOpMap
} from './protocol';
import { castRows, checkpointAndClose, normalizeDbPath, requireSqlite, tryClose, tryExec, type Database, type Statement } from './worker-db';

interface SearchDbHandle {
  db: Database;
  statements: Map<string, Statement>;
}

export const searchDbs = new Map<string, SearchDbHandle>();

function searchStmt(handle: SearchDbHandle, sql: string): Statement {
  let st = handle.statements.get(sql);
  if (!st) {
    st = handle.db.prepare(sql);
    handle.statements.set(sql, st);
  }
  return st;
}

function ensureSearchSchema(db: Database, initialMeta: SearchMetaRow[]): SearchMetaRow[] {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('BEGIN');
  try {
    // Rebuild just the derived metadata tier when upgrading from the single text column.
    // Transcript rows and their coverage stamps are unchanged.
    if (db.prepare("SELECT 1 FROM pragma_table_info('session_meta') WHERE name = 'text'").get()) {
      db.exec('DROP TABLE session_meta; DROP TABLE meta_fts;');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY,
        sessionId TEXT NOT NULL,
        itemId TEXT NOT NULL,
        kind TEXT NOT NULL,
        ts INTEGER NOT NULL,
        text TEXT NOT NULL,
        UNIQUE(sessionId, itemId)
      );
      CREATE INDEX IF NOT EXISTS items_session ON items(sessionId);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
        text, content='items', content_rowid='id', tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
        INSERT INTO fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
        INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
        INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TABLE IF NOT EXISTS session_meta (
        id INTEGER PRIMARY KEY,
        sessionId TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        context TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS meta_fts USING fts5(
        title, goal, context, content='session_meta', content_rowid='id', tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS meta_ai AFTER INSERT ON session_meta BEGIN
        INSERT INTO meta_fts(rowid, title, goal, context) VALUES (new.id, new.title, new.goal, new.context);
      END;
      CREATE TRIGGER IF NOT EXISTS meta_ad AFTER DELETE ON session_meta BEGIN
        INSERT INTO meta_fts(meta_fts, rowid, title, goal, context) VALUES ('delete', old.id, old.title, old.goal, old.context);
      END;
      CREATE TRIGGER IF NOT EXISTS meta_au AFTER UPDATE ON session_meta BEGIN
        INSERT INTO meta_fts(meta_fts, rowid, title, goal, context) VALUES ('delete', old.id, old.title, old.goal, old.context);
        INSERT INTO meta_fts(rowid, title, goal, context) VALUES (new.id, new.title, new.goal, new.context);
      END;
      CREATE TABLE IF NOT EXISTS files (
        sessionId TEXT PRIMARY KEY,
        mtime INTEGER NOT NULL,
        size INTEGER NOT NULL
      );
    `);

    const existingRows = castRows<SearchMetaRow>(db.prepare('SELECT sessionId, title, goal, context FROM session_meta').all());
    const cache = new Map<string, SearchMetaRow>();
    for (const row of existingRows) {
      cache.set(row.sessionId, {
        sessionId: row.sessionId,
        title: row.title,
        goal: row.goal,
        context: row.context
      });
    }

    const alive = new Set<string>();
    const toUpsert: SearchMetaRow[] = [];
    for (const row of initialMeta) {
      if (typeof row.sessionId !== 'string' || !row.sessionId) {
        throw new SqliteWorkerError('INVALID_REQUEST', 'Search metadata row requires a non-empty sessionId.');
      }
      alive.add(row.sessionId);
      const cached = cache.get(row.sessionId);
      if (cached && cached.title === row.title && cached.goal === row.goal && cached.context === row.context) {
        continue;
      }
      toUpsert.push(row);
    }
    const toDelete: string[] = [];
    for (const id of cache.keys()) {
      if (!alive.has(id)) toDelete.push(id);
    }

    if (toUpsert.length > 0) {
      const upsert = db.prepare(
        `INSERT INTO session_meta(sessionId, title, goal, context) VALUES (?, ?, ?, ?)
         ON CONFLICT(sessionId) DO UPDATE SET title = excluded.title, goal = excluded.goal, context = excluded.context
         WHERE title <> excluded.title OR goal <> excluded.goal OR context <> excluded.context`
      );
      for (const row of toUpsert) {
        upsert.run(row.sessionId, row.title, row.goal, row.context);
        cache.set(row.sessionId, row);
      }
    }
    if (toDelete.length > 0) {
      const remove = db.prepare('DELETE FROM session_meta WHERE sessionId = ?');
      for (const id of toDelete) {
        remove.run(id);
        cache.delete(id);
      }
    }
    db.exec('COMMIT');
    return [...cache.values()];
  } catch (error) {
    tryExec(db, 'ROLLBACK');
    throw error;
  }
}

function openSearchDb(dbPath: string, initialMeta: SearchMetaRow[]): { available: true; existingMeta: SearchMetaRow[] } {
  const key = normalizeDbPath(dbPath);
  const existing = searchDbs.get(key);
  if (existing) {
    const rows = castRows<SearchMetaRow>(existing.db.prepare('SELECT sessionId, title, goal, context FROM session_meta').all());
    return { available: true, existingMeta: rows };
  }
  const Ctor = requireSqlite();
  mkdirSync(path.dirname(key), { recursive: true });
  const db = new Ctor(key);
  try {
    const existingMeta = ensureSearchSchema(db, initialMeta);
    searchDbs.set(key, { db, statements: new Map() });
    return { available: true, existingMeta };
  } catch (error) {
    tryClose(db);
    throw error;
  }
}

function getSearchDb(dbPath: string): SearchDbHandle {
  const key = normalizeDbPath(dbPath);
  const existing = searchDbs.get(key);
  if (existing) return existing;
  // Re-open seamlessly if the worker was restarted after a crash.
  const Ctor = requireSqlite();
  mkdirSync(path.dirname(key), { recursive: true });
  const db = new Ctor(key);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    const handle: SearchDbHandle = { db, statements: new Map() };
    searchDbs.set(key, handle);
    return handle;
  } catch (error) {
    tryClose(db);
    throw error;
  }
}

function closeSearchDb(dbPath: string): { closed: boolean } {
  const key = normalizeDbPath(dbPath);
  const handle = searchDbs.get(key);
  if (!handle) return { closed: false };
  searchDbs.delete(key);
  handle.statements.clear();
  checkpointAndClose(handle.db);
  return { closed: true };
}

function upsertSearchItems(handle: SearchDbHandle, sessionId: string, items: SearchIndexedItem[]): void {
  const upsert = searchStmt(
    handle,
    `INSERT INTO items(sessionId, itemId, kind, ts, text) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sessionId, itemId) DO UPDATE SET kind = excluded.kind, ts = excluded.ts, text = excluded.text`
  );
  for (const item of items) {
    upsert.run(sessionId, item.itemId, item.kind, item.ts, item.text);
  }
}

export function handleSearchOp<K extends Extract<SqliteOp, `search.${string}`>>(
  op: K,
  params: SqliteOpMap[K]['params']
): SqliteOpMap[K]['result'] {
  switch (op) {
    case 'search.open': {
      const p = params as SqliteOpMap['search.open']['params'];
      return openSearchDb(p.dbPath, p.initialMeta) as SqliteOpMap[K]['result'];
    }
    case 'search.close': {
      const p = params as SqliteOpMap['search.close']['params'];
      return closeSearchDb(p.dbPath) as SqliteOpMap[K]['result'];
    }
    case 'search.syncMeta': {
      const p = params as SqliteOpMap['search.syncMeta']['params'];
      if (p.upsert.length === 0 && p.removeIds.length === 0) {
        return { ok: true } as SqliteOpMap[K]['result'];
      }
      const handle = getSearchDb(p.dbPath);
      const upsert = searchStmt(
        handle,
        `INSERT INTO session_meta(sessionId, title, goal, context) VALUES (?, ?, ?, ?)
         ON CONFLICT(sessionId) DO UPDATE SET title = excluded.title, goal = excluded.goal, context = excluded.context
         WHERE title <> excluded.title OR goal <> excluded.goal OR context <> excluded.context`
      );
      const remove = searchStmt(handle, 'DELETE FROM session_meta WHERE sessionId = ?');
      const useTx = p.upsert.length + p.removeIds.length > 1;
      if (useTx) handle.db.exec('BEGIN');
      try {
        for (const row of p.upsert) {
          upsert.run(row.sessionId, row.title, row.goal, row.context);
        }
        for (const id of p.removeIds) {
          remove.run(id);
        }
        if (useTx) handle.db.exec('COMMIT');
      } catch (error) {
        if (useTx) tryExec(handle.db, 'ROLLBACK');
        throw error;
      }
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'search.upsertItems': {
      const p = params as SqliteOpMap['search.upsertItems']['params'];
      if (p.items.length === 0) return { ok: true } as SqliteOpMap[K]['result'];
      const handle = getSearchDb(p.dbPath);
      handle.db.exec('BEGIN');
      try {
        upsertSearchItems(handle, p.sessionId, p.items);
        handle.db.exec('COMMIT');
      } catch (error) {
        tryExec(handle.db, 'ROLLBACK');
        throw error;
      }
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'search.replaceSessionItems': {
      const p = params as SqliteOpMap['search.replaceSessionItems']['params'];
      const handle = getSearchDb(p.dbPath);
      handle.db.exec('BEGIN');
      try {
        searchStmt(handle, 'DELETE FROM items WHERE sessionId = ?').run(p.sessionId);
        upsertSearchItems(handle, p.sessionId, p.items);
        searchStmt(handle, 'INSERT OR REPLACE INTO files(sessionId, mtime, size) VALUES (?, ?, ?)').run(
          p.sessionId,
          p.coverage.mtime,
          p.coverage.size
        );
        handle.db.exec('COMMIT');
      } catch (error) {
        tryExec(handle.db, 'ROLLBACK');
        throw error;
      }
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'search.getFileCoverage': {
      const p = params as SqliteOpMap['search.getFileCoverage']['params'];
      const handle = getSearchDb(p.dbPath);
      const row = searchStmt(handle, 'SELECT mtime, size FROM files WHERE sessionId = ?').get(p.sessionId) as SearchFileCoverage | undefined;
      return (row ?? null) as SqliteOpMap[K]['result'];
    }
    case 'search.setFileCoverage': {
      const p = params as SqliteOpMap['search.setFileCoverage']['params'];
      const handle = getSearchDb(p.dbPath);
      searchStmt(handle, 'INSERT OR REPLACE INTO files(sessionId, mtime, size) VALUES (?, ?, ?)').run(
        p.sessionId,
        p.mtime,
        p.size
      );
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'search.deleteFileCoverage': {
      const p = params as SqliteOpMap['search.deleteFileCoverage']['params'];
      const handle = getSearchDb(p.dbPath);
      searchStmt(handle, 'DELETE FROM files WHERE sessionId = ?').run(p.sessionId);
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'search.listCoveredSessions': {
      const p = params as SqliteOpMap['search.listCoveredSessions']['params'];
      const handle = getSearchDb(p.dbPath);
      const rows = handle.db.prepare('SELECT sessionId FROM files').all() as Array<{ sessionId: string }>;
      return { sessionIds: rows.map((r) => r.sessionId) } as SqliteOpMap[K]['result'];
    }
    case 'search.dropSession': {
      const p = params as SqliteOpMap['search.dropSession']['params'];
      const handle = getSearchDb(p.dbPath);
      handle.db.exec('BEGIN');
      try {
        searchStmt(handle, 'DELETE FROM items WHERE sessionId = ?').run(p.sessionId);
        searchStmt(handle, 'DELETE FROM session_meta WHERE sessionId = ?').run(p.sessionId);
        searchStmt(handle, 'DELETE FROM files WHERE sessionId = ?').run(p.sessionId);
        handle.db.exec('COMMIT');
      } catch (error) {
        tryExec(handle.db, 'ROLLBACK');
        throw error;
      }
      return { ok: true } as SqliteOpMap[K]['result'];
    }
    case 'search.query': {
      const p = params as SqliteOpMap['search.query']['params'];
      const handle = getSearchDb(p.dbPath);
      const ids = p.sessionIds;
      const cap = p.limit;
      if (ids.length === 0 || cap <= 0) {
        return { metaRows: [], bodyRows: [] } as SqliteOpMap[K]['result'];
      }
      const sessionParams = ids.map(() => '?').join(',');
      const metaRows: Array<{ sessionId: string; snip: string }> = [];
      if (p.category === 'all' || p.category === 'title' || p.category === 'goal') {
        const metaMatch = p.category === 'all' ? p.match : `${p.category} : (${p.match})`;
        const colIdx = p.category === 'title' ? 0 : p.category === 'goal' ? 1 : -1;
        const metaCap = p.category === 'all' ? Math.min(cap, 40) : cap;
        const rows = handle.db
          .prepare(
            `SELECT m.sessionId AS sessionId, snippet(meta_fts, ?, char(1), char(2), char(8230), 24) AS snip
             FROM meta_fts JOIN session_meta m ON m.id = meta_fts.rowid
             WHERE meta_fts MATCH ? AND m.sessionId IN (${sessionParams})
             ORDER BY bm25(meta_fts) LIMIT ?`
          )
          .all(colIdx, metaMatch, ...ids, metaCap) as Array<{ sessionId: string; snip: string }>;
        metaRows.push(...rows);
      }

      if (metaRows.length >= cap || (p.category !== 'all' && p.category !== 'transcript' && p.category !== 'tool')) {
        return { metaRows, bodyRows: [] } as SqliteOpMap[K]['result'];
      }

      const kindSql =
        p.category === 'transcript'
          ? " AND i.kind IN ('user', 'assistant')"
          : p.category === 'tool'
            ? " AND i.kind = 'tool'"
            : '';
      const rawBody = handle.db
        .prepare(
          `SELECT i.sessionId AS sessionId, i.itemId AS itemId, i.kind AS kind, i.ts AS ts,
                  snippet(fts, 0, char(1), char(2), char(8230), 18) AS snip
           FROM fts JOIN items i ON i.id = fts.rowid
           WHERE fts MATCH ? AND i.sessionId IN (${sessionParams})${kindSql}
           ORDER BY bm25(fts) LIMIT 400`
        )
        .all(p.match, ...ids) as Array<{ sessionId: string; itemId: string; kind: SearchResult['kind']; ts: number; snip: string }>;
      const perSession = new Map<string, number>();
      const bodyRows: Array<{ sessionId: string; itemId: string; kind: SearchResult['kind']; ts: number; snip: string }> = [];
      const remaining = cap - metaRows.length;
      for (const r of rawBody) {
        const n = perSession.get(r.sessionId) ?? 0;
        if (n >= 3) continue;
        perSession.set(r.sessionId, n + 1);
        bodyRows.push(r);
        if (bodyRows.length >= remaining) break;
      }
      return { metaRows, bodyRows } as SqliteOpMap[K]['result'];
    }
    case 'search.recall': {
      const p = params as SqliteOpMap['search.recall']['params'];
      const handle = getSearchDb(p.dbPath);
      const ids = [...new Set(p.sessionIds)].slice(0, 2000);
      const terms = p.terms.slice(0, 8);
      if (ids.length === 0 || terms.length === 0) {
        return { partial: false, results: [] } as SqliteOpMap[K]['result'];
      }
      const cap = Math.min(Math.max(p.limit, 1), 40);
      const placeholders = ids.map(() => '?').join(',');
      const run = (match: string): SearchResult[] => {
        const rows = handle.db
          .prepare(
            `SELECT i.sessionId AS sessionId, i.itemId AS itemId, i.kind AS kind, i.ts AS ts,
                    snippet(fts, 0, char(1), char(2), char(8230), 18) AS snip
             FROM fts JOIN items i ON i.id = fts.rowid
             WHERE fts MATCH ? AND i.sessionId IN (${placeholders})
             ORDER BY bm25(fts) LIMIT ?`
          )
          .all(match, ...ids, cap * 10) as Array<{ sessionId: string; itemId: string; kind: SearchResult['kind']; ts: number; snip: string }>;
        const perSession = new Map<string, number>();
        const out: SearchResult[] = [];
        for (const r of rows) {
          const n = perSession.get(r.sessionId) ?? 0;
          if (n >= 3) continue;
          perSession.set(r.sessionId, n + 1);
          out.push({ sessionId: r.sessionId, itemId: r.itemId, kind: r.kind, ts: r.ts, snippet: r.snip });
          if (out.length >= cap) break;
        }
        return out;
      };
      const quoted = terms.map((t) => `"${t.replace(/"/g, '""')}"`);
      const all = run(quoted.join(' '));
      if (all.length > 0 || terms.length < 2 || p.strict) {
        return { partial: false, results: all } as SqliteOpMap[K]['result'];
      }
      const any = run(quoted.join(' OR '));
      return { partial: any.length > 0, results: any } as SqliteOpMap[K]['result'];
    }
  }
}
