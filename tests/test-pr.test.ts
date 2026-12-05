/**
 * The hosted develop PR gate (`npm run test:pr`) in a scratch repository with a fake Vitest: the
 * allowlist plus the diff's affected files, the opt-in exclusions, the cap and the full-run fallbacks.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { affectedExtras } from '../scripts/test-changed-scope.mjs';

const scripts = path.resolve(import.meta.dirname, '../scripts');

/** Fake Vitest CLI and node API share the same logging and JSON report behavior. */
const FAKE_COMMON = `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const affected = (process.env.FAKE_AFFECTED || '').split(',').filter(Boolean);
const uncollected = (process.env.FAKE_UNCOLLECTED || '').split(',');
function log(args) {
  appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
  if (process.env.VOCS_CODE_TEST_SHARD) appendFileSync(process.env.FAKE_LOG + '.shard', process.env.VOCS_CODE_TEST_SHARD + '\\n');
}
function report(files, output) {
  const skip = (process.env.FAKE_SKIP || '').split(',');
  const testResults = files.filter((file) => !uncollected.includes(file)).map((file) => ({ name: path.resolve(file), assertionResults: [{ status: skip.includes(file) ? 'skipped' : 'passed', title: 'case', fullName: 'case', ancestorTitles: [] }] }));
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify({ testResults }));
}
`;

const FAKE_VITEST = `${FAKE_COMMON}
const args = process.argv.slice(2);
log(args);
const value = (prefix) => args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
if (args[0] === 'list') {
  writeFileSync(value('--json='), JSON.stringify(affected.map((file) => ({ file: path.resolve(file) }))));
} else {
  const filters = args.slice(1).filter((arg, i, all) => !arg.startsWith('-') && all[i - 1] !== '--exclude');
  // No file filters is the full suite, which here is the one allowlisted file plus an unrelated one.
  report(filters.length ? filters : ['tests/allowed.test.ts', 'tests/other.test.ts'], value('--outputFile='));
}
`;

const FAKE_VITEST_NODE = `${FAKE_COMMON}
export function createVitest(_mode, options) {
  return {
    globTestSpecifications: () => affected.map((file) => ({ moduleId: path.resolve(file) })),
    standalone: () => {},
    runTestSpecifications(specs) {
      const files = specs.map(({ moduleId }) => path.relative(options.root, moduleId).replaceAll('\\\\', '/'));
      const workers = options.maxWorkers ? ['--maxWorkers=' + options.maxWorkers] : [];
      log(['run', '--exact', ...workers, ...files]);
      report(files, options.outputFile);
      return { testModules: [] };
    },
    close: () => {},
  };
}
`;

let cwd: string;
const file = (...parts: string[]) => path.join(cwd, ...parts);
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
  '-c', 'core.hooksPath=.git/no-hooks', ...args,
], { cwd, stdio: 'pipe' }).toString();

function gate(env: Record<string, string> = {}) {
  writeFileSync(file('vitest.log'), '');
  rmSync(file('vitest.log.shard'), { force: true });
  rmSync(file('out'), { recursive: true, force: true });
  const result = spawnSync(process.execPath, [file('scripts/test-pr.mjs')], {
    cwd, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, VOCS_CODE_TEST_SHARD: '', VOCS_CODE_TEST_BASE: 'develop', VOCS_CODE_PR_AFFECTED_CAP: '120',
      VOCS_CODE_TEST_REPORT: file('out', 'report.json'), FAKE_LOG: file('vitest.log'), ...env },
  });
  const calls = readFileSync(file('vitest.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return {
    status: result.status, output: result.stdout + result.stderr, calls, runs: calls.filter((call) => call[0] === 'run'),
    childSawShard: existsSync(file('vitest.log.shard'))
  };
}

/** The test files a gate run asked Vitest to run, from every `run` call. */
const ranFiles = (runs: string[][]) => runs.flatMap((run) => run.slice(1).filter((arg, i, all) => !arg.startsWith('-') && all[i - 1] !== '--exclude'));

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'vocs-test-pr-'));
  mkdirSync(file('scripts'));
  for (const script of ['test-pr.mjs', 'test-changed-scope.mjs', 'test-changed-selected.mjs', 'test-shard.mjs', 'vitest-bin.mjs', 'test-report-check.mjs', 'e2e-guard-report.mjs', 'test-platform-gates.mjs']) {
    copyFileSync(path.join(scripts, script), file('scripts', script));
  }
  writeFileSync(file('scripts', 'pr-test-files.json'), JSON.stringify(['tests/allowed.test.ts']));
  // Sources the skip check reads: only extra.test.ts declares a gate for its case.
  mkdirSync(file('tests'));
  writeFileSync(file('tests/allowed.test.ts'), "it('case', () => {});\n");
  writeFileSync(file('tests/extra.test.ts'), "it.runIf(process.env.VOCS_OPT_IN === '1')('case', () => {});\n");
  writeFileSync(file('tests/plain.test.ts'), "it('case', () => {});\n");
  mkdirSync(file('node_modules/vitest'), { recursive: true });
  // The real TypeScript parser, which the skip check loads from the scratch repo's node_modules.
  symlinkSync(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), file('node_modules/typescript'), 'junction');
  writeFileSync(file('node_modules/vitest/package.json'), JSON.stringify({
    name: 'vitest', bin: { vitest: 'vitest.mjs' }, exports: { './package.json': './package.json', './node': './node.mjs' },
  }));
  writeFileSync(file('node_modules/vitest/vitest.mjs'), FAKE_VITEST);
  writeFileSync(file('node_modules/vitest/node.mjs'), FAKE_VITEST_NODE);
  writeFileSync(file('.gitignore'), 'node_modules/\nvitest.log\nvitest.log.shard\nout/\n');
  git('init', '-b', 'develop');
  writeFileSync(file('src.ts'), 'export const a = 1;');
  git('add', '.');
  git('commit', '-m', 'Base');
  git('switch', '-c', 'feature');
  writeFileSync(file('src.ts'), 'export const a = 2;');
  git('commit', '-am', 'Change the source');
});

afterEach(() => {
  // Drop the link itself first so the cleanup can never reach the real TypeScript install.
  unlinkSync(file('node_modules/typescript'));
  rmSync(cwd, { recursive: true, force: true });
});

describe('develop PR gate', () => {
  it('runs the allowlist in parallel, then only the affected offline files the allowlist lacks, serially', () => {
    const affected = 'tests/allowed.test.ts,tests/extra.test.ts,tests/e2e.files.test.ts,tests/pi.integration.test.ts,tests/smoke.live.test.ts';
    const { status, output, calls, runs } = gate({ FAKE_AFFECTED: affected });
    expect(status, output).toBe(0);
    const base = git('rev-parse', 'develop').trim();
    expect(calls[0]).toEqual(expect.arrayContaining(['list', '--filesOnly', '--changed', base, '--exclude', 'tests/smoke.remote-live.test.ts']));
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual(expect.arrayContaining(['--fileParallelism', '--maxWorkers=2', 'tests/allowed.test.ts']));
    expect(runs[1].filter((arg) => !arg.startsWith('-'))).toEqual(['run', 'tests/extra.test.ts']);
    expect(runs[1]).toContain('--exact');
    expect(runs[1].some((arg) => arg.startsWith('--maxWorkers'))).toBe(false);
    // The timing summary sees both runs in the one report.
    const merged = JSON.parse(readFileSync(file('out', 'report.json'), 'utf8')) as { testResults: { name: string }[] };
    expect(merged.testResults.map((result) => path.basename(result.name))).toEqual(['allowed.test.ts', 'extra.test.ts']);
  });

  it('holds allowlist and affected files to the no-skip check, accepting only skips a file declares', () => {
    const declared = gate({ FAKE_AFFECTED: 'tests/extra.test.ts', FAKE_SKIP: 'tests/extra.test.ts' });
    expect(declared.status, declared.output).toBe(0);
    expect(declared.output).toContain('1 skipped by a declared platform or opt-in gate');
    const allowlisted = gate({ FAKE_AFFECTED: 'tests/extra.test.ts', FAKE_SKIP: 'tests/allowed.test.ts' });
    expect(allowlisted.status).toBe(1);
    expect(allowlisted.output).toContain('skipped:');
    // The affected files still ran, so one CI run shows every failure.
    expect(allowlisted.runs).toHaveLength(2);
    const affected = gate({ FAKE_AFFECTED: 'tests/plain.test.ts', FAKE_SKIP: 'tests/plain.test.ts' });
    expect(affected.status).toBe(1);
    expect(affected.output).toContain(`skipped: ${path.resolve(cwd, 'tests/plain.test.ts')} > case`);
  });

  it('runs only the allowlist when the diff reaches nothing else', () => {
    const { status, runs } = gate({ FAKE_AFFECTED: 'tests/allowed.test.ts' });
    expect(status).toBe(0);
    expect(runs).toHaveLength(1);
  });

  it('runs the full offline suite instead when the affected files exceed the cap', () => {
    const { status, output, runs } = gate({ FAKE_AFFECTED: 'tests/a.test.ts,tests/b.test.ts,tests/c.test.ts', VOCS_CODE_PR_AFFECTED_CAP: '2' });
    expect(status, output).toBe(0);
    expect(output).toContain('3 affected test files exceed the cap of 2');
    expect(runs).toEqual([['run', '--exclude', 'tests/smoke.remote-live.test.ts', '--reporter=default', '--reporter=json', `--outputFile=${file('out', 'report.json')}`]]);
  });

  it('runs the full offline suite without consulting the graph when the lockfile changed', () => {
    writeFileSync(file('package-lock.json'), '{}');
    git('add', 'package-lock.json');
    git('commit', '-m', 'Lockfile');
    const { status, output, calls } = gate({ FAKE_AFFECTED: 'tests/extra.test.ts' });
    expect(status, output).toBe(0);
    expect(output).toContain('package-lock.json changed');
    expect(calls).toHaveLength(1);
    expect(calls[0].filter((arg) => !arg.startsWith('-'))).toEqual(['run', 'tests/smoke.remote-live.test.ts']);
  });

  it('falls back to the full offline suite, still checking the allowlist, when the base is missing', () => {
    const green = gate({ VOCS_CODE_TEST_BASE: 'origin/nowhere' });
    expect(green.status, green.output).toBe(0);
    expect(green.output).toContain('origin/nowhere does not resolve to a commit');
    expect(green.calls.map((call) => call[0])).toEqual(['run']);
    // A skipped allowlist file inside the full run still fails the no-skip guard.
    const skipped = gate({ VOCS_CODE_TEST_BASE: 'origin/nowhere', FAKE_SKIP: 'tests/allowed.test.ts' });
    expect(skipped.status).toBe(1);
    expect(skipped.output).toContain('skipped:');
  });
});

describe('develop PR gate in CI shards', () => {
  const affected = 'tests/allowed.test.ts,tests/extra.test.ts,tests/plain.test.ts';

  it('runs every selected file in exactly one shard, holding each shard to the no-skip check on what it owns', () => {
    const one = gate({ FAKE_AFFECTED: affected, VOCS_CODE_TEST_SHARD: '1/2' });
    const two = gate({ FAKE_AFFECTED: affected, VOCS_CODE_TEST_SHARD: '2/2' });
    expect(one.status, one.output).toBe(0);
    expect(two.status, two.output).toBe(0);
    // Shard 1 owns the allowlist file (still in parallel) and one affected file; shard 2 the other.
    expect(one.runs[0]).toEqual(expect.arrayContaining(['--fileParallelism', '--maxWorkers=2', 'tests/allowed.test.ts']));
    expect(ranFiles(one.runs)).toEqual(['tests/allowed.test.ts', 'tests/extra.test.ts']);
    expect(ranFiles(two.runs)).toEqual(['tests/plain.test.ts']);
    // A shard without allowlist files still leaves its affected results in the one report.
    const report = JSON.parse(readFileSync(file('out', 'report.json'), 'utf8')) as { testResults: { name: string }[] };
    expect(report.testResults.map((result) => path.basename(result.name))).toEqual(['plain.test.ts']);
    const skipped = gate({ FAKE_AFFECTED: affected, VOCS_CODE_TEST_SHARD: '2/2', FAKE_SKIP: 'tests/plain.test.ts' });
    expect(skipped.status).toBe(1);
    expect(skipped.output).toContain('skipped:');
  });

  it('splits the full-suite fallback too, checking the allowlist in the shard that owns it', () => {
    const fallback = { FAKE_AFFECTED: affected, VOCS_CODE_PR_AFFECTED_CAP: '1' };
    const one = gate({ ...fallback, VOCS_CODE_TEST_SHARD: '1/2' });
    const two = gate({ ...fallback, VOCS_CODE_TEST_SHARD: '2/2' });
    expect(one.status, one.output).toBe(0);
    expect(two.status, two.output).toBe(0);
    expect(one.output).toContain('2 affected test files exceed the cap of 1: running the full offline suite (shard 1/2)');
    expect([...ranFiles(one.runs), ...ranFiles(two.runs)].sort()).toEqual(affected.split(','));
    expect(ranFiles(one.runs)).toContain('tests/allowed.test.ts');
    // Neither the file listing nor the run inherits the shard.
    expect(one.calls.map((call) => call[0])).toEqual(['list', 'list', 'run']);
    expect(one.childSawShard).toBe(false);
    const skipped = gate({ ...fallback, VOCS_CODE_TEST_SHARD: '1/2', FAKE_SKIP: 'tests/allowed.test.ts' });
    expect(skipped.status).toBe(1);
    expect(skipped.output).toContain('skipped:');
  });

  it('fails the full-suite fallback in some shard when Vitest stops discovering an allowlisted file', () => {
    // Discovery (the fake's list) has lost tests/allowed.test.ts; the unsharded fallback fails it as uncollected.
    const fallback = { FAKE_AFFECTED: 'tests/extra.test.ts,tests/plain.test.ts', FAKE_UNCOLLECTED: 'tests/allowed.test.ts', VOCS_CODE_PR_AFFECTED_CAP: '1' };
    const unsharded = gate(fallback);
    expect(unsharded.status).toBe(1);
    expect(unsharded.output).toContain('no tests collected');
    const shards = ['1/2', '2/2'].map((shard) => gate({ ...fallback, VOCS_CODE_TEST_SHARD: shard }));
    const owner = shards.find((run) => ranFiles(run.runs).includes('tests/allowed.test.ts'));
    expect(owner?.status).toBe(1);
    expect(owner?.output).toContain('no tests collected');
  });

  it('runs nothing, rather than the whole suite, in a fallback shard that owns no files', () => {
    // Three files, four shards: shard 4/4 owns none and must not call Vitest without file filters.
    const empty = gate({ FAKE_AFFECTED: 'tests/allowed.test.ts,tests/extra.test.ts,tests/plain.test.ts', VOCS_CODE_PR_AFFECTED_CAP: '1', VOCS_CODE_TEST_SHARD: '4/4' });
    expect(empty.status, empty.output).toBe(0);
    expect(empty.output).toContain('This shard runs 0 offline file(s).');
    expect(empty.runs).toEqual([]);
  });

  it('still runs and checks an empty allowlist unsharded, as before sharding', () => {
    writeFileSync(file('scripts', 'pr-test-files.json'), '[]');
    const { status, runs } = gate({ FAKE_AFFECTED: '' });
    expect(runs).toHaveLength(1);
    expect(status).toBe(2);
  });

  it('keeps the shard from the Vitest children it starts, and rejects a malformed shard', () => {
    const run = gate({ FAKE_AFFECTED: affected, VOCS_CODE_TEST_SHARD: '1/2' });
    expect(run.status, run.output).toBe(0);
    expect(run.childSawShard).toBe(false);
    const bad = gate({ FAKE_AFFECTED: affected, VOCS_CODE_TEST_SHARD: '3/2' });
    expect(bad.status).not.toBe(0);
    expect(bad.output).toContain('VOCS_CODE_TEST_SHARD must be <index>/<total>');
    expect(bad.runs).toEqual([]);
  });
});

describe('affected extras', () => {
  it('drops allowlisted, E2E, live and integration files, normalising and de-duplicating paths', () => {
    expect(affectedExtras(['tests\\b.test.tsx', 'tests/a.test.ts', 'tests/a.test.ts', 'tests/e2e.git.test.ts', 'tests/smoke.remote-live.test.ts', 'tests/x.integration.test.ts', 'tests/keep.test.ts'], ['tests/keep.test.ts']))
      .toEqual(['tests/a.test.ts', 'tests/b.test.tsx']);
  });
});
