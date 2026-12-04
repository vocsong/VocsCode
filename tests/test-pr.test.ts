/**
 * The hosted develop PR gate (`npm run test:pr`) in a scratch repository with a fake Vitest: the
 * allowlist plus the diff's affected files, the opt-in exclusions, the cap and the full-run fallbacks.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { affectedExtras, scannedSuites } from '../scripts/test-changed-scope.mjs';

const scripts = path.resolve(import.meta.dirname, '../scripts');

/**
 * Fake Vitest: `list` answers FAKE_AFFECTED as the import graph's selection; `run` logs its
 * arguments and writes a JSON report where every named file passes, except FAKE_SKIP files skip.
 */
const FAKE_VITEST = `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
const value = (prefix) => args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
if (args[0] === 'list') {
  const files = (process.env.FAKE_AFFECTED || '').split(',').filter(Boolean);
  writeFileSync(value('--json='), JSON.stringify(files.map((file) => ({ file: path.resolve(file) }))));
} else {
  const filters = args.slice(1).filter((arg, i, all) => !arg.startsWith('-') && all[i - 1] !== '--exclude');
  // No file filters is the full suite, which here is the one allowlisted file plus an unrelated one.
  const named = filters.length ? filters : ['tests/allowed.test.ts', 'tests/other.test.ts'];
  const skip = (process.env.FAKE_SKIP || '').split(',');
  const testResults = named.map((file) => ({ name: path.resolve(file), assertionResults: [{ status: skip.includes(file) ? 'skipped' : 'passed', title: 'case', fullName: 'case', ancestorTitles: [] }] }));
  mkdirSync(path.dirname(value('--outputFile=')), { recursive: true });
  writeFileSync(value('--outputFile='), JSON.stringify({ testResults }));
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
  const result = spawnSync(process.execPath, [file('scripts/test-pr.mjs')], {
    cwd, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, VOCS_CODE_TEST_BASE: 'develop', VOCS_CODE_TEST_REPORT: file('out', 'report.json'), FAKE_LOG: file('vitest.log'), ...env },
  });
  const calls = readFileSync(file('vitest.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { status: result.status, output: result.stdout + result.stderr, calls, runs: calls.filter((call) => call[0] === 'run') };
}

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'vocs-test-pr-'));
  mkdirSync(file('scripts'));
  for (const script of ['test-pr.mjs', 'test-changed-scope.mjs', 'vitest-bin.mjs', 'test-report-check.mjs', 'e2e-guard-report.mjs', 'test-platform-gates.mjs']) {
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
  writeFileSync(file('node_modules/vitest/package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' } }));
  writeFileSync(file('node_modules/vitest/vitest.mjs'), FAKE_VITEST);
  writeFileSync(file('.gitignore'), 'node_modules/\nvitest.log\nout/\n');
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

describe('affected extras', () => {
  it('drops allowlisted, E2E, live and integration files, normalising and de-duplicating paths', () => {
    expect(affectedExtras(['tests\\b.test.tsx', 'tests/a.test.ts', 'tests/a.test.ts', 'tests/e2e.git.test.ts', 'tests/smoke.remote-live.test.ts', 'tests/x.integration.test.ts', 'tests/keep.test.ts'], ['tests/keep.test.ts']))
      .toEqual(['tests/a.test.ts', 'tests/b.test.tsx']);
  });
});

describe('scanned suites', () => {
  it('selects the stylesheet layer check for renderer CSS edits only', () => {
    expect(scannedSuites(['src\\renderer\\src\\ui-zen.css', 'src/renderer/src/components/settings.css'])).toEqual(['tests/store-reset-and-layers.test.ts']);
    expect(scannedSuites(['src/renderer/src/App.tsx', 'docs/TESTING.md', 'relay/src/page.css'])).toEqual([]);
  });

  it('names only suites that exist and the hosted gate already runs', () => {
    const allowlist: string[] = JSON.parse(readFileSync(path.join(process.cwd(), 'scripts/pr-test-files.json'), 'utf8'));
    for (const suite of scannedSuites(['src/renderer/src/styles.css'])) expect(allowlist).toContain(suite);
  });
});
