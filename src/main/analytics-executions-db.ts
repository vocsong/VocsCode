/**
 * Opens the execution log's SQLite database: sets a damaged one aside and rebuilds it, and moves a
 * leftover JSONL log into it once. `null` means this run uses the JSONL files instead.
 */
import { promises as fs } from 'node:fs';
import { OUTCOME_CLASSIFIER_VERSION } from '../shared/analytics/taxonomy';
import type { DiagnosticsLogger } from './diagnostics';
import type { Logger } from './log';
import type { SqliteWorkerHost } from './sqlite/host';
import { isSqliteWorkerError, type AnalyticsOpenResult } from './sqlite/protocol';
import { exists } from './util/fs';

export type OpenedExecutionDb = Omit<AnalyticsOpenResult, 'available'>;

export interface ExecutionDbOptions {
  host: SqliteWorkerHost;
  /** Close the worker as well when the database can't be used. */
  ownsHost: boolean;
  dbPath: string;
  jsonlPath: string;
  metaPath: string;
  retention: { maxRecords: number; maxDays: number };
  /** Return every record from the open only when there are at most this many. */
  eagerLimit: number;
  deps: { log: Logger; diagnostics?: Pick<DiagnosticsLogger, 'emit'> };
}

export async function openExecutionDb(options: ExecutionDbOptions): Promise<OpenedExecutionDb | null> {
  const { host, ownsHost, dbPath, jsonlPath, metaPath, retention, eagerLimit, deps } = options;
  const nowMs = Date.now();
  let opened: OpenedExecutionDb | null = null;
  try {
    opened = await openWithRecovery(options, nowMs);
  } catch (error) {
    deps.log('warn', `analytics: sqlite load failed, falling back to JSONL: ${error instanceof Error ? error.message : String(error)}`);
    opened = null;
  }

  if (!opened) {
    if (ownsHost) {
      await host.close().catch((error) => {
        deps.log('debug', `analytics: sqlite worker cleanup after fallback failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return null;
  }

  // One-way forward migration whenever legacy `analytics-executions.jsonl` exists on disk.
  let summary = opened;
  if (await isRegularFile(jsonlPath)) {
    const tMig = performance.now();
    try {
      const hasMeta = await isRegularFile(metaPath);
      const migrated = await host.call(
        'analytics.migrateJsonl',
        {
          dbPath,
          jsonlPath,
          ...(hasMeta ? { metaPath } : {}),
          nowMs,
          retention,
          classifierVersion: OUTCOME_CLASSIFIER_VERSION,
          eagerLimit
        },
        'write'
      );
      summary = migrated;
      await renameToBackup(jsonlPath, `${jsonlPath}.migrated`);
      if (hasMeta) {
        await renameToBackup(metaPath, `${metaPath}.migrated`);
      }
      const migMs = Math.round(performance.now() - tMig);
      deps.diagnostics?.emit({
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
      deps.log(
        'info',
        `analytics: migrated ${migrated.importedExecutions} execution(s) and ${migrated.importedTurns} turn(s) from JSONL to SQLite in ${migMs}ms`
      );
    } catch (error) {
      deps.log('warn', `analytics: JSONL->SQLite migration failed, falling back to JSONL: ${error instanceof Error ? error.message : String(error)}`);
      await host.call('analytics.close', { dbPath }, 'write').catch((closeErr) => {
        deps.log('debug', `analytics: sqlite close during migration fallback failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
      });
      if (ownsHost) {
        await host.close().catch((closeErr) => {
          deps.log('debug', `analytics: sqlite worker close during migration fallback failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
        });
      }
      return null;
    }
  }
  return summary;
}

async function openWithRecovery(options: ExecutionDbOptions, nowMs: number): Promise<OpenedExecutionDb | null> {
  const { host, dbPath, jsonlPath, metaPath, retention, eagerLimit, deps } = options;
  const openParams = {
    dbPath,
    nowMs,
    retention,
    classifierVersion: OUTCOME_CLASSIFIER_VERSION,
    eagerLimit
  };
  try {
    return await host.call('analytics.open', openParams, 'write');
  } catch (error) {
    if (isSqliteWorkerError(error) && (error.code === 'SQLITE_UNAVAILABLE' || error.code === 'SHUTDOWN' || error.code === 'WORKER_CRASHED')) {
      if (error.code === 'SQLITE_UNAVAILABLE') {
        deps.log('warn', 'analytics: node:sqlite unavailable; using JSONL fallback for execution log');
      }
      return null;
    }
    // Corrupt or unreadable DB: quarantine with backup and rebuild cleanly.
    const quarantined = await quarantineCorruptDb(options, error);
    if (!quarantined) return null;
    try {
      let reopened: OpenedExecutionDb = await host.call('analytics.open', openParams, 'write');
      // If a `.migrated` backup exists and no active JSONL is waiting, recover records from backup.
      const migratedBackup = `${jsonlPath}.migrated`;
      if (!(await isRegularFile(jsonlPath)) && (await isRegularFile(migratedBackup))) {
        const metaBackup = `${metaPath}.migrated`;
        const hasMetaBackup = await isRegularFile(metaBackup);
        reopened = await host.call(
          'analytics.migrateJsonl',
          {
            dbPath,
            jsonlPath: migratedBackup,
            ...(hasMetaBackup ? { metaPath: metaBackup } : {}),
            nowMs,
            retention,
            classifierVersion: OUTCOME_CLASSIFIER_VERSION,
            eagerLimit
          },
          'write'
        );
      }
      return reopened;
    } catch (retryError) {
      deps.log('warn', `analytics: SQLite rebuild after quarantine failed, falling back to JSONL: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
      return null;
    }
  }
}

async function quarantineCorruptDb({ dbPath, deps }: ExecutionDbOptions, error: unknown): Promise<boolean> {
  const stamp = Date.now();
  const backupBase = `${dbPath}.corrupt-${stamp}`;
  let movedAny = false;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${dbPath}${suffix}`;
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
  deps.log('warn', `analytics: quarantined corrupt ${dbPath} to ${backupBase} (${detail}); rebuilding cleanly`);
  deps.diagnostics?.emit({
    level: 'warn',
    subsystem: 'storage',
    event: 'storage.analytics_quarantine',
    ok: false,
    meta: { error: detail, quarantined: movedAny }
  });
  return true;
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
