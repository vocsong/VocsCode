import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  afterCleanup, approvalDecision, behaviourDigest, evalRunProblems, evalRunRecord, outputScope, recordedCriterion, categoryBytes, categoryMetrics, inheritedInstructions, parseArgs, runMetrics, stable, stopWorker,
  storedTraces, summarize, traceProblem,
} from '../scripts/benchmark-context.mjs';
import { TASKS } from './fixtures/context-benchmarks/tasks.mjs';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const trace = (overrides: Record<string, unknown> = {}) => ({
  kind: 'inference', status: 'completed', inputTokens: 100, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0,
  inputBytes: 400, observerErrors: 0, latencyMs: 12, timestamp: 1,
  categories: [{ category: 'user-messages', bytes: 40 }, { category: 'tool-schemas', bytes: 360 }], ...overrides,
});

describe('behaviourDigest', () => {
  const record = { runId: 'x-1', repeatIndex: 0, taskId: 'read-and-report', outcome: 'pass', metrics: { inferences: 2, wallMs: 900 }, startedAt: 'now', traceRefs: ['a'] };

  it('ignores timing and run identity, repeat index included, but not behaviour', () => {
    const same = { ...record, runId: 'x-2', repeatIndex: 1, startedAt: 'later', metrics: { inferences: 2, wallMs: 1_400 }, traceRefs: ['b'] };
    expect(behaviourDigest(same, [trace({ latencyMs: 99, timestamp: 5 })])).toBe(behaviourDigest(record, [trace()]));
    expect(behaviourDigest({ ...record, outcome: 'fail' }, [trace()])).not.toBe(behaviourDigest(record, [trace()]));
    expect(behaviourDigest(record, [trace({ inputTokens: 101 })])).not.toBe(behaviourDigest(record, [trace()]));
  });

  it('ignores where a run came from, so the same behaviour on another commit or machine matches', () => {
    const here = { ...record, baseCommit: 'a'.repeat(40), toolSetRef: 'sha256:1', environmentRef: 'sha256:2' };
    const there = { ...record, baseCommit: 'b'.repeat(40), toolSetRef: 'sha256:3', environmentRef: 'sha256:4' };
    expect(behaviourDigest(there, [trace()])).toBe(behaviourDigest(here, [trace()]));
    expect(behaviourDigest({ ...here, taskVersion: '2' }, [trace()])).not.toBe(behaviourDigest(here, [trace()]));
  });

  it('does not depend on key order', () => {
    expect(stable({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(stable({ a: [{ c: 3, d: 2 }], b: 1 }));
  });
});

describe('runMetrics', () => {
  it('returns only numbers or null, and keeps category bytes apart', () => {
    const traces = [trace(), trace({ inputTokens: 150, cacheReadTokens: 50 }), { kind: 'compaction' }];
    const metrics = runMetrics(traces);
    expect(metrics).toEqual({
      inferences: 2, completedInferences: 2, inputTokens: 250, outputTokens: 16, cacheReadTokens: 50, peakPromptTokens: 200,
      contextBytes: 800, observerErrors: 0, compactions: 1,
    });
    expect(Object.values(metrics).every((value) => value === null || typeof value === 'number')).toBe(true);
    expect(categoryBytes(traces)).toEqual({ 'user-messages': 80, 'tool-schemas': 720 });
    expect(categoryMetrics(traces)).toEqual({ 'bytes.user-messages': 80, 'bytes.tool-schemas': 720 });
  });

  it('reports unknown, not zero, when any inference lacks usage', () => {
    const metrics = runMetrics([trace(), trace({ inputTokens: undefined, status: 'unknown' })]);
    expect(metrics.inputTokens).toBeNull();
    expect(metrics.peakPromptTokens).toBeNull();
    expect(metrics.completedInferences).toBe(1);
    expect(runMetrics([]).inputTokens).toBeNull();
  });
});

describe('summarize', () => {
  it('counts every outcome other than pass as not passing', () => {
    const run = (taskId: string, outcome: string, inferences: number) => ({ taskId, taskVersion: '1', outcome, metrics: { inferences, inputTokens: null } });
    expect(summarize([run('b', 'pass', 2), run('a', 'timeout', 1), run('a', 'pass', 3)]).split('\n').slice(2, 4)).toEqual([
      '| a | 1 | 2 | 1 | 1 | 1 | unknown |',
      '| b | 1 | 1 | 1 | 0 | 2 | unknown |',
    ]);
  });
});

describe('traceProblem and storedTraces', () => {
  const seq = (...kinds: string[]) => kinds.map((kind, index) => ({ kind, sequence: index + 1 }));

  it('accepts one record per request in an unbroken sequence', () => {
    expect(traceProblem(seq('inference', 'compaction', 'inference'), 2)).toBeNull();
  });

  it('catches a repeated, lost or reordered record even when the count matches', () => {
    expect(traceProblem([{ kind: 'inference', sequence: 1 }, { kind: 'inference', sequence: 1 }], 2)).toMatch(/repeated/);
    expect(traceProblem([{ kind: 'inference', sequence: 2 }, { kind: 'inference', sequence: 3 }], 2)).toMatch(/missing/);
    expect(traceProblem(seq('inference'), 2)).toMatch(/do not match/);
  });

  it('distrusts a kept pass whose trace is missing, empty or no longer valid', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'bench-stored-'));
    dirs.push(out);
    await mkdir(path.join(out, 'traces'));
    const record = { outcome: 'pass', traceRefs: ['traces/t.jsonl'], metrics: { providerRequests: 2 } };
    expect((await storedTraces(out, record)).problem).toMatch(/missing/);
    await writeFile(path.join(out, 'traces', 't.jsonl'), '');
    expect((await storedTraces(out, record)).problem).toMatch(/no longer matches/);
    await writeFile(path.join(out, 'traces', 't.jsonl'), '{"kind":"inference","note":"x"}\n');
    expect((await storedTraces(out, record)).problem).toMatch(/not a valid record/);
  });
});

describe('evalRunRecord', () => {
  const sha = (char: string) => `sha256:${char.repeat(64)}`;
  const commit = 'c'.repeat(40);
  const run = (taskId: string, repeatIndex: number, outcome: string, extra: Record<string, unknown> = {}) => ({
    experimentId: 'ctx-m2-baseline', runId: `${taskId}-r${repeatIndex}-abcdef`, taskId, taskVersion: '1', repeatIndex, variable: 'context-profile',
    variantId: 'A-native', profileVersion: 'native', baseCommit: commit, harness: 'pi', runtime: 'sdk', harnessVersion: '1.8.0',
    toolSetRef: sha('1'), environmentRef: sha('2'), outcome, limitations: [] as string[],
    metrics: { inferences: 2, inputTokens: 700, outputTokens: 16, cacheReadTokens: 0, providerRequests: 2, wallMs: 900 } as Record<string, number | null>,
    ...extra,
  });
  const plan = (tasks: string[], trialsPerTask: number, extra: Record<string, unknown> = {}) => ({
    planId: '0a1b2c3d', tasks: tasks.map((id) => ({ id, version: '1' })), trialsPerTask, custom: false,
    digests: { suite: sha('a'), grader: sha('b'), fixtures: sha('d') }, ...extra,
  });
  const input = (records: Array<ReturnType<typeof run>>, thePlan: ReturnType<typeof plan>, provenance: Record<string, unknown> = {}) => ({
    records, plan: thePlan, producerVersion: '0.14.0',
    provenance: { baseCommit: commit, worktreeDirty: false, route: { provider: 'ctx-bench', model: 'scripted', api: 'openai-completions', endpoint: 'loopback' }, ...provenance },
    traces: Object.fromEntries(records.map((record) => [record.runId, sha('e')])),
  });
  const two = ['read-and-report', 'write-new-file'];
  const mixed = () => [run('read-and-report', 0, 'pass'), run('read-and-report', 1, 'fail'),
    run('write-new-file', 0, 'invalid', { metrics: { providerRequests: 0, wallMs: 900, inputTokens: null }, limitations: ['Missing data: 1 model call(s) reported no usage.'] }),
    run('write-new-file', 1, 'timeout', { metrics: { providerRequests: 1, wallMs: 60_000 } })];

  it('writes one vstack evaluation record: the fixed plan, one baseline profile and a trial per run', () => {
    const { record, skipped } = evalRunRecord(input(mixed(), plan(two, 2)));
    expect(skipped).toBeUndefined();
    expect(record).toMatchObject({
      schemaVersion: 1, id: 'ctx-m2-baseline.cccccccccccc.0a1b2c3d', producer: { name: 'vocs-code/benchmark-context', version: '0.14.0' },
      suite: { id: 'vocs-code/context-fixtures', digest: sha('a'), heldOut: false },
      variable: { kind: 'context-profile', name: 'context-profile' },
      grader: { id: 'vocs-code/context-fixture-graders', digest: sha('b'), kind: 'deterministic', independent: true },
      environment: { isolation: 'native', snapshot: commit, fixturesDigest: sha('d') },
      live: { calls: false },
      plan: { trialsPerTask: 2, tasks: two, successThreshold: 1 },
    });
    expect(record!.profiles).toEqual([{ id: 'A-native', role: 'baseline', pins: {
      harness: 'pi/sdk 1.8.0', adapterVersion: 'vocs-code 0.14.0 at cccccccccccc', modelRoute: 'ctx-bench/scripted (openai-completions, loopback)', reasoning: 'off',
      contextProfile: 'native', tools: sha('1'), permissionProfile: 'ask; fixture approvals inside the project only',
      skillRevision: 'none', ruleRevision: 'none', controlRevision: 'none',
    } }]);
    // Usage holds what the runner counted itself, never the scripted provider's synthetic tokens.
    expect(record!.trials).toEqual([
      { task: 'read-and-report', profile: 'A-native', trial: 1, status: 'passed', usage: { modelCalls: 2, elapsedMs: 900 }, measurementRef: sha('e') },
      { task: 'read-and-report', profile: 'A-native', trial: 2, status: 'failed', category: 'fail', usage: { modelCalls: 2, elapsedMs: 900 }, measurementRef: sha('e') },
      { task: 'write-new-file', profile: 'A-native', trial: 1, status: 'blocked', category: 'missing-data', usage: { modelCalls: 0, elapsedMs: 900 }, measurementRef: sha('e') },
      { task: 'write-new-file', profile: 'A-native', trial: 2, status: 'blocked', category: 'timeout', usage: { modelCalls: 1, elapsedMs: 60_000 }, measurementRef: sha('e') },
    ]);
    expect(evalRunProblems(record!)).toEqual([]);
  });

  it('keeps an unsupported run as unsupported', () => {
    const { record } = evalRunRecord(input([run('read-and-report', 0, 'unsupported')], plan(['read-and-report'], 1)));
    expect(record!.trials).toEqual([{ task: 'read-and-report', profile: 'A-native', trial: 1, status: 'unsupported', category: 'unsupported', usage: { modelCalls: 2, elapsedMs: 900 }, measurementRef: sha('e') }]);
  });

  it('reads an outcome this runner never writes as invalid, whatever the ledger says', () => {
    // "constructor" and "toString" exist on every object; neither may be looked up as a status.
    for (const outcome of ['constructor', 'toString', 'passed', '']) {
      const { record } = evalRunRecord(input([run('read-and-report', 0, outcome)], plan(['read-and-report'], 1)));
      expect(record!.trials[0]).toMatchObject({ status: 'blocked', category: 'invalid' });
      expect(evalRunProblems(record!)).toEqual([]);
    }
  });

  it('reads a run whose trace no longer checks out as blocked, as the manifest reads it as invalid', () => {
    // A pass in the ledger, but no trusted trace behind it: never exported as passed, and no trace is cited.
    const { record } = evalRunRecord({ ...input([run('read-and-report', 0, 'pass')], plan(['read-and-report'], 1)), traces: {} });
    expect(record!.trials).toEqual([{ task: 'read-and-report', profile: 'A-native', trial: 1, status: 'blocked', category: 'invalid', usage: { modelCalls: 2, elapsedMs: 900 } }]);
  });

  it.each([
    ['uncommitted changes', { worktreeDirty: true, baseCommit: `${'c'.repeat(40)}+dirty.0123456789abcdef` }, /uncommitted changes/],
    ['an unknown commit', { baseCommit: 'unknown', worktreeDirty: null }, /commit/],
  ])('writes no record for %s, and says why', (_label, provenance, reason) => {
    const result = evalRunRecord(input([run('read-and-report', 0, 'pass')], plan(['read-and-report'], 1), provenance));
    expect(result.record).toBeUndefined();
    expect(result.skipped).toMatch(reason);
  });

  it('writes no record unless the folder holds exactly one run for every planned trial', () => {
    const one = plan(['read-and-report'], 1);
    expect(evalRunRecord(input([], one)).skipped).toMatch(/no runs/);
    // A planned trial with no run yet, an extra repeat, a task outside the plan, and a doubled run.
    expect(evalRunRecord(input([run('read-and-report', 0, 'pass')], plan(two, 1))).skipped).toMatch(/every planned trial/);
    expect(evalRunRecord(input([run('read-and-report', 0, 'pass'), run('read-and-report', 1, 'pass')], one)).skipped).toMatch(/every planned trial/);
    expect(evalRunRecord(input([run('write-new-file', 0, 'pass')], one)).skipped).toMatch(/every planned trial/);
    expect(evalRunRecord(input([run('read-and-report', 0, 'pass'), run('read-and-report', 0, 'pass')], plan(['read-and-report'], 2))).skipped).toMatch(/every planned trial/);
  });

  it('writes no record when the runs disagree on what ran', () => {
    const one = plan(['read-and-report'], 2);
    const pair = (extra: Record<string, unknown>) => [run('read-and-report', 0, 'pass'), run('read-and-report', 1, 'pass', extra)];
    // One row from another harness version, profile, tool set or commit would be reported under the first row's pins.
    for (const extra of [{ harnessVersion: '9.9.9' }, { variantId: 'B-other' }, { toolSetRef: sha('9') }, { environmentRef: sha('9') }, { baseCommit: 'd'.repeat(40) }, { profileVersion: 'other' }]) {
      expect(evalRunRecord(input(pair(extra), one)).skipped).toMatch(/do not all share one profile, harness, tool set and commit/);
    }
    // Every row agrees with the others, but not with the commit this run is from.
    expect(evalRunRecord(input(pair({}), one, { baseCommit: 'd'.repeat(40) })).skipped).toMatch(/do not all share/);
    expect(evalRunRecord(input(pair({ taskVersion: '999' }), one)).skipped).toMatch(/task version the plan does not name/);
    expect(evalRunRecord(input(pair({}), one)).record).toBeDefined();
  });

  it('writes no record when the checkout changed while the benchmark ran', () => {
    const result = evalRunRecord({ ...input([run('read-and-report', 0, 'pass')], plan(['read-and-report'], 1)), unchanged: false });
    expect(result.record).toBeUndefined();
    expect(result.skipped).toMatch(/checkout changed while the benchmark ran/);
  });

  it('writes no record for a custom task module, whose graders it cannot vouch for', () => {
    expect(evalRunRecord(input([run('read-and-report', 0, 'pass')], plan(['read-and-report'], 1, { custom: true }))).skipped).toMatch(/custom task module/);
  });

  it.each([
    ['a task ID that is not a string', () => ({ records: [run(42 as unknown as string, 0, 'pass')], thePlan: plan([42 as unknown as string], 1) })],
    ['a task ID with a space', () => ({ records: [run('has space', 0, 'pass')], thePlan: plan(['has space'], 1) })],
    ['a harness version over 200 characters', () => ({ records: [run('read-and-report', 0, 'pass', { harnessVersion: 'v'.repeat(201) })], thePlan: plan(['read-and-report'], 1) })],
    ['more than 1,000 trials per task', () => ({ records: Array.from({ length: 1001 }, (_, index) => run('read-and-report', index, 'pass')), thePlan: plan(['read-and-report'], 1001) })],
  ])('writes no record that would break the shared schema: %s', (_label, make) => {
    const { records, thePlan } = make();
    const result = evalRunRecord(input(records, thePlan));
    expect(result.record).toBeUndefined();
    expect(result.skipped).toMatch(/break the shared schema/);
  });

  it('leaves a count out of usage when it is beyond what the schema can hold', () => {
    const records = [run('read-and-report', 0, 'pass', { metrics: { providerRequests: 2, wallMs: 1_000_000_000_001 } })];
    expect(evalRunRecord(input(records, plan(['read-and-report'], 1))).record!.trials[0].usage).toEqual({ modelCalls: 2 });
  });

  it('names each field the runner writes that breaks a schema rule', () => {
    const { record } = evalRunRecord(input([run('read-and-report', 0, 'pass')], plan(['read-and-report'], 1)));
    expect(evalRunProblems(record!)).toEqual([]);
    const broken = structuredClone(record!);
    broken.id = 'has space';
    broken.suite.digest = 'sha256:short';
    broken.environment.snapshot = 'c'.repeat(39);
    broken.profiles[0].pins.reasoning = '';
    broken.trials[0].trial = 0;
    broken.trials[0].status = 'done';
    broken.trials[0].category = 'not a name';
    broken.trials[0].usage.modelCalls = -1;
    expect(evalRunProblems(broken)).toEqual(['id', 'suite', 'environment', 'pin reasoning', 'trials[0].trial', 'trials[0].status', 'trials[0].category', 'trials[0].usage']);
    const { status: _status, ...withoutStatus } = record!.trials[0];
    expect(evalRunProblems({ ...record!, trials: [withoutStatus] })).toEqual(['trials[0].status']);
  });
});

describe('outputScope', () => {
  const inside = path.join('out', 'bench');

  it('leaves the output folder out of the dirty check only when it is inside the checkout and holds no tracked file', () => {
    expect(outputScope(inside, false)).toEqual(['--', '.', ':(exclude)out/bench']);
    // A folder with tracked files stays in: leaving it out would hide changes to them.
    expect(outputScope(inside, true)).toEqual([]);
    expect(outputScope(path.join('..', 'elsewhere'), false)).toEqual([]);
    expect(outputScope(path.resolve('elsewhere'), false)).toEqual([]);
    expect(outputScope('', false)).toEqual([]);
  });
});

describe('recordedCriterion', () => {
  it('records a task criterion in plain words and nothing that could carry run data', () => {
    for (const task of TASKS) expect(recordedCriterion(task)).toBe(task.criterion);
    for (const criterion of ['secret at C:\\Users\\x\\project', 'code is ORCHID-7731: found', '"quoted"', 'x'.repeat(200), 42, undefined]) {
      expect(recordedCriterion({ criterion })).toBe('custom criterion');
    }
  });
});

describe('afterCleanup', () => {
  it('keeps the outcome only when the worker stopped and the temp folder is gone', () => {
    const limitations: string[] = [];
    expect(afterCleanup('pass', { workerStopped: true, folderRemoved: true }, limitations)).toBe('pass');
    expect(limitations).toEqual([]);
    expect(afterCleanup('pass', { workerStopped: true, folderRemoved: false }, limitations)).toBe('invalid');
    expect(afterCleanup('timeout', { workerStopped: false, folderRemoved: true }, limitations)).toBe('invalid');
    expect(limitations).toEqual(["Could not remove the run's temp folder.", 'The worker could not be stopped.']);
  });
});

describe('stopWorker', () => {
  const worker = (code: number) => {
    const child = spawn(process.execPath, ['-e', `process.stdin.on('end', () => process.exit(${code})); process.stdin.resume();`], { stdio: 'pipe' });
    return { child, closed: new Promise((resolve) => child.once('close', resolve)) };
  };

  it('calls only an exit with code 0 clean', async () => {
    const ok = worker(0);
    expect(await stopWorker(ok.child, ok.closed)).toBe(true);
    const bad = worker(7);
    expect(await stopWorker(bad.child, bad.closed)).toBe(false);
  });
});

describe('approvalDecision', () => {
  const project = path.resolve(tmpdir(), 'bench-project');
  const title = (request: unknown) => 'VCODE_APPROVAL::' + JSON.stringify(request);

  it('allows a write or edit inside the fixture project only', () => {
    expect(approvalDecision(title({ tool: 'write', input: { path: 'CHANGELOG.md' } }), project)).toEqual({ allow: true });
    expect(approvalDecision(title({ tool: 'edit', input: { path: path.join(project, 'config', 'app.json') } }), project)).toEqual({ allow: true });
  });

  it.each([
    ['a write outside the project', { tool: 'write', input: { path: '../outside.txt' } }],
    ['an absolute path elsewhere', { tool: 'write', input: { path: path.resolve(tmpdir(), 'elsewhere.txt') } }],
    ['a shell command', { tool: 'bash', input: { command: 'echo hi' } }],
    ['a write with no path', { tool: 'write', input: {} }],
  ])('denies %s', (_label, request) => {
    expect(approvalDecision(title(request), project)).toMatchObject({ allow: false, reason: expect.stringContaining('denied') });
  });

  it.each([
    ['an @ prefix Pi strips', '@../../outside-proof.txt'],
    ['a home path', '~/outside.txt'],
    ['a file URL', 'file:///tmp/outside.txt'],
    ['surrounding space', ' notes.md'],
    ['a Unicode space', 'notes\u00A0.md'],
  ])('denies a path spelling Pi rewrites: %s', (_label, target) => {
    expect(approvalDecision(title({ tool: 'write', input: { path: target } }), project)).toMatchObject({ allow: false });
  });

  it("also requires Pi's own resolution of the path to stay inside", () => {
    const request = title({ tool: 'edit', input: { path: 'notes.md' } });
    expect(approvalDecision(request, project, { resolveTool: (file, cwd) => path.resolve(cwd, file) })).toEqual({ allow: true });
    expect(approvalDecision(request, project, { resolveTool: () => path.resolve(tmpdir(), 'elsewhere.md') })).toMatchObject({ allow: false });
  });

  it('never repeats a tool name it does not know in its reason', () => {
    const decision = approvalDecision(title({ tool: 'ORCHID-7731', input: {} }), project);
    expect(decision).toMatchObject({ allow: false });
    expect(decision.reason).not.toContain('ORCHID');
  });

  it('denies a request it cannot read', () => {
    expect(approvalDecision('VCODE_APPROVAL::not json', project)).toEqual({ allow: false, reason: 'denied an unreadable approval request' });
  });

  it('judges a link or junction inside the project by where it leads', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bench-links-'));
    dirs.push(root);
    const inside = path.join(root, 'project');
    const outside = path.join(root, 'outside');
    await mkdir(path.join(inside, 'src'), { recursive: true });
    await mkdir(outside);
    await symlink(outside, path.join(inside, 'escape'), 'junction');
    await symlink(path.join(root, 'gone'), path.join(inside, 'dangling'), 'junction');
    expect(approvalDecision(title({ tool: 'write', input: { path: 'src/new.txt' } }), inside)).toEqual({ allow: true });
    expect(approvalDecision(title({ tool: 'write', input: { path: '..notes.md' } }), inside)).toEqual({ allow: true });
    for (const target of ['escape/planted.txt', path.join(inside, 'escape', 'deep', 'x.txt'), 'dangling/x.txt']) {
      expect(approvalDecision(title({ tool: 'write', input: { path: target } }), inside)).toMatchObject({ allow: false });
    }
  });
});

describe('inheritedInstructions', () => {
  it('finds instruction files Pi would load from the folders above a workspace', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bench-inherit-'));
    dirs.push(root);
    const project = path.join(root, 'a', 'project');
    await mkdir(project, { recursive: true });
    const before = await inheritedInstructions(project);
    await writeFile(path.join(root, 'AGENTS.md'), 'inherited rules');
    const after = await inheritedInstructions(project);
    expect(after.filter((file) => !before.includes(file))).toEqual([path.join(await import('node:fs/promises').then((fs) => fs.realpath(root)), 'AGENTS.md')]);
  });
});

describe('parseArgs and tasks', () => {
  it('rejects anything it does not know, including a live mode, and never takes a flag as a value', () => {
    expect(parseArgs(['--task', 'x', '--repeat', '3', '--resume', '--out', 'o'])).toEqual({ out: 'o', tasks: ['x'], repeat: 3, resume: true, dryRun: false });
    expect(() => parseArgs(['--live'])).toThrow('unknown argument --live');
    expect(() => parseArgs(['--repeat', '0'])).toThrow('--repeat must be 1 to 20');
    expect(() => parseArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--out', '--dry-run'])).toThrow('--out needs a value');
  });

  it('keeps task IDs unique and every task versioned and graded', () => {
    expect(new Set(TASKS.map((task) => task.id)).size).toBe(TASKS.length);
    for (const task of TASKS) {
      expect(Number.isSafeInteger(task.version)).toBe(true);
      expect(typeof task.grade).toBe('function');
      expect(task.steps.length).toBeGreaterThan(0);
    }
  });
});
