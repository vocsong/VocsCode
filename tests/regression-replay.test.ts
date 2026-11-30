import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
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
const prepare = 'node "prepare.mjs"';
const recorded = 'evidence folder/replay record.json';
const seededName = `uses seed "exactly" & 'literally' \\`;
const vitestManifest = fileURLToPath(new URL('../node_modules/vitest/package.json', import.meta.url));
const interruptFixture = fileURLToPath(new URL('./fixtures/regression-replay/interrupt.ps1', import.meta.url));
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
  writeFileSync(path.join(repo, 'prepare.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    if (existsSync('node_modules') || existsSync('../node_modules')) throw Error('shared deps present during prepare');
    writeFileSync('fixture.txt', 'neutral');
  `);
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
    import { writeFileSync } from 'node:fs';
    import { homedir } from 'node:os';
    describe('counter', () => {
      beforeEach(() => { if (count === -2) throw Error('broken hook'); });
      it.skipIf(count === -1)('returns [one]', () => expect(count, 'counter regression').toBe(1));
      it(${JSON.stringify(seededName)}, () => {
        expect(process.env.VOCS_REPLAY_SEED, 'seed reached assertion').toBe('${fixtureSeed}');
        expect(count, 'seeded regression in ' + homedir()).toBe(1);
      });
      it('waits for interrupt', async () => {
        writeFileSync(process.env.REPLAY_MARKER, process.cwd());
        await new Promise(resolve => setTimeout(resolve, 10_000));
      }, 15_000);
    });
  `);
  candidate = commit('fixed counter and regression');
  writeFileSync(path.join(repo, 'README.md'), 'Different candidate build, same test.\n');
  newer = commit('next build');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

function replayEnv(tmp: string) {
  mkdirSync(tmp, { recursive: true });
  return { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
}

function replayArgs({ base = baseline, head = candidate, testName = name } = {}, ...args: string[]) {
  return ['--baseline', base, '--candidate', head, '--test', file, '--name', testName, ...args];
}

function invokeReplay(args: string[]) {
  const before = git('worktree', 'list', '--porcelain');
  const tmp = path.join(repo, 'temp worktrees');
  const run = spawnSync(process.execPath, [script, ...args], {
    cwd: repo, encoding: 'utf8', env: replayEnv(tmp)
  });
  expect(git('worktree', 'list', '--porcelain')).toBe(before);
  expect(readdirSync(tmp)).toEqual([]);
  expect(run.stdout, run.stderr).not.toBe('');
  return { code: run.status, result: JSON.parse(run.stdout) };
}

function replay(options: Parameters<typeof replayArgs>[0], ...args: string[]) {
  return invokeReplay(replayArgs(options, ...args));
}

it('cleans the worktree and scoped dependency link when interrupted in Vitest', async () => {
  const before = git('worktree', 'list', '--porcelain');
  const tmp = path.join(repo, 'interrupt temp');
  const marker = path.join(repo, 'vitest-started');
  const args = [script, ...replayArgs({ testName: 'counter waits for interrupt' })];
  const isWindows = process.platform === 'win32';
  const env = { ...replayEnv(tmp), REPLAY_MARKER: marker };
  const child = isWindows
    ? spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', interruptFixture], {
      cwd: repo, windowsHide: true, env: { ...env, REPLAY_NODE: process.execPath,
        REPLAY_COMMAND: args.map(arg => `"${arg}"`).join(' ') }
    })
    : spawn(process.execPath, args, { cwd: repo, env });
  let diagnostics = '';
  child.stderr.on('data', (chunk: Buffer) => { diagnostics += chunk.toString(); });
  child.stdout.resume();
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  try {
    if (!isWindows) {
      for (let i = 0; i < 600 && !existsSync(marker) && child.exitCode === null; i++) await delay(50);
      expect(existsSync(marker)).toBe(true);
      expect(child.kill('SIGINT')).toBe(true);
    }
    const exit = await closed;
    expect(existsSync(marker), diagnostics).toBe(true);
    expect(exit, diagnostics).toEqual(isWindows ? { code: 149, signal: null } : { code: null, signal: 'SIGINT' });
    const tree = readFileSync(marker, 'utf8');
    expect(existsSync(vitestManifest)).toBe(true);
    expect(existsSync(path.join(tree, 'node_modules'))).toBe(false);
    expect(existsSync(path.join(path.dirname(tree), 'node_modules'))).toBe(false);
    expect(git('worktree', 'list', '--porcelain')).toBe(before);
    expect(readdirSync(tmp)).toEqual([]);
  } finally {
    if (!isWindows && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    // The pre-fix run can strand a junction. Never let fixture teardown traverse it.
    for (const dir of readdirSync(tmp)) {
      const scratch = path.join(tmp, dir);
      for (const parent of [scratch, path.join(scratch, 'tree-baseline'), path.join(scratch, 'tree-candidate')]) {
        const link = path.join(parent, 'node_modules');
        if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
      }
    }
    rmSync(tmp, { recursive: true, force: true });
    git('worktree', 'prune', '--expire', 'now');
  }
}, 60_000);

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

it('passes both seeds, records portable argv and evidence, and goes stale when the candidate ref moves', () => {
  const head = 'replay-candidate';
  const testName = `counter ${seededName}`;
  git('update-ref', `refs/heads/${head}`, candidate);
  mkdirSync(path.join(repo, path.dirname(recorded)), { recursive: true });
  const args = ['--prepare', prepare, '--seed', String(fixtureSeed), '--expect', 'seeded regression'];
  const first = replay({ head, testName }, ...args, `--record=${path.join(repo, recorded)}`);
  expect(first.code).toBe(0);
  expect(first.result).toMatchObject({ seed: fixtureSeed, candidate: { sha: candidate, status: 'passed' },
    baseline: { sha: baseline, status: 'failed' } });
  const firstRecord = readRecord(recorded);
  const [entry] = firstRecord.entries;
  const prefix = 'node scripts/regression-replay.mjs argv=';
  expect(entry.check.startsWith(prefix)).toBe(true);
  const argv: string[] = JSON.parse(entry.check.slice(prefix.length));
  expect(argv).toEqual(replayArgs({ head, testName }, ...args, `--record=${recorded}`));
  expect(entry).toMatchObject({ criterion: `regression:${file}#${testName}`, status: 'PASS', evidenceRefs: [
    expect.stringMatching(/\.reports-.*\/baseline\.json$/), expect.stringMatching(/\.reports-.*\/candidate\.json$/)
  ] });
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  expect(entry.inputs).toEqual(expect.arrayContaining([
    { id: 'value:seed', sha256: hash(String(fixtureSeed)) }, { id: 'value:baseline', sha256: hash(baseline) },
    { id: 'value:candidate', sha256: hash(candidate) }, { id: 'value:prepare', sha256: hash(prepare) },
    { id: 'value:node', sha256: hash(process.version) },
    { id: 'value:vitest', sha256: hash(JSON.parse(readFileSync(vitestManifest, 'utf8')).version) },
    { id: 'value:platform', sha256: hash(`${process.platform}/${process.arch}/${release()}`) },
    { id: `file:${file}`, sha256: hash(readFileSync(path.join(repo, file))) }
  ]));
  expect(validateEvidence(firstRecord, currentFrom(firstRecord))).toMatchObject({ exitCode: 0 });

  git('update-ref', `refs/heads/${head}`, newer);
  const next = invokeReplay(argv);
  expect(next.code).toBe(0);
  expect(next.result.candidate.sha).toBe(newer);
  expect(validateEvidence(firstRecord, currentFrom(readRecord(recorded))))
    .toMatchObject({ exitCode: 1, problems: [expect.stringContaining('STALE (input "value:candidate" changed)')] });
  const portable = [JSON.stringify(firstRecord)];
  for (const [i, ref] of entry.evidenceRefs.entries()) {
    expect(path.isAbsolute(ref)).toBe(false);
    const text = readFileSync(path.join(repo, path.dirname(recorded), ref), 'utf8');
    portable.push(text);
    const report = JSON.parse(text);
    expect(report.testResults).toHaveLength(1);
    expect(report.testResults[0].name).toBe(`<${i === 0 ? 'baseline' : 'candidate'}>/${file}`);
    if (i === 0) expect(text).toContain('seeded regression in <home>');
  }
  for (const absolute of [tmpdir(), realpathSync(tmpdir()), homedir(), repo]) {
    for (const variant of [absolute, absolute.replaceAll('\\', '/'), JSON.stringify(absolute).slice(1, -1)]) {
      expect(portable.join('\n').toLowerCase()).not.toContain(variant.toLowerCase());
    }
  }
}, 90_000);

it('records FAIL rather than PASS or BLOCKED when the baseline also passes', () => {
  const { code, result } = replay({ base: candidate }, '--record', 'failed.json');
  expect(code).toBe(1);
  expect(result).toMatchObject({ baseline: { status: 'passed' }, candidate: { status: 'passed' } });
  expect(readRecord('failed.json').entries[0]).toMatchObject({ status: 'FAIL' });
}, 60_000);

it('cleans both worktrees after the baseline test path throws during setup', () => {
  rmSync(path.join(repo, file));
  mkdirSync(path.join(repo, file));
  writeFileSync(path.join(repo, file, 'tracked.txt'), 'baseline has a directory at the test path');
  const collision = commit('directory collides with copied test path');
  const { code, result } = replay({ base: collision });
  expect(code).toBe(1);
  expect(result).toMatchObject({ baseline: { status: 'setup-error', reason: 'Test path is not a regular file in the worktree' },
    candidate: { status: 'passed' } });
}, 60_000);

it('reports exit 2 from the CLI without creating a worktree', async () => {
  const result = { verdict: 'INCONCLUSIVE', reason: 'Missing --candidate' };
  expect(invokeReplay(['--baseline', baseline])).toEqual({ code: 2, result });
  expect(await runReplay(['--baseline', baseline], repo)).toEqual({ exitCode: 2, result });
});
