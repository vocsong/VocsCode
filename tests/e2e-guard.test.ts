/** Guard the CLI resolution and reject JSON reports that don't prove every named suite passed. */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateE2eReport } from '../scripts/e2e-guard-report.mjs';
import { ALLOW_STALE_ENV, BUILD_OUTPUTS, staleBuildReason } from '../scripts/e2e-guard-freshness.mjs';

const root = path.resolve(import.meta.dirname, '..');
const first = 'tests/e2e.first.test.ts';
const second = 'tests/e2e.second.test.ts';

function report(...files: { name: string; statuses: string[] }[]): string {
  return JSON.stringify({ testResults: files.map(({ name, statuses }) => ({
    name: path.resolve(root, name),
    assertionResults: statuses.map((status, i) => ({ status, fullName: `test ${i}` }))
  })) });
}

/** Loaded in a child process so the guard's own module boundary is exercised, not a copy of it. */
function resolveGuardVitestBin(): string {
  const helper = pathToFileURL(path.join(root, 'scripts', 'vitest-bin.mjs')).href;
  const script = `import { resolveVitestBin } from ${JSON.stringify(helper)}; process.stdout.write(resolveVitestBin());`;
  return execFileSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' }).trim();
}

describe('e2e guard', () => {
  it('resolves a vitest CLI entry point that Node can run', () => {
    const bin = resolveGuardVitestBin();

    expect(existsSync(bin)).toBe(true);
    // Spawning it is the real check: a path that exists but is not vitest's CLI fails here.
    expect(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' })).toMatch(/^vitest\/\d+\.\d+\.\d+/);
  });

  it('accepts passed assertions in every requested file', () => {
    const result = validateE2eReport(report({ name: first, statuses: ['passed'] }, { name: second, statuses: ['passed', 'passed'] }), [first, second], 0, root);
    expect(result).toEqual({ passed: 3, failed: 0, skipped: 0, expectedSkips: 0, problems: [] });
  });

  it('rejects a failed assertion even if another assertion passed', () => {
    const result = validateE2eReport(report({ name: first, statuses: ['passed', 'failed'] }), [first], 0, root);
    expect(result).toMatchObject({ passed: 1, failed: 1 });
    expect(result.problems).toContain('1 test(s) failed');
  });

  it.each(['skipped', 'todo', 'pending'])('rejects %s assertions even alongside a pass', (status) => {
    const result = validateE2eReport(report({ name: first, statuses: ['passed', status] }), [first], 0, root);
    expect(result.skipped).toBe(1);
    expect(result.problems).toContain(`skipped: ${path.resolve(root, first)} > test 1`);
  });

  it('rejects a missing JSON report', () => {
    const result = validateE2eReport(undefined, [first], 0, root);
    expect(result.problems).toContain('no JSON report');
  });

  it.each(['', '{}', '{"testResults":[]}'])('rejects an empty report (%j)', (json) => {
    const result = validateE2eReport(json, [first], 0, root);
    expect(result.problems.length).toBeGreaterThan(0);
    expect(result.problems).toContain(`no passed tests: ${first}`);
  });

  it('rejects a collected file with no assertions', () => {
    const result = validateE2eReport(report({ name: first, statuses: [] }), [first], 0, root);
    expect(result.problems).toContain(`no tests collected: ${first}`);
    expect(result.problems).toContain(`no passed tests: ${first}`);
  });

  it('rejects a requested file that was not collected', () => {
    const result = validateE2eReport(report({ name: first, statuses: ['passed'] }), [first, second], 0, root);
    expect(result.problems).toContain(`no tests collected: ${second}`);
  });

  it('requires a passed assertion in each requested file, not merely collection', () => {
    const result = validateE2eReport(report({ name: first, statuses: ['passed'] }, { name: second, statuses: ['pending'] }), [first, second], 0, root);
    expect(result.problems).toContain(`no passed tests: ${second}`);
    expect(result.problems).toContain(`skipped: ${path.resolve(root, second)} > test 0`);
  });

  it('accepts only the skips expectedSkip vouches for, and a file whose every case is one', () => {
    const declared = (test: { fullName?: string }) => test.fullName === 'test 0';
    // first: everything skipped, all declared. second: one pass plus a declared skip.
    const ok = report({ name: first, statuses: ['skipped'] }, { name: second, statuses: ['pending', 'passed'] });
    expect(validateE2eReport(ok, [first, second], 0, root, { expectedSkip: declared })).toEqual({ passed: 1, failed: 0, skipped: 2, expectedSkips: 2, problems: [] });
    // An undeclared skip still fails, and a file with no pass that is not all declared skips fails.
    const bad = validateE2eReport(report({ name: first, statuses: ['skipped', 'skipped'] }), [first], 0, root, { expectedSkip: declared });
    expect(bad.problems).toEqual([`skipped: ${path.resolve(root, first)} > test 1`, `no passed tests: ${first}`]);
    const failed = validateE2eReport(report({ name: first, statuses: ['skipped', 'failed'] }), [first, second], 0, root, { expectedSkip: declared });
    expect(failed.problems).toEqual(['1 test(s) failed', `no passed tests: ${first}`, `no tests collected: ${second}`, `no passed tests: ${second}`]);
  });

  it('rejects a nonzero child exit even if the report claims every assertion passed', () => {
    const result = validateE2eReport(report({ name: first, statuses: ['passed'] }), [first], 2, root);
    expect(result.problems).toContain('vitest exited with status 2');
  });
});

describe('e2e guard: stale build', () => {
  let cwd: string;
  const file = (...parts: string[]) => path.join(cwd, ...parts);
  const at = (rel: string, seconds: number) => {
    mkdirSync(path.dirname(file(rel)), { recursive: true });
    if (!existsSync(file(rel))) writeFileSync(file(rel), rel);
    const time = new Date(Date.UTC(2026, 0, 1) + seconds * 1000);
    utimesSync(file(rel), time, time);
  };
  const build = (seconds: number) => { for (const output of BUILD_OUTPUTS) at(output, seconds); };
  const suite = ['tests/e2e.terminal.test.ts'];

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'vocs-e2e-fresh-'));
    execFileSync('git', ['init', '-q'], { cwd });
    writeFileSync(file('.gitignore'), 'out/\nresources/staged/\nnode_modules/\n');
    at('src/main/index.ts', 100);
    at('resources/pi/extension.ts', 100);
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it('refuses when out/ was never built', () => {
    expect(staleBuildReason({ root: cwd, files: suite, env: {} })).toMatch(/^out\/main\/index\.js is missing: run `npm run build` first/);
  });

  it('accepts a build newer than every source file', () => {
    build(200);
    expect(staleBuildReason({ root: cwd, files: suite, env: {} })).toBeUndefined();
  });

  it.each(['src/main/index.ts', 'resources/pi/extension.ts', 'src/renderer/src/new-untracked.tsx'])('refuses when %s changed after the build', (rel) => {
    build(200);
    at(rel, 300);
    expect(staleBuildReason({ root: cwd, files: suite, env: {} })).toBe(
      `out/ is older than ${rel}: run \`npm run build\` first, E2E launches the built out/ directory (set ${ALLOW_STALE_ENV}=1 to run against it anyway).`
    );
  });

  it('measures from the oldest build output and ignores Git-ignored files under resources/', () => {
    build(200);
    at('out/renderer/index.html', 50);
    expect(staleBuildReason({ root: cwd, files: suite, env: {} })).toMatch(/older than (src|resources)\//);
    build(200);
    at('resources/staged/python.exe', 900);
    expect(staleBuildReason({ root: cwd, files: suite, env: {} })).toBeUndefined();
  });

  it('skips the check for the override, a packaged app, or only the web dashboard suite', () => {
    expect(staleBuildReason({ root: cwd, files: suite, env: { [ALLOW_STALE_ENV]: '1' } })).toBeUndefined();
    expect(staleBuildReason({ root: cwd, files: suite, env: { HARNESS_E2E_EXE: 'C:/app/Vocs Code.exe' } })).toBeUndefined();
    expect(staleBuildReason({ root: cwd, files: ['tests/e2e.web-dashboard.test.ts'], env: {} })).toBeUndefined();
    expect(staleBuildReason({ root: cwd, files: ['tests/e2e.web-dashboard.test.ts', ...suite], env: {} })).toMatch(/missing/);
  });

  it('exits before starting Vitest when the build is stale, and runs it once rebuilt', () => {
    mkdirSync(file('scripts'));
    for (const script of ['e2e-guard.mjs', 'e2e-guard-report.mjs', 'e2e-guard-freshness.mjs', 'e2e-guard-parts.mjs', 'test-shard.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(root, 'scripts', script), file('scripts', script));
    }
    mkdirSync(file('node_modules/vitest'), { recursive: true });
    writeFileSync(file('node_modules/vitest/package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' } }));
    writeFileSync(file('node_modules/vitest/vitest.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(file('vitest-ran'))}, 'yes');\n`);
    const guard = () => spawnSync(process.execPath, [file('scripts/e2e-guard.mjs'), ...suite], {
      cwd, encoding: 'utf8', timeout: 20_000, env: { ...process.env, [ALLOW_STALE_ENV]: '', HARNESS_E2E_EXE: '' },
    });

    build(200);
    at('src/main/index.ts', 300);
    const stale = guard();
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('e2e guard: out/ is older than src/main/index.ts: run `npm run build` first');
    expect(existsSync(file('vitest-ran'))).toBe(false);

    build(400);
    guard(); // The fake writes no report, so the guard fails afterwards; what matters is that it ran.
    expect(readFileSync(file('vitest-ran'), 'utf8')).toBe('yes');
  });

  it('runs and validates only its CI shard of the named suites, without passing the shard on', () => {
    mkdirSync(file('scripts'));
    for (const script of ['e2e-guard.mjs', 'e2e-guard-report.mjs', 'e2e-guard-freshness.mjs', 'e2e-guard-parts.mjs', 'test-shard.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(root, 'scripts', script), file('scripts', script));
    }
    mkdirSync(file('node_modules/vitest'), { recursive: true });
    writeFileSync(file('node_modules/vitest/package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' } }));
    // Fake Vitest: records what it was asked to run and passes every named suite.
    writeFileSync(file('node_modules/vitest/vitest.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      'const args = process.argv.slice(2);',
      "const files = args.filter((arg) => arg.startsWith('tests/'));",
      `writeFileSync(${JSON.stringify(file('vitest-args.json'))}, JSON.stringify({ files, shard: process.env.VOCS_CODE_TEST_SHARD ?? null }));`,
      "const out = args.find((arg) => arg.startsWith('--outputFile=')).slice('--outputFile='.length);",
      "writeFileSync(out, JSON.stringify({ testResults: files.map((name) => ({ name: path.resolve(name), assertionResults: [{ status: 'passed', fullName: 'case' }] })) }));"
    ].join('\n'));
    const suites = ['tests/e2e.c.test.ts', 'tests/e2e.a.test.ts', 'tests/e2e.b.test.ts'];
    const guard = (shard: string) => {
      rmSync(file('vitest-args.json'), { force: true });
      const run = spawnSync(process.execPath, [file('scripts/e2e-guard.mjs'), ...suites], {
        cwd, encoding: 'utf8', timeout: 20_000, env: { ...process.env, [ALLOW_STALE_ENV]: '1', HARNESS_E2E_EXE: '', VOCS_CODE_TEST_SHARD: shard },
      });
      const ran = existsSync(file('vitest-args.json')) ? JSON.parse(readFileSync(file('vitest-args.json'), 'utf8')) as { files: string[]; shard: string | null } : undefined;
      return { status: run.status, output: run.stdout + run.stderr, ran };
    };

    const one = guard('1/2');
    expect(one.status, one.output).toBe(0);
    expect(one.ran).toEqual({ files: ['tests/e2e.a.test.ts', 'tests/e2e.c.test.ts'], shard: null });
    expect(one.output).toContain('e2e guard: shard 1/2 runs 2 of 3 suite(s)');
    expect(one.output).toContain('across 2 suite(s)');
    const two = guard('2/2');
    expect(two.status, two.output).toBe(0);
    expect(two.ran).toEqual({ files: ['tests/e2e.b.test.ts'], shard: null });
    const unsharded = guard('');
    expect(unsharded.ran?.files).toEqual(suites);
    // A shard that owns nothing fails before starting Vitest rather than passing green-but-dark.
    const empty = guard('4/4');
    expect(empty.status).toBe(2);
    expect(empty.output).toContain('owns none of the 3 named suite(s)');
    expect(empty.ran).toBeUndefined();
  });
});
