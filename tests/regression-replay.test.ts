import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runReplay } from '../scripts/regression-replay.mjs';
// @ts-expect-error The portable verifier ships without a declaration file.
import { validateEvidence } from '../scripts/verify-evidence.mjs';

const script = fileURLToPath(new URL('../scripts/regression-replay.mjs', import.meta.url));
const file = 'regression.test.mjs';
const name = 'counter returns [one]';
let repo: string;
let baseline: string;
let candidate: string;
let importError: string;
let hookError: string;
let skipped: string;
let newer: string;
const prepare = 'node prepare.mjs';
const recorded = 'replay.json';
const fixtureSeed = 781;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function commit(message: string): string {
  git('add', '.');
  git('-c', 'user.name=Replay Fixture', '-c', 'user.email=replay@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.no-hooks', 'commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'replay fixture-'));
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'prepare.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('fixture.txt', 'neutral');\n");
  writeFileSync(path.join(repo, 'vitest.config.mjs'), `
    if (process.env.VOCS_REPLAY_SEED && !process.argv.includes('--sequence.seed=${fixtureSeed}')) {
      throw Error('missing Vitest sequence seed');
    }
    export default { test: { setupFiles: ['./setup.mjs'], include: ['**/*.test.mjs*'] } };
  `);
  writeFileSync(path.join(repo, 'setup.mjs'), `
    import { readFileSync } from 'node:fs';
    if (process.env.VOCS_REPLAY_SEED && readFileSync('fixture.txt', 'utf8') !== 'neutral') {
      throw Error('missing neutral fixture');
    }
  `);
  writeFileSync(path.join(repo, 'counter.mjs'), 'export const count = 0;\n');
  // A substring match must not execute this second test file.
  writeFileSync(path.join(repo, `${file}.js`), 'throw Error("not the selected test file");\n');
  baseline = commit('broken counter');
  writeFileSync(path.join(repo, 'counter.mjs'), 'export const count = -1;\n');
  skipped = commit('conditionally skipped counter');
  writeFileSync(path.join(repo, 'counter.mjs'), 'export const count = -2;\n');
  hookError = commit('broken setup hook');
  rmSync(path.join(repo, 'counter.mjs'));
  importError = commit('missing imported module');
  writeFileSync(path.join(repo, 'counter.mjs'), 'export const count = 1;\n');
  writeFileSync(path.join(repo, file), `
    import { beforeEach, describe, it, expect } from 'vitest';
    import { count } from './counter.mjs';
    describe('counter', () => {
      beforeEach(() => { if (count === -2) throw Error('broken hook'); });
      it.skipIf(count === -1)('returns [one]', () => expect(count, 'counter regression').toBe(1));
      it('uses seed', () => {
        expect(process.env.VOCS_REPLAY_SEED, 'seed reached assertion').toBe('${fixtureSeed}');
        expect(count, 'seeded regression').toBe(1);
      });
    });
  `);
  candidate = commit('fixed counter and regression');
  writeFileSync(path.join(repo, 'README.md'), 'Different candidate build, same test.\n');
  newer = commit('next build');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

function replay({ base = baseline, head = candidate, testName = name } = {}, ...args: string[]) {
  const before = git('worktree', 'list', '--porcelain');
  const tmp = path.join(repo, 'temp worktrees');
  mkdirSync(tmp, { recursive: true });
  const run = spawnSync(process.execPath, [script, '--baseline', base, '--candidate', head,
    '--test', file, '--name', testName, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp }
  });
  expect(git('worktree', 'list', '--porcelain')).toBe(before);
  expect(readdirSync(tmp)).toEqual([]);
  expect(run.stdout, run.stderr).not.toBe('');
  return { code: run.status, result: JSON.parse(run.stdout) };
}

it('confirms the candidate assertion failed for the expected reason on the baseline', () => {
  const { code, result } = replay({}, '--expect', 'counter regression');
  expect(result).toMatchObject({ verdict: 'CONFIRMED',
    baseline: { sha: baseline, status: 'failed', message: expect.stringContaining('counter regression') },
    candidate: { sha: candidate, status: 'passed' } });
  expect(code).toBe(0);
}, 60_000);

it.each([
  ['import failure', () => importError, name, 'setup-error'],
  ['failed beforeEach', () => hookError, name, 'setup-error'],
  ['skipped assertion', () => skipped, name, 'skipped'],
  ['uncollected name', () => baseline, 'counter never declared', 'not-collected']
] as const)('does not confirm a baseline %s', (_label, base, testName, status) => {
  const { code, result } = replay({ base: base(), testName });
  expect(result).toMatchObject({ verdict: 'INCONCLUSIVE', baseline: { status },
    candidate: { status: status === 'not-collected' ? 'not-collected' : 'passed' } });
  expect(code).toBe(1);
}, 60_000);

it('blocks both sides when neutral preparation fails and saves a blocked record', () => {
  const { code, result } = replay({}, '--prepare', 'node missing-prepare.mjs', '--record', 'blocked.json');
  expect(result).toMatchObject({ verdict: 'INCONCLUSIVE',
    baseline: { status: 'setup-error', reason: expect.stringContaining('prepare failed') },
    candidate: { status: 'setup-error', reason: expect.stringContaining('prepare failed') } });
  expect(code).toBe(1);
  expect(readRecord('blocked.json').entries[0]).toMatchObject({ status: 'BLOCKED', evidenceRefs: [] });
}, 60_000);

it('does not confirm a real assertion failure for the wrong reason', () => {
  const { code, result } = replay({}, '--expect', 'something was capped');
  expect(result).toMatchObject({ verdict: 'INCONCLUSIVE', reason: expect.stringContaining('did not match --expect'),
    baseline: { status: 'failed', message: expect.stringContaining('counter regression') }, candidate: { status: 'passed' } });
  expect(code).toBe(1);
}, 60_000);

interface RecordEntry {
  criterion: string;
  check: string;
  inputs: { id: string; sha256: string }[];
  status: string;
  evidenceRefs: string[];
}

function readRecord(file: string): { version: number; task: string; entries: RecordEntry[] } {
  return JSON.parse(readFileSync(path.join(repo, file), 'utf8'));
}

function currentFrom({ version, task, entries }: ReturnType<typeof readRecord>) {
  return { version, task, entries: entries.map(({ criterion, check, inputs }) => ({ criterion, check, inputs, required: true })) };
}

it('passes both seeds and records pinned evidence that goes stale when the candidate ref moves', () => {
  const head = 'replay-candidate';
  const testName = 'counter uses seed';
  git('update-ref', `refs/heads/${head}`, candidate);
  const args = ['--prepare', prepare, '--seed', String(fixtureSeed), '--expect', 'seeded regression', '--record', recorded];
  const first = replay({ head, testName }, ...args);
  expect(first.code).toBe(0);
  expect(first.result).toMatchObject({ seed: fixtureSeed, candidate: { sha: candidate, status: 'passed' },
    baseline: { sha: baseline, status: 'failed' } });
  const firstRecord = readRecord(recorded);
  const [entry] = firstRecord.entries;
  expect(entry).toMatchObject({ criterion: `regression:${file}#${testName}`, status: 'PASS', evidenceRefs: [
    expect.stringMatching(/\.reports-.*\/baseline\.json$/), expect.stringMatching(/\.reports-.*\/candidate\.json$/)
  ] });
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  expect(entry.inputs).toEqual(expect.arrayContaining([
    { id: 'value:seed', sha256: hash(String(fixtureSeed)) }, { id: 'value:baseline', sha256: hash(baseline) },
    { id: 'value:candidate', sha256: hash(candidate) }, { id: 'value:prepare', sha256: hash(prepare) },
    { id: `file:${file}`, sha256: hash(readFileSync(path.join(repo, file))) }
  ]));
  expect(validateEvidence(firstRecord, currentFrom(firstRecord))).toMatchObject({ exitCode: 0 });

  git('update-ref', `refs/heads/${head}`, newer);
  const next = replay({ head, testName }, ...args);
  expect(next.code).toBe(0);
  expect(next.result.candidate.sha).toBe(newer);
  expect(validateEvidence(firstRecord, currentFrom(readRecord(recorded))))
    .toMatchObject({ exitCode: 1, problems: [expect.stringContaining('STALE (input "value:candidate" changed)')] });
  for (const ref of entry.evidenceRefs) {
    const report = JSON.parse(readFileSync(path.join(repo, ref), 'utf8'));
    expect(report.testResults).toHaveLength(1);
    expect(report.testResults[0].name).toMatch(/\/regression\.test\.mjs$/);
  }
}, 90_000);

it('reports usage without creating a worktree', () => {
  expect(runReplay(['--baseline', baseline], repo)).toMatchObject({ exitCode: 2,
    result: { verdict: 'INCONCLUSIVE', reason: 'Missing --candidate' } });
});
