/**
 * L3 formal checks for the merge queue: bounded fast-check runs of the real `MergeQueue` and `ReviewStore` against a
 * scripted GitHub, not exhaustive proof. Jobs ask, get new commits, lose GitHub's answers, and the app crashes between
 * any two steps, with and without the merge having happened.
 * Once: GitHub never gets a merge for a pull request it has merged, nor two that are open for one target at a time.
 * Cleared: what lands is the commit that was asked for.
 * Order: of those that are ready at the same time, the one with the earlier place goes first.
 * Honest: once GitHub has answered, a record says landed exactly if GitHub merged that commit.
 * Not covered: GitHub's own atomicity, which `expectedHeadOid` relies on, and a second computer. Runs as an ordinary
 * test: its entry in the policy needs an approval of its own.
 */
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { MergeQueue, type QueueDeps } from '../src/main/integration/queue';
import { SETTLES_MS } from '../src/main/integration/operations';
import type { PrFacts } from '../src/main/git/github';
import { ReviewStore } from '../src/main/review/store';
import type { MergeOperation } from '../src/shared/merge-queue';
import { makeTempDir } from './support/temp-dir';
import { removeTree } from '../src/main/util/remove-tree';

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await removeTree(dir); });

const JOBS = [0, 1, 2];
const url = (job: number) => `https://github.com/o/r/pull/${job + 1}`;
const commit = (job: number, version: number) => `${job}${version}`.padEnd(40, 'a');
type Answer = 'yes' | 'no' | 'lost-merged' | 'lost-open' | 'crash-before' | 'crash-merged';
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('merge' as const), job: fc.constantFrom(...JOBS), answer: fc.constantFrom<Answer>('yes', 'no', 'lost-merged', 'lost-open', 'crash-before', 'crash-merged') }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('push' as const), job: fc.constantFrom(...JOBS) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('wait' as const), ms: fc.constantFrom(1000, SETTLES_MS) }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'restart' as const }) }
);

async function model() {
  const dir = makeTempDir('vocs-merge-queue-');
  dirs.push(dir);
  const host = JOBS.map((job) => ({ head: commit(job, 0), version: 0, merged: undefined as string | undefined }));
  const sends: { job: number; head: string }[] = [];
  const clock = { now: 1000 };
  let store = new ReviewStore(dir);
  const facts = (job: number): PrFacts => ({ url: url(job), number: job + 1, state: host[job]!.merged ? 'merged' : 'open', head: host[job]!.merged ?? host[job]!.head, base: 'main', checks: 'passed', merge: 'ready', conflicts: false, comments: [] });
  const deps: QueueDeps = { store: () => store, facts: async (target) => facts(Number(target.url.split('/').at(-1)) - 1), now: () => clock.now, warn: () => (error) => { throw error; }, stands: () => true, titleOf: String };
  let queue = new MergeQueue(deps);
  await store.load();
  await queue.set(true);
  return {
    host, sends, clock,
    get queue() { return queue; },
    records: () => (store.current.mergeOperations ?? []) as MergeOperation[],
    restart: async () => { await store.flush(); store = new ReviewStore(dir); await store.load(); queue = new MergeQueue(deps); },
    /** What `JobPr` does with a wish, without its rules. */
    merge: async (job: number, answer: Answer): Promise<string | undefined> => {
      const head = host[job]!.head;
      await queue.saw(`job_${job}`, facts(job));
      if (host[job]!.merged || queue.isUnclear(`job_${job}`)) return 'not now';
      const turn = await queue.enter({ jobId: `job_${job}`, url: url(job), head, base: 'main', at: clock.now });
      const work = turn.run(async () => await turn.blocked() ?? turn.send(async (wanted) => {
        expect(wanted()).toBe(true);
        expect(host[job]!.merged, 'never again once it is merged').toBeUndefined();
        sends.push({ job, head });
        if (answer === 'yes' || answer === 'lost-merged' || answer === 'crash-merged') host[job]!.merged = head;
        if (answer.startsWith('crash')) { crash(); return new Promise(() => undefined); }
        return answer === 'yes' ? { ok: true } : { ok: false, output: answer };
      }, () => true));
      const { promise, resolve: crash } = Promise.withResolvers<void>();
      const outcome = await Promise.race([work, promise.then(() => 'crash')]);
      if (outcome !== 'crash') await turn.end(outcome ?? '', false);
      return outcome;
    }
  };
}

describe('merge queue', () => {
  it('sends each commit at most once while it is open, lands only what was cleared, and ends with true records', async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
      const world = await model();
      for (const at of steps) {
        world.clock.now++;
        if (at.kind === 'wait') world.clock.now += at.ms;
        else if (at.kind === 'restart') await world.restart();
        else if (at.kind === 'push') { const pr = world.host[at.job]!; if (!pr.merged) pr.head = commit(at.job, ++pr.version); }
        else if (await world.merge(at.job, at.answer) === 'crash') await world.restart();
        expect(world.records().filter(({ state }) => state === 'intent' || state === 'unclear').length, 'one open merge per target').toBeLessThanOrEqual(1);
      }
      // GitHub has had its time, and is asked.
      world.clock.now += SETTLES_MS;
      for (const job of JOBS) await world.queue.saw(`job_${job}`, { url: url(job), number: job + 1, state: world.host[job]!.merged ? 'merged' : 'open', head: world.host[job]!.merged ?? world.host[job]!.head, checks: 'passed', merge: 'ready', conflicts: false, comments: [] });
      for (const job of JOBS) {
        const own = world.records().filter(({ jobId }) => jobId === `job_${job}`);
        expect(own.filter(({ state }) => state === 'landed').map(({ head }) => head)).toEqual(world.host[job]!.merged ? [world.host[job]!.merged] : []);
        expect(own.every(({ state }) => state === 'landed' || state === 'failed')).toBe(true);
      }
      expect(world.sends.map(({ head }) => head)).toEqual(world.records().map(({ head }) => head));
    }), { numRuns: 60, ...(process.env.CI ? { seed: 20270101 } : {}) });
  });

  it('lets those that are ready at the same time go by their places, one at a time', async () => {
    await fc.assert(fc.asyncProperty(fc.shuffledSubarray(JOBS, { minLength: 3 }), fc.shuffledSubarray(JOBS, { minLength: 3 }), async (asked, came) => {
      const { queue } = await model();
      const wish = (job: number) => ({ jobId: `job_${job}`, url: url(job), head: commit(job, 0), base: 'main', at: 1000 });
      // The places are given while another one merges.
      const other = await queue.enter({ jobId: 'other', url: url(9), head: commit(9, 0), base: 'main', at: 1 });
      const gate = Promise.withResolvers<void>();
      const first = other.run(() => gate.promise);
      for (const job of asked) await (await queue.enter(wish(job))).end('', false);
      let busy = 0;
      const went: number[] = [];
      const all = Promise.all(came.map(async (job) => {
        const turn = await queue.enter(wish(job));
        await turn.run(async () => { expect(++busy).toBe(1); went.push(job); await Promise.resolve(); busy--; });
      }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      gate.resolve();
      await Promise.all([first, all]);
      expect(went).toEqual(asked);
    }), { numRuns: 30, ...(process.env.CI ? { seed: 20270101 } : {}) });
  });
});
