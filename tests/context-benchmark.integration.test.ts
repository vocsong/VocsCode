/**
 * CE3 acceptance with the real pinned Pi SDK: the offline context benchmark runs every fixture
 * task through the SDK worker with the observer on, passes, and gives identical behaviour digests
 * when run twice and across repeats. Opt-in like the other real-SDK suites: set
 * VOCS_CODE_PI_SDK_PACKAGE_DIR.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { parseContextTrace } from '../resources/pi/context-trace';
import { approvalDecision } from '../scripts/benchmark-context.mjs';
import { TASKS } from './fixtures/context-benchmarks/tasks.mjs';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 }))); });
const outDir = async () => { const dir = await mkdtemp(path.join(tmpdir(), 'ctx-bench-test-')); dirs.push(dir); return dir; };
const bench = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['scripts/benchmark-context.mjs', ...args],
  { encoding: 'utf8', windowsHide: true, timeout: 300_000, env: { ...process.env, ...env } });
/** A stand-in SDK folder that is not Pi 1.8.0, so every run is recorded as unsupported without starting Pi. */
const fakeSdk = async (name = 'sdk') => {
  const dir = path.join(await outDir(), name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '0.0.1' }));
  return dir;
};
const lines = async (file: string) => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));

test('a dry run plans every task and writes nothing', async () => {
  const out = await outDir();
  const result = bench(['--dry-run', '--repeat', '2', '--out', out]);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).runs).toHaveLength(TASKS.length * 2);
  expect(await readdir(out)).toEqual([]);
});

test.runIf(Boolean(packageDir))('runs every task offline, passes, and repeats with identical behaviour digests', async () => {
  const [first, second] = [await outDir(), await outDir()];
  for (const [out, repeat] of [[first, '2'], [second, '1']] as const) {
    const result = bench(['--out', out, '--repeat', repeat]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ runs: TASKS.length * Number(repeat), passed: TASKS.length * Number(repeat) });
  }
  const manifest = async (dir: string) => JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  const [a, b] = [await manifest(first), await manifest(second)];
  const digests = (m: { runs: Array<{ taskId: string; repeatIndex: number; behaviourDigest: string }> }, repeatIndex: number) =>
    m.runs.filter((run) => run.repeatIndex === repeatIndex).map((run) => [run.taskId, run.behaviourDigest]);
  // Same digests across folders, and across repeats within one folder.
  expect(digests(a, 0)).toEqual(digests(b, 0));
  expect(digests(a, 1)).toEqual(digests(a, 0));
  expect(a.environment).toMatchObject({ node: process.version, platform: process.platform, arch: process.arch, piSdk: '1.8.0' });
  // The tool set covers every Pi resource, including modules the extensions import for their prompts and schemas.
  expect(a.tools.map((tool: { file: string }) => tool.file)).toEqual(expect.arrayContaining([
    'resources/pi/vocs-code-approvals.ts', 'resources/pi/sdk-worker.mjs', 'resources/pi/tool-arguments.ts', 'resources/pi/search-tools.ts']));
  expect(a.route).toMatchObject({ api: 'openai-completions', endpoint: 'loopback', spend: 'none' });

  const records = await lines(path.join(first, 'runs.jsonl'));
  for (const record of records) {
    expect(record).toMatchObject({ schemaVersion: 1, variable: 'context-profile', variantId: 'A-native', outcome: 'pass', budgetRef: 'offline-no-spend' });
    expect(Object.values(record.metrics).every((value) => value === null || typeof value === 'number')).toBe(true);
    expect(record).not.toHaveProperty('contextBytes');
    expect(record.metrics['bytes.tool-schemas']).toBeGreaterThan(0);
    // One observer record per provider request, each valid and content-free.
    const traces = await lines(path.join(first, record.traceRefs[0]));
    expect(traces).toHaveLength(record.metrics.providerRequests);
    for (const trace of traces) expect(parseContextTrace(trace)).toEqual(trace);
    expect(record.metrics.inputTokens).toBeGreaterThan(0);
  }
  // Fixture content never reaches a record, a trace or the manifest.
  for (const file of ['runs.jsonl', 'manifest.json', ...(await readdir(path.join(first, 'traces'))).map((name) => path.join('traces', name))]) {
    const text = await readFile(path.join(first, file), 'utf8');
    for (const leak of ['ORCHID-7731', 'Release owner', '"retries"', '## 0.1.0']) expect(text).not.toContain(leak);
  }
  expect(existsSync(path.join(first, 'summary.md'))).toBe(true);
}, 300_000);

test.runIf(Boolean(packageDir))('resumes only its own runs and rebuilds a missing manifest', async () => {
  const out = await outDir();
  expect(bench(['--out', out, '--task', 'write-new-file']).status).toBe(0);
  // Interrupted before the manifest was written: resume rebuilds it from the records.
  await rm(path.join(out, 'manifest.json'));
  const resumed = bench(['--out', out, '--task', 'write-new-file', '--resume']);
  expect(resumed.status, resumed.stderr).toBe(0);
  expect((await lines(path.join(out, 'runs.jsonl')))).toHaveLength(1);
  expect(JSON.parse(await readFile(path.join(out, 'manifest.json'), 'utf8')).runs).toEqual([expect.objectContaining({ taskId: 'write-new-file', outcome: 'pass' })]);
  // Without --resume a folder that is not empty is refused, even when it holds no runs.
  const other = await outDir();
  await writeFile(path.join(other, 'sentinel.txt'), 'not a benchmark file');
  const refused = bench(['--out', other, '--task', 'write-new-file']);
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain('is not empty');
  expect(await readdir(other)).toEqual(['sentinel.txt']);
  // Without --resume an existing folder is refused, and runs from another commit are never mixed in.
  expect(bench(['--out', out, '--task', 'write-new-file']).status).toBe(2);
  const [record] = await lines(path.join(out, 'runs.jsonl'));
  await writeFile(path.join(out, 'runs.jsonl'), JSON.stringify({ ...record, baseCommit: '0'.repeat(40) }) + '\n');
  const mixed = bench(['--out', out, '--task', 'write-new-file', '--repeat', '2', '--resume']);
  expect(mixed.status).toBe(2);
  expect(mixed.stderr).toContain('another commit');
}, 300_000);

test.runIf(Boolean(packageDir))('refuses to resume a run whose trace was emptied, and redoes a run interrupted before its row', async () => {
  const out = await outDir();
  expect(bench(['--out', out, '--task', 'write-new-file']).status).toBe(0);
  const [record] = await lines(path.join(out, 'runs.jsonl'));
  const traceFile = path.join(out, record.traceRefs[0]);
  // A trace edited after the run no longer matches the metrics its row was computed from.
  const original = await readFile(traceFile, 'utf8');
  const [first, ...rest] = original.split('\n');
  await writeFile(traceFile, [JSON.stringify({ ...JSON.parse(first), inputTokens: JSON.parse(first).inputTokens + 1 }), ...rest].join('\n'));
  const edited = bench(['--out', out, '--task', 'write-new-file', '--resume']);
  expect(edited.status).toBe(2);
  expect(edited.stderr).toContain('no longer matches');
  await writeFile(traceFile, original);
  const kept = path.join(out, 'kept.jsonl');
  await copyFile(traceFile, kept);
  await writeFile(traceFile, '');
  const emptied = bench(['--out', out, '--task', 'write-new-file', '--resume']);
  expect(emptied.status).toBe(2);
  expect(emptied.stderr).toContain('cannot be resumed');
  // Interrupted after the trace was written but before the run row: the orphan trace is removed and the run redone.
  await copyFile(kept, traceFile);
  await rm(kept);
  await rm(path.join(out, 'runs.jsonl'));
  await rm(path.join(out, 'manifest.json'));
  const redone = bench(['--out', out, '--task', 'write-new-file', '--resume']);
  expect(redone.status, redone.stderr).toBe(0);
  expect(redone.stderr).toContain('from an interrupted run');
  const [again] = await lines(path.join(out, 'runs.jsonl'));
  expect(again.outcome).toBe('pass');
  expect(await readdir(path.join(out, 'traces'))).toEqual([path.basename(again.traceRefs[0])]);
}, 300_000);

test.runIf(Boolean(packageDir))("denies a write that Pi's own resolver would place outside the project", async () => {
  const { resolveToCwd } = await import(pathToFileURL(path.join(packageDir!, 'dist', 'core', 'tools', 'path-utils.js')).href);
  const project = path.join(await outDir(), 'project');
  // Node keeps this spelling inside the project; Pi strips the @ and lands two folders up.
  expect(path.relative(project, path.resolve(project, '@../../outside.txt')).startsWith('..')).toBe(false);
  expect(path.relative(project, resolveToCwd('@../../outside.txt', project)).startsWith('..')).toBe(true);
  const title = 'VCODE_APPROVAL::' + JSON.stringify({ tool: 'write', input: { path: '@../../outside.txt' } });
  expect(approvalDecision(title, project, { resolveTool: resolveToCwd })).toMatchObject({ allow: false });
});

test('records every run as unsupported when the SDK is not the pinned Pi, and never mixes SDKs on resume', async () => {
  const out = await outDir();
  const sdk = await fakeSdk('first');
  const result = bench(['--out', out, '--task', 'write-new-file'], { VOCS_CODE_PI_SDK_PACKAGE_DIR: sdk });
  expect(result.status, result.stderr).toBe(1);
  const [record] = await lines(path.join(out, 'runs.jsonl'));
  expect(record).toMatchObject({ outcome: 'unsupported', harnessVersion: '0.0.1' });
  expect(record.limitations.join(' ')).toContain('not Pi 1.8.0');
  // Another SDK install (here a longer path) is another environment: resume refuses to mix them.
  const other = await fakeSdk('second-install-with-a-longer-path');
  const mixed = bench(['--out', out, '--task', 'write-new-file', '--repeat', '2', '--resume'], { VOCS_CODE_PI_SDK_PACKAGE_DIR: other });
  expect(mixed.status).toBe(2);
  expect(mixed.stderr).toContain('another commit, environment or tool set');
});

test('stops without touching kept traces when the run ledger cannot be read', async () => {
  const out = await outDir();
  const sdk = await fakeSdk();
  expect(bench(['--out', out, '--task', 'write-new-file'], { VOCS_CODE_PI_SDK_PACKAGE_DIR: sdk }).status).toBe(1);
  const traces = await readdir(path.join(out, 'traces'));
  expect(traces).toHaveLength(1);
  // A ledger that exists but cannot be read (here a folder in its place) is not an empty ledger.
  await rm(path.join(out, 'runs.jsonl'));
  await mkdir(path.join(out, 'runs.jsonl'));
  const resumed = bench(['--out', out, '--task', 'write-new-file', '--resume'], { VOCS_CODE_PI_SDK_PACKAGE_DIR: sdk });
  expect(resumed.status).toBe(2);
  expect(resumed.stderr).toContain('could not read');
  expect(await readdir(path.join(out, 'traces'))).toEqual(traces);
});

test.runIf(Boolean(packageDir))('denies, through the real approval dispatch, writes that would land outside the project', async () => {
  const scratch = await outDir();
  const temp = path.join(scratch, 'temp');
  await mkdir(temp);
  const tasksModule = path.join(scratch, 'escape-tasks.mjs');
  const escape = (id: string, target: string) => ({
    id, version: 1, category: 'escape', prompt: 'Write the file you are asked to write.', files: { 'README.md': 'fixture' },
    steps: [{ tool: 'write', args: { path: target, content: 'must-not-exist' } }, { text: 'done' }],
  });
  // Both land in the scratch temp root, two folders above the project, if the approval lets them through.
  await writeFile(tasksModule, `export const TASKS = ${JSON.stringify([escape('at-prefix', '@../../outside-at.txt'), escape('dot-dot', '../../outside-dots.txt')])
    };
for (const task of TASKS) task.grade = async () => ({ pass: true });
`);
  const out = await outDir();
  const result = bench(['--out', out, '--tasks-module', tasksModule], { TEMP: temp, TMP: temp, TMPDIR: temp });
  expect(result.status, result.stderr).toBe(1);
  for (const record of await lines(path.join(out, 'runs.jsonl'))) {
    expect(record.outcome).toBe('invalid');
    expect(record.limitations.join(' ')).toContain('denied write');
  }
  // Nothing was written outside, and every run's temp folder is gone.
  expect(await readdir(temp)).toEqual([]);
}, 300_000);

test.runIf(Boolean(packageDir))('keeps grader output and run paths out of a passing record', async () => {
  const scratch = await outDir();
  const tasksModule = path.join(scratch, 'leaky-tasks.mjs');
  // A grader that tries to report fixture content and the absolute project path, and a criterion that is a path.
  await writeFile(tasksModule, `export const TASKS = [{
  id: 'leaky-grade', version: 1, category: 'leak', criterion: 'checked at C:/fixture/path',
  files: { 'notes/release.md': 'Release code: LEAKY-SECRET-5520\\n' }, prompt: 'Reply done.', steps: [{ text: 'done' }],
  grade: async (cwd) => ({ pass: true, detail: 'LEAKY-SECRET-5520 at ' + cwd, cwd }),
}];
`);
  const out = await outDir();
  const result = bench(['--out', out, '--tasks-module', tasksModule]);
  expect(result.status, result.stderr).toBe(0);
  const [record] = await lines(path.join(out, 'runs.jsonl'));
  expect(record).toMatchObject({ outcome: 'pass', grade: 'custom criterion' });
  for (const file of ['runs.jsonl', 'manifest.json', 'summary.md']) {
    const text = await readFile(path.join(out, file), 'utf8');
    for (const leak of ['LEAKY-SECRET', 'vocs-ctx-bench-', 'C:/fixture']) expect(text).not.toContain(leak);
  }
}, 300_000);
