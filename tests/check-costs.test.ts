/** What checks and reviews took, and when the app's own work may start. All numbers are made up. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkCosts, projectCosts, reviewCosts } from '../src/main/verification/costs';
import type { Report } from '../src/main/verification/records';
import { isShort, KEPT_FREE, readMachine, StartOrder, type Waiting } from '../src/main/verification/schedule';
import { spread } from '../src/shared/check-costs';
import type { ReviewState } from '../src/shared/review';
import { makeTempDir } from './support/temp-dir';

const root = path.resolve('made-up/desktop');
const usage = (inputTokens: number, costUsd: number) => ({ usage: { inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd, turns: 1 } });
const state = (attempts: object[]): ReviewState => ({ version: 1, scopes: [{ id: 's', projectRoot: root }, { id: 'other', projectRoot: path.resolve('made-up/other') }], candidates: [], attempts, findings: [], operations: [] }) as unknown as ReviewState;
const report = (over: object, checks: object[]): Report => ({ binding: { base: 'b', candidate: 'c1' }, startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:05:00Z', checks, ...over }) as unknown as Report;
const check = (id: string, durationMs: number | undefined, over: object = {}) => ({ id, source: 'run', status: 'PASS', durationMs, definitionSha256: 'd', inputsSha256: 'i', ...over });

describe('times', () => {
  it('gives the median, and the slow end only from twenty values on', () => {
    expect(spread([30, 10, 20])).toEqual({ median: 20, p95: null, total: 60, sample: 3, unknown: 0 });
    expect(spread(Array.from({ length: 19 }, (_, at) => at + 1)).p95).toBeNull();
    expect(spread(Array.from({ length: 20 }, (_, at) => at + 1))).toMatchObject({ median: 10, p95: 19 });
  });
  it('counts what nobody recorded as unknown, never as zero', () => {
    expect(spread([undefined, Number.NaN, -5, 4])).toEqual({ median: 4, p95: null, total: 4, sample: 1, unknown: 3 });
    expect(spread([])).toEqual({ median: null, p95: null, total: 0, sample: 0, unknown: 0 });
  });
});

describe('reviews', () => {
  const review = (id: string, over: object = {}) => ({ id, scopeId: 's', sessionId: id, createdAt: 1000, startedAt: 3000, endedAt: 13_000, status: 'passed', ...over });
  it('separates waiting, working and both, and counts only this project’s sessions that are over', () => {
    const costs = reviewCosts(root, [state([review('a'), review('b', { startedAt: undefined }), review('c', { scopeId: 'other' }), review('d', { endedAt: undefined }), review('e', { sessionId: undefined })])], (id) => id === 'a' ? usage(1200, 0.5) : undefined);
    expect(costs).toMatchObject({
      sessions: 2, waiting: { median: 2000, sample: 1, unknown: 1 }, running: { median: 10_000, sample: 1, unknown: 1 }, total: { median: 12_000, sample: 2 },
      tokens: { total: 1200, sample: 1, unknown: 1 }, usd: { total: 0.5, sample: 1, unknown: 1 }
    });
  });
  it('takes a count of zero for one that nobody gave, and a shared session once', () => {
    const costs = reviewCosts(root, [state([review('a'), review('a2', { sessionId: 'a' }), review('b')])], (id) => id === 'a' ? usage(100, 0) : usage(0, 0));
    expect(costs).toMatchObject({ sessions: 3, tokens: { total: 100, sample: 1, unknown: 1 }, usd: { total: 0, sample: 0, unknown: 2 } });
  });
});

describe('checks', () => {
  it('adds up what ran, and counts a run on the same base, files and definition as repeated', () => {
    const costs = checkCosts([
      report({}, [check('unit', 4000), check('lint', 1000), check('live', undefined, { source: 'attested', status: 'NOT_RUN' }), check('old', 9000, { source: 'carried' })]),
      report({ startedAt: '2026-12-02T10:00:00Z' }, [check('unit', 5000), check('lint', 1000, { inputsSha256: 'other' })]),
      report({ startedAt: '2026-12-03T10:00:00Z', binding: { base: 'b2', candidate: 'c1' } }, [check('unit', 6000), check('lint', undefined, { inputsSha256: undefined })])
    ]);
    expect(costs).toMatchObject({ reports: 3, since: Date.parse('2026-12-01T10:00:00Z'), runs: { total: 17_000, sample: 5, unknown: 1 }, repeated: { runs: 1, ms: 5000 } });
    expect(costs.checks.map(({ check: id, running }) => [id, running.total])).toEqual([['unit', 15_000], ['lint', 2000]]);
  });
  it('counts a report that is saved under two names once', () => {
    expect(checkCosts([report({}, [check('unit', 4000)]), report({}, [check('unit', 4000)])])).toMatchObject({ reports: 1, repeated: { runs: 0 } });
  });
  it('reads the records of the project, and names the ones it can’t read', async () => {
    const dir = makeTempDir('vocs-costs-');
    const evidence = path.join(dir, '.vstack-state', 'evidence');
    const git = async () => ({ code: 0, stdout: `${path.join(dir, '.git')}\n`, stderr: '' });
    const read = () => projectCosts(dir, [], () => undefined, git as never, 7);
    expect(await read()).toMatchObject({ checks: { reports: 0, unreadable: 0 }, reviews: { sessions: 0 }, at: 7 });
    mkdirSync(evidence, { recursive: true });
    writeFileSync(path.join(evidence, 'x.vstack-report.json'), '{"half":');
    writeFileSync(path.join(evidence, 'x.plan.json'), '{}');
    expect(await read()).toMatchObject({ checks: { reports: 0, unreadable: 1 } });
    rmSync(dir, { recursive: true, force: true });
    expect(await projectCosts(dir, [], () => undefined, (async () => ({ code: 128, stdout: '', stderr: '' })) as never, 7)).toMatchObject({ checks: { reports: 0 } });
  });
});

describe('whose turn it is', () => {
  const entry = (id: string, at: number, mine = false): Waiting => ({ id, at, mine });
  it('puts what the user started first, and the rest by how long it waits', () => {
    expect(new StartOrder().sort([entry('late', 3), entry('mine', 5, true), entry('early', 1)]).map(({ id }) => id)).toEqual(['mine', 'early', 'late']);
  });
  it('lets nothing wait forever: a steady stream of the user’s own takes every other turn at most', () => {
    const order = new StartOrder();
    let waiting = [entry('a', 1), entry('b', 2), entry('c', 3)];
    const started: string[] = [];
    for (let at = 10; at < 20; at++) {
      waiting.push(entry(`mine${at}`, at, true));
      const [next] = order.sort(waiting);
      order.started(next!.id, waiting);
      waiting = waiting.filter(({ id }) => id !== next!.id);
      started.push(next!.id);
    }
    expect(started.slice(0, 6)).toEqual(['mine10', 'a', 'mine11', 'b', 'mine12', 'c']);
  });
  it('owes nothing to one that has gone meanwhile', () => {
    const order = new StartOrder();
    order.started('mine', [entry('a', 1), entry('mine', 2, true)]);
    expect(order.sort([entry('b', 3), entry('mine2', 4, true)]).map(({ id }) => id)).toEqual(['mine2', 'b']);
  });
});

describe('what the computer has left', () => {
  const free = { processors: 8, busy: 0.2, memory: KEPT_FREE.memory, disk: KEPT_FREE.disk };
  it.each([
    [free, undefined], [{ ...free, memory: KEPT_FREE.memory - 1 }, 'There is little memory left.'], [{ ...free, disk: KEPT_FREE.disk - 1 }, 'The disk is almost full.'],
    [{ ...free, busy: 0.875 }, undefined], [{ ...free, busy: 0.88 }, 'The processor is busy.'],
    // Unknown, or with a single processor, it holds up nothing.
    [{ processors: 8 }, undefined], [{ processors: 1, busy: 1 }, undefined]
  ])('%j: %s', (machine, why) => { expect(isShort(machine)).toBe(why); });
  it('reads this computer, and doesn’t know the disk of a folder that is not there', async () => {
    const machine = await readMachine(process.cwd());
    expect(machine.processors).toBeGreaterThan(0);
    expect(machine.memory).toBeGreaterThan(0);
    expect(machine.disk).toBeGreaterThan(0);
    expect((await readMachine(path.resolve('not/there'))).disk).toBeUndefined();
  });
});

