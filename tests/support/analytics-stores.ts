/** Analytics stores and execution logs in folders of their own, closed before those folders go. */
import { promises as fs } from 'node:fs';
import { AnalyticsStore, type AnalyticsDeps } from '../../src/main/analytics';
import { ExecutionLog, type ExecutionLogDeps } from '../../src/main/analytics-executions';
import { SqliteWorkerHost } from '../../src/main/sqlite/host';

const open: { whenBackfilled?(): Promise<void>; flush(): Promise<void>; close?(): Promise<void> }[] = [];
let sharedWorker: SqliteWorkerHost | null = null;

function getSharedWorker(): SqliteWorkerHost {
  if (!sharedWorker || sharedWorker.state === 'closed' || sharedWorker.state === 'closing') {
    sharedWorker = new SqliteWorkerHost();
  }
  return sharedWorker;
}

export function openStore(userData: string, deps: AnalyticsDeps): AnalyticsStore {
  const effectiveDeps: AnalyticsDeps = deps.worker || deps.executionLog?.disableSqlite
    ? deps
    : { ...deps, worker: getSharedWorker() };
  const store = new AnalyticsStore(userData, effectiveDeps);
  open.push(store);
  return store;
}

export function openLog(userData: string, deps: ExecutionLogDeps): ExecutionLog {
  const effectiveDeps: ExecutionLogDeps = deps.worker || deps.disableSqlite
    ? deps
    : { ...deps, worker: getSharedWorker() };
  const log = new ExecutionLog(userData, effectiveDeps);
  open.push(log);
  return log;
}

/** Both write a change half a second later. A write that lands while its folder is being removed fails the removal. */
export async function removeStoreDirs(dirs: readonly string[]): Promise<void> {
  for (const store of open.splice(0)) {
    await store.whenBackfilled?.();
    if (store.close) await store.close();
    else await store.flush();
  }
  if (sharedWorker) {
    const worker = sharedWorker;
    sharedWorker = null;
    await worker.close().catch(() => undefined);
  }
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
}
