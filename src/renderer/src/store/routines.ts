import { create } from 'zustand';
import type { RoutinesBridge, RoutineSummary } from '@shared/routines';

export const useRoutines = create<{
  bySession: ReadonlyMap<string, readonly RoutineSummary[]>;
  status: 'loading' | 'ready' | 'error';
}>(() => ({ bySession: new Map(), status: 'loading' }));

export function sessionHasRoutines(sessionId: string | null): boolean {
  return sessionId !== null && !!useRoutines.getState().bySession.get(sessionId)?.length;
}

/** One subscription per desktop window, independent of React mounts and session selection. */
export function connectRoutines(bridge: RoutinesBridge): () => void {
  let live = true;
  let pushed = false;
  const apply = (routines: RoutineSummary[]) => {
    const bySession = new Map<string, RoutineSummary[]>();
    for (const routine of routines) {
      const list = bySession.get(routine.sessionId);
      if (list) list.push(routine);
      else bySession.set(routine.sessionId, [routine]);
    }
    useRoutines.setState({ bySession, status: 'ready' });
  };
  const off = bridge.onChanged((routines) => {
    if (!live) return;
    pushed = true;
    apply(routines);
  });
  // A push may beat the initial IPC reply; don't replace it with an older snapshot.
  void bridge.listAll().then((routines) => {
    if (live && !pushed) apply(routines);
  }, () => {
    if (live && !pushed) useRoutines.setState({ status: 'error' });
  });
  return () => { live = false; off(); };
}
