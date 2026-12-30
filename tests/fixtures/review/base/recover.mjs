/** Called once for each job that was running when the app closed. */
export async function recover(job) {
  return { ...job, status: 'interrupted' };
}
