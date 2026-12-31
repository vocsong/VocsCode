/**
 * What the search, memory and analytics parts of the SQLite worker share: the `node:sqlite`
 * constructor and small connection helpers. It holds no open connections; each part owns its own.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { workerData } from 'node:worker_threads';
import { SqliteWorkerError, type SqliteWorkerData } from './protocol';

type DatabaseSyncCtor = typeof import('node:sqlite').DatabaseSync;
export type Database = InstanceType<DatabaseSyncCtor>;
export type Statement = ReturnType<Database['prepare']>;

const require_ = createRequire(import.meta.url);
const initData = (workerData && typeof workerData === 'object' ? workerData : {}) as SqliteWorkerData;

export const DatabaseSync: DatabaseSyncCtor | null = (() => {
  if (initData.simulateUnavailable === true) return null;
  try {
    const mod = require_('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor };
    return typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
})();

export function normalizeDbPath(dbPath: string): string {
  return path.resolve(dbPath);
}

export function requireSqlite(): DatabaseSyncCtor {
  if (!DatabaseSync) {
    throw new SqliteWorkerError('SQLITE_UNAVAILABLE', 'node:sqlite is unavailable in this runtime.');
  }
  return DatabaseSync;
}

export function castRows<T>(rows: unknown): T[] {
  return rows as T[];
}

export function tryExec(db: Database, sql: string): boolean {
  try {
    db.exec(sql);
    return true;
  } catch {
    return false;
  }
}

export function tryClose(db: Database): boolean {
  try {
    db.close();
    return true;
  } catch {
    return false;
  }
}

export function checkpointAndClose(db: Database): void {
  tryExec(db, 'PRAGMA wal_checkpoint(TRUNCATE)');
  tryClose(db);
}
