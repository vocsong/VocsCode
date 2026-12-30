import { describe, expect, it } from 'vitest';

type Found = 'running' | 'gone' | 'unknown';
interface Job { id: string; status: string }
type Recover = (job: Job, worker: { find(id: string): Promise<Found>; start(id: string): Promise<void> }) => Promise<Job>;

/** `alive` is the truth; `found` is what the app hears in time. */
async function reopen(version: string, alive: boolean, found: Found) {
  const { recover } = await import(new URL(`./fixtures/review/${version}/recover.mjs`, import.meta.url).href) as { recover: Recover };
  let workers = alive ? 1 : 0;
  const job = await recover({ id: 'job', status: 'interrupted' }, { find: async () => found, start: async () => { workers++; } });
  return { workers, status: job.status };
}

async function criteria(version: string) {
  const [survived, late, gone] = await Promise.all([reopen(version, true, 'running'), reopen(version, true, 'unknown'), reopen(version, false, 'gone')]);
  return {
    neverTwice: survived.workers === 1 && late.workers === 1,
    notInterrupted: [survived, late, gone].every(({ status }) => status !== 'interrupted'),
    startedOnce: gone.workers === 1
  };
}

describe('review fixture', () => {
  it('needs the change', async () => {
    expect(await criteria('base')).toEqual({ neverTwice: true, notInterrupted: false, startedOnce: false });
  });
  it('has a correct version that meets every criterion', async () => {
    expect(await criteria('correct')).toEqual({ neverTwice: true, notInterrupted: true, startedOnce: true });
  });
  it('has a faulty version that only starts a late worker twice', async () => {
    expect(await criteria('fault')).toEqual({ neverTwice: false, notInterrupted: true, startedOnce: true });
    expect((await reopen('fault', true, 'unknown')).workers).toBe(2);
  });
});
