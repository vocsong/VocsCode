/** Portable Builder activity with the desktop supervisor fallback. */
import { useMemo } from 'react';
import { liveBuilderCount } from '../../shared/ongoing';
import { builderCountKey, isBuilderSupervisor, parseBuilderCountKey } from '../../shared/processes';
import { isWeb } from './api';
import { useStore } from './store';

/** Session id → live Builder count. Unrelated process samples don't change the key. */
export function useLiveBuilders(): ReadonlyMap<string, number> {
  const key = useStore((s) => (isWeb ? '' : builderCountKey(s.processSummary?.bySession)));
  const sessions = useStore((s) => s.sessions);
  return useMemo(() => {
    const counts = new Map(parseBuilderCountKey(key));
    for (const session of sessions) {
      const count = liveBuilderCount(session, counts.get(session.id));
      if (count > 0) counts.set(session.id, count);
    }
    return counts;
  }, [key, sessions]);
}

/** Desktop supervisor fallback for one session. The row merges this with its ongoing items. */
export function useSessionBuilders(sessionId: string): number {
  return useStore((s) => (isWeb ? 0 : (s.processSummary?.bySession?.[sessionId]?.filter(isBuilderSupervisor).length ?? 0)));
}
