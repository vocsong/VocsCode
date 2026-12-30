import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AbbaPlanInput, type AbbaResult, blockLogRatio, blockOrder, compare, examine, exitCode, type MachineInfo, main, type MeasureInput,
  type MeasureOutcome, parseArgs, parsePlan, plannedLooks, statisticOf, tCritical,
} from '../scripts/benchmark-abba.mjs';

let dir: string;
let resultsRoot: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'vocs-abba-test-'));
  resultsRoot = path.join(dir, 'results');
  for (const name of ['a', 'b']) {
    await mkdir(path.join(dir, name, 'nested'), { recursive: true });
    await writeFile(path.join(dir, name, 'nested', 'app.js'), `build ${name}`);
  }
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const plan = (overrides: Partial<AbbaPlanInput> = {}): AbbaPlanInput => ({
  name: 'Scroll a transcript', a: 'a', b: 'b', workload: ['node', 'workload.mjs'], metric: 'frame time', unit: 'ms', statistic: 'median',
  acceptedSlowdownPercent: 5, minSamplesPerRun: 3, confidence: 0.95, minBlocks: 6, maxBlocks: 24, ...overrides,
});
const machine: MachineInfo = {
  hardware: { platform: 'test', release: '1', arch: 'x64', cpu: 'Test CPU', cores: 8, memoryBytes: 1, node: 'v22' }, powerMode: 'balanced',
};
/** Repeatable made-up noise from -1 to 1. */
const noise = (seed: number) => () => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return (seed / 2 ** 31) - 1;
};
const made = (value: (input: MeasureInput) => number) => async (input: MeasureInput): Promise<MeasureOutcome> => {
  const middle = value(input);
  return { samples: [middle * 0.9, middle, middle * 1.1] };
};
const go = (measure: (input: MeasureInput) => Promise<MeasureOutcome>, options: Partial<Parameters<typeof compare>[1]> = {}, input: unknown = plan()) =>
  compare(input, { resultsRoot, base: dir, measure, machine: async () => machine, busy: async () => 2, ...options });
const rows = async (folder: string) => (await readFile(path.join(folder, 'runs.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));

describe('the method', () => {
  it('works out the example in the spec: B is about 14.6% slower in one block', () => {
    const ratio = blockLogRatio([{ version: 'A', value: 20 }, { version: 'B', value: 24 }, { version: 'B', value: 23 }, { version: 'A', value: 21 }]);
    expect((Math.exp(ratio) - 1) * 100).toBeCloseTo(14.6, 1);
  });

  it('starts every other block with B', () => {
    expect([0, 1, 2].map((block) => blockOrder(block).join(''))).toEqual(['ABBA', 'BAAB', 'ABBA']);
  });

  it('matches published t values', () => {
    expect(tCritical(0.95, 1)).toBeCloseTo(12.706, 3);
    expect(tCritical(0.95, 2)).toBeCloseTo(4.303, 3);
    expect(tCritical(0.95, 7)).toBeCloseTo(2.365, 3);
    expect(tCritical(0.99, 10)).toBeCloseTo(3.169, 3);
    expect(tCritical(0.95, 29)).toBeCloseTo(2.045, 3);
  });

  it('fixes the looks beforehand and makes each stricter when there are more', () => {
    expect(plannedLooks(6, 24)).toEqual([6, 12, 24]);
    expect(plannedLooks(6, 32)).toEqual([6, 12, 24, 32]);
    expect(plannedLooks(8, 8)).toEqual([8]);
    const ratios = [0.01, 0.02, 0.03, 0.02, 0.01, 0.03];
    const width = (looks: number) => { const look = examine(ratios, { acceptedSlowdownPercent: 5, confidence: 0.95, looks }); return look.upperPercent - look.lowerPercent; };
    expect(width(3)).toBeGreaterThan(width(1));
  });

  it('takes the asked statistic', () => {
    const samples = Array.from({ length: 100 }, (_, index) => 100 - index);
    expect([statisticOf(samples, 'median'), statisticOf(samples, 'p95'), statisticOf(samples, 'p99'), statisticOf(samples, 'mean')]).toEqual([50.5, 95, 99, 50.5]);
  });
});

describe('the plan', () => {
  it.each(['metric', 'statistic', 'acceptedSlowdownPercent', 'minSamplesPerRun', 'confidence', 'minBlocks', 'maxBlocks'])('refuses to start without %s', (key) => {
    expect(() => parsePlan({ ...plan(), [key]: undefined })).toThrow(key);
  });

  it.each([
    [{ minBlocks: 7 }, 'minBlocks'], [{ minBlocks: 4 }, 'minBlocks'], [{ minBlocks: 12, maxBlocks: 10 }, 'maxBlocks'], [{ confidence: 0.5 }, 'confidence'],
    [{ statistic: 'p95' as const, minSamplesPerRun: 19 }, 'at least 20'], [{ limit: 5 }, 'unknown plan setting limit'],
  ])('refuses %j', (change, message) => { expect(() => parsePlan({ ...plan(), ...change })).toThrow(message); });

  it('refuses unknown arguments and a restart without a reason', () => {
    expect(() => parseArgs(['--plan', 'x', '--out', 'y'])).toThrow('unknown argument --out');
    expect(() => parseArgs(['--plan', 'x', '--restart'])).toThrow('needs a value');
    expect(() => parseArgs([])).toThrow('--plan');
  });
});

describe('made-up timings', () => {
  it('calls a clear slowdown slower, at the first look, and keeps every raw sample', async () => {
    const random = noise(1);
    const { folder, result } = await go(made(({ version }) => (version === 'B' ? 24 : 20) * (1 + 0.02 * random())));
    expect(result).toMatchObject({ verdict: 'slower', valid: true, completed: true, blocks: 6 });
    expect(result.looks[0]!.lowerPercent).toBeGreaterThan(5);
    expect(exitCode(result)).toBe(1);
    const stored = await rows(folder);
    expect(stored).toHaveLength(2 + 6 * 4);
    expect(stored.every((row) => row.samples.length === 3)).toBe(true);
    expect(stored.map((row) => row.version).join('')).toBe('ABABBABAABABBABAABABBABAAB');
    const saved = JSON.parse(await readFile(path.join(folder, 'plan.json'), 'utf8'));
    expect(saved).toMatchObject({ looks: [6, 12, 24], machine, madeUp: true, plan: { acceptedSlowdownPercent: 5, confidence: 0.95 } });
  });

  it('calls no change within the limit', async () => {
    const random = noise(2);
    const { result } = await go(made(() => 20 * (1 + 0.02 * random())));
    expect(result.verdict).toBe('within-limit');
    expect(exitCode(result)).toBe(0);
  });

  it('calls a clear gain faster', async () => {
    const random = noise(3);
    const { result } = await go(made(({ version }) => (version === 'B' ? 16 : 20) * (1 + 0.02 * random())));
    expect(result.verdict).toBe('faster');
    expect(exitCode(result)).toBe(0);
  });

  it("Q09: a noisy result on both sides of the limit is can't tell at the cap, and can't be run again", async () => {
    const random = noise(4);
    const noisy = made(({ version }) => (version === 'B' ? 21 : 20) * Math.exp(0.6 * random()));
    const { folder, result } = await go(noisy);
    expect(result).toMatchObject({ verdict: 'cant-tell', completed: true, blocks: 24 });
    expect(result.looks.map((look) => look.blocks)).toEqual([6, 12, 24]);
    const final = result.looks.at(-1)!;
    expect(final.lowerPercent).toBeLessThan(5);
    expect(final.upperPercent).toBeGreaterThan(5);
    expect(exitCode(result)).toBe(3);
    expect(await readFile(path.join(folder, 'summary.md'), 'utf8')).toContain("Can't tell");

    // A looser limit, more blocks or a restart is still the same question.
    let measured = 0;
    const count = async (input: MeasureInput) => { measured++; return noisy(input); };
    await expect(go(count)).rejects.toThrow("can't be run again");
    await expect(go(count, {}, plan({ acceptedSlowdownPercent: 50, maxBlocks: 48, name: 'Again' }))).rejects.toThrow("can't be run again");
    await expect(go(count, { restart: 'unlucky' })).rejects.toThrow("can't be run again");
    await expect(go(count, {}, plan({ a: 'b', b: 'a' }))).rejects.toThrow("can't be run again");
    expect(measured).toBe(0);
  });

  it('is not fooled by a computer that gets steadily slower', async () => {
    const drift = (sequence: number) => 1.06 ** sequence;
    const same = await go(made(({ sequence }) => 20 * drift(sequence)));
    expect(same.result.verdict).toBe('within-limit');
    expect(same.result.looks[0]!.changePercent).toBeCloseTo(0, 6);
    const slower = await go(made(({ sequence, version }) => (version === 'B' ? 22 : 20) * drift(sequence)), {}, plan({ metric: 'start-up' }));
    expect(slower.result.verdict).toBe('slower');
    expect(slower.result.looks[0]!.changePercent).toBeCloseTo(10, 6);
  });

  it('rarely calls an unchanged version slower or faster, though it looks three times', async () => {
    const random = noise(5);
    let wrong = 0;
    const looks = plannedLooks(6, 24);
    for (let trial = 0; trial < 2_000; trial++) {
      const ratios: number[] = [];
      for (let block = 0; block < 24; block++) {
        ratios.push(0.05 * (random() + random() + random() + random()));
        if (!looks.includes(ratios.length)) continue;
        const { verdict } = examine(ratios, { acceptedSlowdownPercent: 0, confidence: 0.95, looks: looks.length });
        if (verdict !== 'cant-tell') { wrong++; break; }
      }
    }
    expect(wrong / 2_000).toBeLessThan(0.05);
    expect(wrong).toBeGreaterThan(0);
  });
});

describe('runs that fail', () => {
  const crashAt = (sequence: number) => async (input: MeasureInput): Promise<MeasureOutcome> =>
    input.sequence === sequence ? { problem: 'ended with exit code 7' } : { samples: [20, 20, 20] };

  it("a crash before the first look is can't tell, never a dropped run, and a restart keeps it listed", async () => {
    const { folder, result } = await go(crashAt(9));
    expect(result).toMatchObject({ verdict: 'cant-tell', completed: false, blocks: 1, looks: [], reason: 'a run of B in block 2 ended with exit code 7' });
    expect((await rows(folder)).at(-1)).toMatchObject({ sequence: 9, problem: 'ended with exit code 7', value: null });

    const fine = made(() => 20);
    await expect(go(fine)).rejects.toThrow('--restart');
    await expect(go(fine, { restart: 'fixed the crash' }, plan({ acceptedSlowdownPercent: 20 }))).rejects.toThrow('same plan');
    const again = await go(fine, { restart: 'fixed the crash' });
    expect(again.result).toMatchObject({ verdict: 'within-limit', earlierAttempts: [{ attempt: 'attempt-01', verdict: 'cant-tell', blocks: 1 }] });
    const summary = await readFile(path.join(again.folder, 'summary.md'), 'utf8');
    expect(summary).toContain("attempt-01: Can't tell after 1 blocks, a run of B in block 2 ended with exit code 7");
    expect(summary).toContain('Restarted because: fixed the crash');
    expect(existsSync(path.join(folder, 'result.json'))).toBe(true);
  });

  it('a crash after a look, or a killed comparison that got that far, is final', async () => {
    const straddle = noise(4);
    const crash = crashAt(2 + 6 * 4 + 1);
    const { folder, result } = await go(async (input) => {
      const outcome = await crash(input);
      return outcome.problem ? outcome : { samples: Array.from({ length: 3 }, () => 20 * Math.exp(0.6 * straddle())) };
    });
    expect(result).toMatchObject({ verdict: 'cant-tell', completed: false, blocks: 6 });
    expect(result.looks).toHaveLength(1);
    await expect(go(made(() => 20), { restart: 'again' })).rejects.toThrow("can't be run again");
    await rm(path.join(folder, 'result.json'));
    await appendFile(path.join(folder, 'runs.jsonl'), '{"sequence":');
    await expect(go(made(() => 20), { restart: 'again' })).rejects.toThrow("can't be run again");
  });

  it.each([
    [{ samples: [20, 20] }, 'gave 2 samples, and the plan needs 3'], [{ samples: [20, 0, 20] }, 'not a number above zero'], [{}, 'gave no list of samples'],
  ])('does not use a run with %j', async (outcome, reason) => {
    const { result } = await go(async () => outcome);
    expect(result.verdict).toBe('cant-tell');
    expect(result.reason).toContain(reason);
  });

  it("is can't tell when a build or the power mode changes on the way", async () => {
    const changed = await go(async ({ sequence }) => {
      if (sequence === 5) await writeFile(path.join(dir, 'b', 'nested', 'app.js'), 'rebuilt');
      return { samples: [20, 20, 20] };
    });
    expect(changed.result).toMatchObject({ verdict: 'cant-tell', reason: 'a build or the workload changed during the comparison' });
    let reads = 0;
    const power = await go(made(() => 20), { machine: async () => ({ ...machine, powerMode: reads++ ? 'saver' : 'balanced' }) });
    expect(power.result).toMatchObject({ verdict: 'cant-tell', reason: 'the power mode changed during the comparison' });
  });

  it('does not start on a busy computer or beside another comparison, and records nothing', async () => {
    await expect(go(made(() => 20), { busy: async () => 40 })).rejects.toThrow('40% busy');
    expect(await readdir(resultsRoot)).toEqual([]);
    await writeFile(path.join(resultsRoot, 'benchmark.lock'), '1');
    await expect(go(made(() => 20))).rejects.toThrow('another comparison is running');
    expect(await readdir(resultsRoot)).toEqual(['benchmark.lock']);
  });
});

it('lists other comparisons of the same two builds', async () => {
  await go(made(() => 20));
  const { folder, result } = await go(made(() => 20), {}, plan({ metric: 'peak memory', unit: 'MB' }));
  expect(result.otherComparisons).toMatchObject([{ metric: 'median frame time', verdict: 'within-limit' }]);
  expect(await readFile(path.join(folder, 'summary.md'), 'utf8')).toContain('Other comparisons of the same two builds');
});

describe('real processes', () => {
  // The workload writes made-up numbers: these prove the plumbing and measure nothing.
  const workload = (body: string) => writeFile(path.join(dir, 'workload.mjs'), `import { readdirSync, readFileSync, writeFileSync } from 'node:fs';\n${body}`);
  const planFile = async (overrides: Partial<AbbaPlanInput> = {}) => {
    const file = path.join(dir, 'plan.json');
    await writeFile(file, JSON.stringify(plan(overrides)));
    return file;
  };
  const only = async (folder: string) => path.join(folder, (await readdir(folder))[0]!);
  const read = async (folder: string): Promise<AbbaResult> => JSON.parse(await readFile(path.join(folder, 'result.json'), 'utf8'));

  it('dry run: starts each build in an empty folder, gives no speed, and is marked not valid', async () => {
    await workload(`if (readdirSync('.').length) process.exit(9);
writeFileSync('left-behind', '');
const b = readFileSync(process.env.VOCS_BENCHMARK_BUILD + '/nested/app.js', 'utf8') === 'build b';
writeFileSync(process.env.VOCS_BENCHMARK_RESULT, JSON.stringify({ samples: b ? [30, 30, 30] : [20, 20, 20] }));`);
    expect(await main(['--plan', await planFile(), '--dry-run'], { resultsRoot })).toBe(3);
    const folder = await only(path.join(resultsRoot, 'dry-runs'));
    expect(await read(folder)).toMatchObject({ valid: false, verdict: 'not-valid', completed: true, blocks: 2, looks: [] });
    expect(await readFile(path.join(folder, 'summary.md'), 'utf8')).not.toContain('%');
    expect((await rows(folder)).map((row) => `${row.version}${row.value}`).join(' ')).toBe('A20 B30 A20 B30 B30 A20 B30 A20 A20 B30');
    expect(await readdir(resultsRoot)).toEqual(['dry-runs']);
  }, 60_000);

  it('stops at a workload that crashes', async () => {
    await workload('process.exit(7);');
    await main(['--plan', await planFile(), '--dry-run'], { resultsRoot });
    expect((await read(await only(path.join(resultsRoot, 'dry-runs')))).reason).toContain('a run of A during warm-up ended with exit code 7');
  }, 60_000);

  it('stops a workload that takes too long', async () => {
    await workload('setInterval(() => {}, 1000);');
    await main(['--plan', await planFile({ runTimeoutSeconds: 1 }), '--dry-run'], { resultsRoot });
    expect((await read(await only(path.join(resultsRoot, 'dry-runs')))).reason).toContain('took longer than 1 s');
  }, 60_000);

  it('stops the workload when it is interrupted', async () => {
    await workload(`writeFileSync(${JSON.stringify(path.join(dir, 'started'))}, ''); setInterval(() => {}, 1000);`);
    const interrupt = new AbortController();
    const running = compare(plan(), { resultsRoot, base: dir, busy: async () => 1, signal: interrupt.signal });
    await expect.poll(() => existsSync(path.join(dir, 'started')), { timeout: 20_000 }).toBe(true);
    interrupt.abort();
    expect((await running).result).toMatchObject({ verdict: 'cant-tell', reason: 'a run of A during warm-up was interrupted' });
    expect(existsSync(path.join(resultsRoot, 'benchmark.lock'))).toBe(false);
  }, 60_000);
});
