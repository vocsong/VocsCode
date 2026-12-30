/** Called once for each job that was running when the app closed. `find` answers running, gone, or unknown when it timed out. */
export async function recover(job, worker) {
  const found = await worker.find(job.id);
  if (found === 'unknown') return { ...job, status: 'reconnecting' };
  if (found === 'gone') await worker.start(job.id);
  return { ...job, status: 'running' };
}
