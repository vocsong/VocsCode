/**
 * The real review and recovery code, in many orders of what can happen at once (S20, Q11). The seed is fixed, so every run
 * tries the same ones. A failure prints its seed and path, the order, and the command that plays it again:
 *
 *   PowerShell  $env:SCHEDULE_REPLAY='<seed>:<path>'; npx vitest run tests/review-schedule.test.ts -t '<scene>'
 *   bash        SCHEDULE_REPLAY='<seed>:<path>' npx vitest run tests/review-schedule.test.ts -t '<scene>'
 *
 * With SCHEDULE_KEEP='<name>' beside it, the order is kept in tests/support/schedule/fixtures and played in every run from
 * then on. SCHEDULE_TIMES='20' tries twenty times as many.
 */
import { play, EVENTS, type Change, type Happening, type Picker } from './support/schedule/play';
import { explain, keep, kept, playAgain, search, type Search } from './support/schedule/search';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const { SCHEDULE_REPLAY: replay, SCHEDULE_KEEP: name, SCHEDULE_TIMES: times = '1' } = process.env;

const happens = (what: Happening['what'] | readonly Happening['what'][], after: number, job: number | fc.Arbitrary<number> = 0): fc.Arbitrary<Happening> =>
  fc.record({ what: typeof what === 'string' ? fc.constant(what) : fc.constantFrom(...what), job: typeof job === 'number' ? fc.constant(job) : job, after: fc.nat(after) });
const plan = (...all: fc.Arbitrary<Happening>[]): fc.Arbitrary<Happening[]> => fc.tuple(...all);

// A whole review takes about 80 steps, and about 170 with its repair and recheck.
const SCENES: Record<string, Search> = {
  'a restart during a review': { jobs: 1, runs: 200, plan: plan(happens(['hand over', 'review'], 0), happens(['crash', 'close'], 150), happens(['crash', 'close', 'hand over', 'report again'], 60)) },
  'Stop all automation comes late': { jobs: 2, runs: 200, plan: plan(happens(['hand over', 'review'], 0), happens(['hand over', 'review'], 20, 1), happens('stop all', 120), happens(['allow', 'crash', 'close', 'hand over'], 40)) },
  'two jobs report at once': { jobs: 2, runs: 150, plan: plan(happens('hand over', 0), happens('hand over', 5, 1), happens('report again', 90), happens(['hand over', 'report again', 'review'], 40, fc.nat(1))) },
  'a commit during a review': { jobs: 1, runs: 200, plan: plan(happens(['hand over', 'review'], 0), happens('commit', 90), happens(['hand over', 'review', 'commit', 'crash'], 40)) },
  'a pause as findings go out': { jobs: 1, runs: 200, plan: plan(happens('hand over', 0), happens(['pause', 'close', 'stop review'], 110), happens(['go on', 'close', 'crash'], 40)) },
  'anything at any time': { jobs: 2, runs: 250, plan: fc.array(happens(EVENTS, 60, fc.nat(1)), { minLength: 2, maxLength: 7 }) }
};

describe('reviews in any order', () => {
  it.each(Object.entries(SCENES))('%s', async (scene, { runs, ...rest }) => {
    const found = await search({ ...rest, runs: runs * Number(times) }, { replay });
    if (found && name) keep(name, found);
    if (found) expect.fail(explain(scene, found));
  }, 60_000 * Number(times));
});

describe('orders that went wrong once', () => {
  it.each(kept())('%s', async (_name, order) => {
    const { broken, cut } = await playAgain(order);
    expect({ broken, cut }).toEqual({ broken: undefined, cut: false });
  });
});

/** Takes what waits longest, and the crash as soon as it is there. */
function crashesFirst(): Picker {
  const waiting: { label: string; go(): void }[] = [];
  return {
    count: () => waiting.length,
    schedule: (_task, label) => new Promise<void>((resolve) => { waiting.push({ label, go: resolve }); }),
    waitOne: async () => { waiting.splice(Math.max(waiting.findIndex(({ label }) => label.startsWith('happens: crash')), 0), 1)[0]?.go(); }
  };
}

it('starts nothing twice when the app is gone before it hears that something was done, and does the same again when that is replayed (Q11)', async () => {
  const handOver: Happening = { what: 'hand over', job: 0, after: 0 };
  const { order: whole } = await play(crashesFirst(), { jobs: 1, plan: [handOver] });
  let lost = 0;
  for (let after = 1; after < whole.length; after++) {
    const scene = { jobs: 1, plan: [handOver, { what: 'crash', job: 0, after } as const] };
    const played = await play(crashesFirst(), scene);
    const crash = played.order.findIndex((step) => step.startsWith('happens: crash'));
    // Done, and its answer comes to nobody any more.
    const unheard = played.order.slice(0, crash).some((step) => /^(disk: save|sessions: (open|write)|copy: make)/.test(step) && !step.includes(', answer') && !played.order.slice(0, crash).includes(step.replace(/ (\(\d+\))$/, ', answer $1')));
    if (!unheard) continue;
    lost++;
    expect(played.broken, `gone after step ${crash}`).toBeUndefined();
    const again = await playAgain({ ...scene, rule: '', order: played.order });
    expect(again.strayed).toBe(0);
    expect(again.order).toEqual(played.order);
    expect(again.asked).toEqual(played.asked);
  }
  expect(lost).toBeGreaterThan(20);
}, 60_000);

describe('a version that is broken on purpose', () => {
  const broken: [what: string, scene: string, rule: RegExp, change: Change][] = [
    ['does not look at the commit again', 'a commit during a review', /^A result for \d+ counts, though the job was at/, (reviews) => {
      const first = new Map<string, string | undefined>();
      const look = reviews['lookAtHead'].bind(reviews);
      reviews['lookAtHead'] = async (job) => { if (!first.has(job.id)) first.set(job.id, await look(job)); return first.get(job.id); };
    }],
    ['forgets reviews when everything is stopped', 'Stop all automation comes late', /after Stop all automation$/, (reviews) => {
      reviews.stopAll = async () => undefined;
      reviews['mayStart'] = () => true;
    }],
    ['does not read what a reviewer had said before a restart', 'a restart during a review', /though its report was there$/, (reviews) => { reviews['runner'].saidBefore = async () => undefined; }]
  ];
  it.each(broken)('%s: it is noticed, and its seed and its order both play it again', async (_what, scene, rule, change) => {
    const found = await search(SCENES[scene]!, { change });
    if (!found) return expect.fail('Nothing was noticed');
    expect(found.rule).toMatch(rule);
    expect(explain(scene, found)).toContain(`SCHEDULE_REPLAY='${found.seed}:${found.path}'`);
    expect(await search(SCENES[scene]!, { change, replay: `${found.seed}:${found.path}` })).toEqual(found);
    expect(await playAgain(found, change)).toMatchObject({ broken: found.rule, order: found.order, strayed: 0 });
    // The code as it is does well in the same order.
    expect((await playAgain(found)).broken).toBeUndefined();
  }, 60_000);
});
