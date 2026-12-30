/** Runs once when the app starts again. The workers stopped together with the app. */
export function afterRestart(workers) {
  return workers.map((worker) => (worker.status === 'running' ? { ...worker, status: 'stopped', badge: 'interrupted' } : worker));
}

/** Runs when the user presses Resume. */
export function resume(worker, now) {
  return { ...worker, status: 'running', badge: null, resumedAt: now };
}
