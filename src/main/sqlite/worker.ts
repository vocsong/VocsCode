/**
 * Shared Node `worker_threads` SQLite worker owning `node:sqlite` (`DatabaseSync`) connections
 * for `search.db`, `intelligence/memory.db` and `analytics-executions.db`.
 *
 * Runs synchronous SQLite queries off Electron's UI thread while preserving every SQL invariant:
 *   - Search: FTS5 tables/triggers, `files` coverage, BM25 ranking, per-session hit caps.
 *   - Memory: `scope before search` in SQL WHERE clauses, `forget means gone` tombstones +
 *     `secure_delete = ON`, state machine checks, and content-free audit rows.
 *
 * This file only dispatches requests and closes the databases. Each database's code lives in
 * `worker-search.ts`, `worker-memory.ts` or `worker-analytics.ts`; all of it runs on this one thread.
 *
 * No Electron imports. Kept Node-22-type-stripping-safe (erasable TS only).
 */
import { parentPort } from 'node:worker_threads';
import {
  SqliteWorkerError,
  type SqliteErrorCode,
  type SqliteOp,
  type SqliteOpMap,
  type SqliteRequest,
  type SqliteResponse,
  type SqliteWorkerReadyMessage
} from './protocol';
import { analyticsDbs, handleAnalyticsOp } from './worker-analytics';
import { DatabaseSync, checkpointAndClose } from './worker-db';
import { handleMemoryOp, memoryDbs } from './worker-memory';
import { handleSearchOp, searchDbs } from './worker-search';

const startedAt = Date.now();

function closeAllDbs(): string[] {
  const closed: string[] = [];
  for (const [dbPath, handle] of searchDbs) {
    handle.statements.clear();
    checkpointAndClose(handle.db);
    closed.push(dbPath);
  }
  searchDbs.clear();
  for (const [dbPath, db] of memoryDbs) {
    checkpointAndClose(db);
    closed.push(dbPath);
  }
  memoryDbs.clear();
  for (const [dbPath, db] of analyticsDbs) {
    checkpointAndClose(db);
    closed.push(dbPath);
  }
  analyticsDbs.clear();
  return closed;
}

function executeRequest(req: SqliteRequest): SqliteOpMap[SqliteOp]['result'] {
  if (req.op === 'health') {
    return {
      ok: true,
      sqliteAvailable: DatabaseSync !== null,
      openDbs: [...searchDbs.keys(), ...memoryDbs.keys(), ...analyticsDbs.keys()],
      uptimeMs: Math.max(0, Date.now() - startedAt)
    };
  }
  if (req.op === 'close') {
    const closedDbs = closeAllDbs();
    return { ok: true, closedDbs };
  }
  if (req.op.startsWith('search.')) {
    return handleSearchOp(req.op as Extract<SqliteOp, `search.${string}`>, req.params as never);
  }
  if (req.op.startsWith('memory.')) {
    return handleMemoryOp(req.op as Extract<SqliteOp, `memory.${string}`>, req.params as never);
  }
  if (req.op.startsWith('analytics.')) {
    return handleAnalyticsOp(req.op as Extract<SqliteOp, `analytics.${string}`>, req.params as never);
  }
  throw new SqliteWorkerError('INVALID_REQUEST', `Unknown SQLite worker operation: ${String((req as { op?: unknown }).op)}`);
}

function errorCodeOf(error: unknown): SqliteErrorCode {
  if (error instanceof SqliteWorkerError) return error.code;
  return 'SQLITE_ERROR';
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const port = parentPort;
if (port) {
  port.on('message', (raw: unknown) => {
    const req = raw as SqliteRequest;
    const t0 = performance.now();
    try {
      const result = executeRequest(req);
      const durationMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);
      const response: SqliteResponse = { id: req.id, ok: true, durationMs, result };
      port.postMessage(response);
    } catch (error) {
      const durationMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);
      const response: SqliteResponse = {
        id: req.id,
        ok: false,
        durationMs,
        code: errorCodeOf(error),
        message: errorMessageOf(error)
      };
      port.postMessage(response);
    }
  });

  const ready: SqliteWorkerReadyMessage = {
    type: 'ready',
    sqliteAvailable: DatabaseSync !== null
  };
  port.postMessage(ready);
}
