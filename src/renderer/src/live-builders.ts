/** Live playbook builders per session, read from the desktop-only process summary. */
import { useMemo } from 'react';
import { builderCountKey, isBuilderSupervisor, parseBuilderCountKey } from '../../shared/processes';
import { isWeb } from './api';
import { useStore } from './store';

/**
 * Session id → count of live `builders.mjs _supervise` processes. Re-renders only when a count
 * changes, not on every process sample. Paired web shells never see OS processes, so it is empty there.
 */
export function useLiveBuilders(): ReadonlyMap<string, number> {
  const key = useStore((s) => (isWeb ? '' : builderCountKey(s.processSummary?.bySession)));
  return useMemo(() => parseBuilderCountKey(key), [key]);
}

/** Live builder count for one session; a number, so unrelated process samples don't re-render. */
export function useSessionBuilders(sessionId: string): number {
  return useStore((s) => (isWeb ? 0 : (s.processSummary?.bySession?.[sessionId]?.filter(isBuilderSupervisor).length ?? 0)));
}
