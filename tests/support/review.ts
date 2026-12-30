/** What tests of reviews share: a job that was built, scripted reviewers, and a builder that repairs. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { JobReview, ReviewQuote } from '../../src/shared/review';
import { git, withJob, type Turn, type World } from './bots';

export const TITLE = 'Fix the flicker';
export const OPUS = 'claude-opus-5-6';
export const aWhile = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
export const isReview = ({ meta }: Turn) => meta.bot?.role === 'review';

export const CHECK = "import { expect, it } from 'vitest';\nit('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n";
export const FAILS = 'expected -1 to be 3';
export const DEFECT = { id: 'F1', classification: 'defect', impact: 'Wrong sums.', location: 'add.js:1', expected: '3', observed: '-1', path: ['Call add(1, 2)'], test: { file: 'tests/add.test.js', name: 'adds', body: CHECK, failsWith: FAILS } };
export const report = (over: object = {}) => `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, axis: 'standards', outcome: 'pass', findings: [], inspected: ['add.js'], limitations: [], ...over })}\n\`\`\``;
export const CHANGES = report({ outcome: 'changes_requested', findings: [DEFECT] });

/** The Spec reviewer's report. `answers`: pass, fail or unclear, one for each criterion. */
export const spec = (answers: ('pass' | 'fail' | 'unclear')[], over: object = {}) => report({
  axis: 'spec', outcome: answers.includes('fail') ? 'changes_requested' : answers.includes('unclear') ? 'inconclusive' : 'pass',
  criteria: answers.map((result, at) => ({ id: `AC${at + 1}`, result, seen: 'Read it.', evidence: result === 'fail' ? ['F1'] : result === 'pass' ? ['add.js:1'] : [] })), findings: answers.includes('fail') ? [UNMET] : [], ...over
});
export const NAMED = "import { expect, it } from 'vitest';\nit('is named sum', () => {\n  expect(names).toContain('sum');\n});\n";
/** Named F1 like the Standards one: neither reviewer knows of the other. */
export const UNMET = { id: 'F1', classification: 'criterion', impact: 'Nobody finds it.', location: 'add.js:1', expected: 'It is called sum', observed: 'It is called add', path: ['Import sum'], test: { file: 'tests/name.test.js', name: 'is named sum', body: NAMED, failsWith: "expected [ 'add' ] to include 'sum'" } };

/** A job that built and committed something. `build` may say more about its later turns. */
export async function built(world: World, title = TITLE, profile: Parameters<typeof withJob>[2] = {}) {
  const react = world.job;
  world.job = async (turn) => {
    if (turn.text.includes(`Brief for ${title}`)) {
      await world.commit(turn.meta.cwd, 'add.js', 'export const add = (a, b) => a - b;\n');
      turn.say('Built.', OPUS);
    } else await react(turn);
  };
  const made = await withJob(world, title, profile);
  await quiet(world, title);
  return { ...made, job: world.jobOf(title), head: git(world.repo, 'rev-parse', world.jobOf(title).worktree!.branch) };
}
/** Until the app would review it. */
export async function quiet(world: World, title = TITLE): Promise<ReviewQuote> {
  let quote: ReviewQuote | undefined;
  for (let tries = 0; tries < 400; tries++) {
    quote = await world.service.reviewQuote(world.jobOf(title).id);
    if (!quote.held?.startsWith('The job is still working')) return quote;
    await aWhile(25);
  }
  throw new Error(`Never quiet: ${quote?.held}`);
}
/** Scripts the reviewers in the order they start, and the builder's later turns. */
export function script(world: World, { reviews = [], repair }: { reviews?: ((turn: Turn) => void | Promise<void>)[]; repair?: (turn: Turn) => void | Promise<void> }) {
  const before = world.job;
  const seen: { reviews: Turn[]; packets: Turn[] } = { reviews: [], packets: [] };
  world.job = async (turn) => {
    if (isReview(turn)) { const at = seen.reviews.push(turn) - 1; await (reviews[at] ?? (({ say }) => say(report(), OPUS)))(turn); }
    else if (turn.text.includes('Review packet')) { seen.packets.push(turn); await repair?.(turn); }
    else await before(turn);
  };
  return seen;
}
export const says = (text: string) => ({ say }: Turn) => say(text, OPUS);
export const never = () => new Promise<void>(() => undefined);
export const reviewOf = (world: World, title = TITLE): JobReview | undefined => world.service.snapshot().reviews?.find(({ jobId }) => jobId === world.jobOf(title).id);
export const statuses = (world: World, title = TITLE) => reviewOf(world, title)?.rounds.map(({ status }) => status);
export const start = async (world: World, repair = false, title = TITLE, criteria?: string[], more?: boolean) => {
  const quote = await quiet(world, title);
  if (!quote.revisable) expect(quote.held).toBeUndefined();
  return world.service.reviewAction(world.jobOf(title).id, { action: 'start', head: quote.head!, agreement: quote.agreement, repair, ...(criteria ? { criteria } : {}), ...(more ? { more } : {}) });
};
export const companion = (world: World) => path.join(world.dir, 'data', 'bot-reviews.json');
export const file = async (world: World) => JSON.parse(await fs.readFile(companion(world), 'utf8')) as Record<string, Record<string, unknown>[]>;

/** The builder does as asked: adds the test, sees it fail, repairs, sees it pass, commits. */
export const repairs = (world: World) => async (turn: Turn) => {
  const { cwd } = turn.meta;
  await fs.mkdir(path.join(cwd, 'tests'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'tests/add.test.js'), CHECK);
  turn.wrote(path.join(cwd, 'tests/add.test.js'), CHECK);
  turn.ran('npx vitest run tests/add.test.js', `Exit code 1\n FAIL tests/add.test.js > adds\nAssertionError: ${FAILS}`, 'error');
  turn.wrote(path.join(cwd, 'add.js'), 'export const add = (a, b) => a + b;\n');
  turn.ran('npx vitest run tests/add.test.js', 'Tests  1 passed (1)');
  git(cwd, 'add', 'tests');
  await world.commit(cwd, 'add.js', 'export const add = (a, b) => a + b;\n');
  turn.say('F1: fixed', OPUS);
};

/** Holds the next save of the reviews that would make this change, at the moment it is asked for. */
export function holdSave(world: World, what: (state: string) => boolean): { reached: Promise<void>; release(): void } {
  const { store } = world.service['reviews'];
  const update = store.update.bind(store);
  let release = () => undefined as void;
  let reach = () => undefined as void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  store.update = async (change) => {
    if (!held) {
      const draft = structuredClone(store.current);
      try { change(draft as never); } catch { return update(change); }
      if (what(JSON.stringify(draft))) { held = true; reach(); await gate; }
    }
    return update(change);
  };
  return { reached, release: () => release() };
}
