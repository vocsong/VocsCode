/** Analytics stores and execution logs in folders of their own, closed before those folders go. */
import { promises as fs } from 'node:fs';
import { AnalyticsStore } from '../../src/main/analytics';
import { ExecutionLog } from '../../src/main/analytics-executions';

const open: { whenBackfilled?(): Promise<void>; flush(): Promise<void> }[] = [];

export function openStore(...args: ConstructorParameters<typeof AnalyticsStore>): AnalyticsStore {
  const store = new AnalyticsStore(...args);
  open.push(store);
  return store;
}

export function openLog(...args: ConstructorParameters<typeof ExecutionLog>): ExecutionLog {
  const log = new ExecutionLog(...args);
  open.push(log);
  return log;
}

/** Both write a change half a second later. A write that lands while its folder is being removed fails the removal. */
export async function removeStoreDirs(dirs: readonly string[]): Promise<void> {
  for (const store of open.splice(0)) {
    await store.whenBackfilled?.();
    await store.flush();
  }
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
}
