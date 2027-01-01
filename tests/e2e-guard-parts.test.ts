/** Splitting one E2E suite's tests across CI machines: nothing is lost, doubled or quietly skipped. */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ALLOW_STALE_ENV } from '../scripts/e2e-guard-freshness.mjs';
import { listTests, namePattern, PART_ENV, parsePart, partOfReport, splitId, splitTests, testSeconds } from '../scripts/e2e-guard-parts.mjs';
import { resolveVitestBin } from '../scripts/vitest-bin.mjs';

const root = path.resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(path.join(tmpdir(), 'vocs-guard-parts-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const SUITE = 'tests/e2e.bots.test.ts';

describe('the two halves of the bots E2E suite', () => {
  const names = listTests(resolveVitestBin(import.meta.url), SUITE, { ...process.env, VOCS_CODE_E2E_UI: '1' }, path.join(scratch, 'bots.json'));
  const halves = splitTests(names, 2, testSeconds(SUITE));

  it('are together the whole suite, with no test in both', () => {
    const written = readFileSync(path.join(root, SUITE), 'utf8').match(/^ {2}it\(/gm)!.length;
    expect(names).toHaveLength(written);
    expect(new Set(names).size).toBe(names.length);
    expect(halves.flatMap((half) => half.names).sort()).toEqual([...names].sort());
    // Vitest picks by pattern: each test matches its own half's and no other.
    const patterns = halves.map((half) => new RegExp(namePattern(half.names)));
    for (const name of names) expect(patterns.filter((pattern) => pattern.test(name.replaceAll(' > ', ' '))), name).toHaveLength(1);
  });

  it('should take about the same time', () => {
    const [one, two] = halves.map((half) => half.seconds) as [number, number];
    expect(Math.abs(one - two)).toBeLessThanOrEqual(0.1 * (one + two));
  });

  it('take in a new test by themselves, timed or not', () => {
    const more = splitTests([...names.slice(0, 5), 'electron e2e: bots > something new', ...names.slice(5)], 2, testSeconds(SUITE));
    expect(more.flatMap((half) => half.names).filter((name) => name.endsWith('something new'))).toHaveLength(1);
    expect(more.flatMap((half) => half.names)).toHaveLength(names.length + 1);
    expect(splitId(more)).not.toBe(splitId(halves));
  });
});

it('reads a part like a shard, and refuses anything else', () => {
  expect([parsePart(undefined), parsePart(''), parsePart('2/2')]).toEqual([undefined, undefined, { index: 2, total: 2 }]);
  for (const spec of ['0/2', '3/2', '/2', '1', 'a/b', '1/0']) expect(() => parsePart(spec), spec).toThrow(PART_ENV);
});

describe('a part’s report', () => {
  const parts = [{ names: ['s > a', 's > b'] }, { names: ['s > c'] }];
  const report = (...tests: [string, string][]) => JSON.stringify({ testResults: [{ name: 'x', assertionResults: tests.map(([title, status]) => ({ ancestorTitles: ['s'], title, status })) }] });
  const left = (text: string) => JSON.parse(text).testResults[0].assertionResults.map(({ title, status }: { title: string; status: string }) => `${title} ${status}`);

  it('leaves out only the other part’s tests', () => {
    const { text, problems } = partOfReport(report(['a', 'passed'], ['b', 'passed'], ['c', 'skipped']), parts, 1);
    expect([left(text), problems]).toEqual([['a passed', 'b passed'], []]);
  });

  it.each<[string, [string, string][], string[], RegExp | undefined]>([
    ['a skipped test of its own', [['a', 'passed'], ['b', 'skipped'], ['c', 'skipped']], ['a passed', 'b skipped'], undefined],
    ['a skipped test that no part has', [['a', 'passed'], ['b', 'passed'], ['d', 'skipped']], ['a passed', 'b passed', 'd skipped'], /not a test of this part: s > d/],
    ['a test of the other part that ran', [['a', 'passed'], ['b', 'passed'], ['c', 'passed']], ['a passed', 'b passed', 'c passed'], /not a test of this part: s > c/],
    ['a test of its own that is missing', [['a', 'passed'], ['c', 'skipped']], ['a passed'], /did not run: s > b/]
  ])('keeps or names %s', (_, tests, kept, problem) => {
    const { text, problems } = partOfReport(report(...tests), parts, 1);
    expect(left(text)).toEqual(kept);
    expect(problems.join()).toMatch(problem ?? /^$/);
  });
});

describe('the guard, with real Vitest', () => {
  const dir = path.join(scratch, 'guard');
  const suite = 'tests/e2e.small.test.ts';
  const output = path.join(dir, 'output.txt');
  const saved = path.join(dir, 'report.json');
  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const sub of ['scripts', 'tests']) mkdirSync(path.join(dir, sub), { recursive: true });
    for (const script of ['e2e-guard.mjs', 'e2e-guard-report.mjs', 'e2e-guard-freshness.mjs', 'e2e-guard-parts.mjs', 'e2e-guard-times.json', 'test-shard.mjs']) copyFileSync(path.join(root, 'scripts', script), path.join(dir, 'scripts', script));
    // Vitest itself comes from this checkout, without a link that a cleanup could follow.
    writeFileSync(path.join(dir, 'scripts/vitest-bin.mjs'), `export const resolveVitestBin = () => ${JSON.stringify(resolveVitestBin(import.meta.url))};\n`);
    writeFileSync(path.join(dir, 'vitest.config.mjs'), 'export default { test: { globals: true } };\n');
  });
  const guard = (part: string, tests: string[]) => {
    writeFileSync(path.join(dir, suite), `describe.runIf(process.env.VOCS_CODE_E2E_UI === '1')('small (s)', () => {\n${tests.join('\n')}\n});\n`);
    for (const file of [output, saved]) rmSync(file, { force: true });
    const run = spawnSync(process.execPath, [path.join(dir, 'scripts/e2e-guard.mjs'), suite], {
      cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, CI: '', [ALLOW_STALE_ENV]: '1', VOCS_CODE_TEST_SHARD: '', [PART_ENV]: part, GITHUB_OUTPUT: output, VOCS_CODE_TEST_REPORT: saved }
    });
    const ran = existsSync(saved) ? JSON.parse(readFileSync(saved, 'utf8')).testResults.flatMap((file: { assertionResults: { title: string; status: string }[] }) => file.assertionResults).map(({ title, status }: { title: string; status: string }) => `${title} ${status}`) as string[] : [];
    return { status: run.status, said: run.stdout + run.stderr, ran, output: existsSync(output) ? readFileSync(output, 'utf8').trim() : '' };
  };
  const test = (title: string, body = '') => `it(${JSON.stringify(title)}, () => { ${body} });`;
  const titles = ['B-1, it’s “$5” (a|b)? [x]', 'B-1', 'a > b', 'B-1 again'];

  it('runs each test in exactly one half, and all of them without a part', () => {
    const [one, two, all] = ['1/2', '2/2', ''].map((part) => guard(part, titles.map((title) => test(title)))) as [ReturnType<typeof guard>, ReturnType<typeof guard>, ReturnType<typeof guard>];
    expect([one.status, two.status, all.status], one.said + two.said + all.said).toEqual([0, 0, 0]);
    expect([one.ran.length, two.ran.length]).toEqual([2, 2]);
    expect([...one.ran, ...two.ran].sort()).toEqual(titles.map((title) => `${title} passed`).sort());
    expect(all.ran).toHaveLength(4);
    // What the required check compares.
    expect(one.output).toMatch(/^part=1\/2 4 tests [a-f0-9]{16}$/);
    expect(two.output).toBe(one.output.replace('1/2', '2/2'));
    expect(all.output).toBe('');
  });

  it('fails both halves on a skipped test, and the half that has a failing one, without a word to the required check', () => {
    const skipped = ['1/2', '2/2'].map((part) => guard(part, [test('a'), test('b'), `it.skip('c', () => {});`]));
    for (const half of skipped) {
      expect([half.status, half.output]).toEqual([1, '']);
      expect(half.said).toMatch(/skipped: .*c/);
    }
    const failing = ['1/2', '2/2'].map((part) => guard(part, [test('a', "throw new Error('no')"), test('b')]));
    expect(failing.map(({ status, output: answer }) => [status, answer !== ''])).toEqual([[1, false], [0, true]]);
  });

  it('fails a part with no test in it', () => {
    const empty = guard('3/3', [test('a'), test('b')]);
    expect([empty.status, empty.output]).toEqual([2, '']);
    expect(empty.said).toContain('part 3/3 owns none of the tests');
  });
});
