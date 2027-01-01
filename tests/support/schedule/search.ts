/** Tries many orders of one scene with a fixed seed. What fails can be played again: by seed and path, or by its saved order. */
import { inOrder, play, type Change, type Happening, type Picker, type Played, type Scene } from './play';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';

/** The same in every run, so a pull request fails for what it changes and not by chance. */
const SEED = 20_270_101;
const FIXTURES = path.join(import.meta.dirname, 'fixtures');

export interface Search { jobs: number; runs: number; plan: fc.Arbitrary<Happening[]> }
/** An order in which a rule did not hold. `rule` is what was said about it then. */
export interface Failing extends Scene { rule: string; order: string[] }
/** One that is kept. `about`: what was wrong, in a sentence. */
export interface Kept extends Failing { about: string }
export interface Found extends Failing { seed: number; path: string }

/** Plays orders until one breaks a rule, and then makes what happens in it as short as it can. `replay`: only this one, as `seed:path`. */
export async function search({ jobs, runs, plan }: Search, { replay, change }: { replay?: string | undefined; change?: Change } = {}): Promise<Found | undefined> {
  let last: Failing | undefined;
  const [seed = '', ...at] = replay?.split(':') ?? [];
  if (replay && (!/^-?\d+$/.test(seed) || !at.length)) throw new Error('SCHEDULE_REPLAY has to be seed:path, as the failure printed it.');
  const property = fc.asyncProperty(fc.scheduler(), plan, async (picker, happens) => {
    const played = await play(picker as Picker, { jobs, plan: happens }, change);
    const rule = played.broken ?? (played.cut ? 'It never came to rest' : undefined);
    if (!rule) return;
    // The last one that fails is the shortest one found.
    last = { rule, jobs, plan: happens, order: played.order };
    throw new Error(rule);
  });
  const result = await fc.check(property, { numRuns: runs, ...(replay ? { seed: Number(seed), path: at.join(':'), endOnFailure: true } : { seed: SEED }) });
  if (!result.failed) return undefined;
  if (!last) throw result.errorInstance;
  return { ...last, seed: result.seed, path: result.counterexamplePath ?? '' };
}

/** Plays a kept order again. `strayed`: how many of its steps did not come up as they did then. */
export async function playAgain({ jobs, plan, order }: Failing, change?: Change): Promise<Played & { strayed: number }> {
  const picker = inOrder(order);
  const played = await play(picker, { jobs, plan }, change);
  return { ...played, strayed: picker.strayed() };
}

/** What to do about a failure, for whoever reads the log. */
export function explain(name: string, { rule, seed, path: at, jobs, plan, order }: Found): string {
  const run = `npx vitest run tests/review-schedule.test.ts -t "${name}"`;
  return [
    `${rule}.`, `seed ${seed}, path ${at}`, '',
    'Play this order again:',
    `  PowerShell  $env:SCHEDULE_REPLAY='${seed}:${at}'; ${run}; $env:SCHEDULE_REPLAY=$null`,
    `  bash        SCHEDULE_REPLAY='${seed}:${at}' ${run}`,
    'Set SCHEDULE_KEEP to a name as well and it is kept as tests/support/schedule/fixtures/<name>.json.', '',
    `What happened (jobs: ${jobs}): ${plan.map(({ what, job, after }) => `${what} ${job} after ${after}`).join(', ')}`,
    'In this order:', ...order.map((step) => `  ${step}`)
  ].join('\n');
}

export function keep(name: string, { rule, jobs, plan, order }: Failing, about = 'Say here what was wrong.'): void {
  writeFileSync(path.join(FIXTURES, `${name}.json`), `${JSON.stringify({ about, rule, jobs, plan, order } satisfies Kept, null, 2)}\n`);
}
export const kept = (): [name: string, order: Kept][] => readdirSync(FIXTURES).sort().map((file) => [path.basename(file, '.json'), JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8')) as Kept]);
