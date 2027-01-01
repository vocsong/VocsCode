/** The closing check of a CI run: what it accepts as proof that a test group ran, and what it refuses. Report only. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ARTIFACT_PREFIX, checkMatrix, exemptions, EXEMPTIONS, PROBLEMS, readReports, REPORT_FILE, summary, type Expected, type MatrixInput } from '../scripts/matrix-check.mjs';
import { countTests } from '../scripts/group-report.mjs';
import testMatrix from './fixtures/test-matrix.json';
import type { gh } from '../src/main/git/exec';
import { jobTestMatrix, matrixSchema } from '../src/main/verification/matrix';
import { MATRIX_EXEMPTIONS, MATRIX_PROBLEMS, type TestMatrix } from '../src/shared/test-matrix';

vi.mock('../src/renderer/src/api', () => ({ invoke: vi.fn(), invokeErrorMessage: String }));
vi.mock('../src/renderer/src/components/ui', () => ({ Button: () => null, Icon: () => null, Spinner: () => null }));
const { TestMatrixTable } = await import('../src/renderer/src/components/bots/TestMatrix');

const root = path.resolve(import.meta.dirname, '..');
const expected = JSON.parse(readFileSync(path.join(root, 'scripts/matrix-expected.json'), 'utf8')) as Expected;
const scratch = mkdtempSync(path.join(tmpdir(), 'vocs-matrix-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const commit = 'c'.repeat(40);
const head = 'a'.repeat(40);
type Kind = MatrixInput['kind'];
interface Report { suite: string; shard: number; shards: number; commit: string; runId: number | null; platform: string; arch: string; tests: Record<string, unknown> | null; package?: object }
type Sent = { artifact: string; report: Report };

/** A run in which everything happened as it should, and what one test changes about it. */
function run(kind: Kind, change: (world: { reports: Sent[]; input: MatrixInput; of: (artifact: string) => Report }) => void = () => undefined) {
  const cells = expected.groups.flatMap((group) => Array.from({ length: group.shards }, (_, at) => ({ group, shard: at + 1 })));
  const reports = cells.filter(({ group }) => group.runs.includes(kind)).map(({ group, shard }): Sent => ({
    artifact: `${ARTIFACT_PREFIX}${group.suite}-${shard}`,
    report: {
      ...{ schemaVersion: 1 }, suite: group.suite, shard, shards: group.shards, commit, runId: 42, platform: group.system === 'linux' ? 'linux' : 'win32', arch: 'x64',
      tests: { passed: 10, failed: 0, skipped: 0, undeclaredSkips: 0, undeclaredNames: [], files: 2, filesSha256: `${shard}`.repeat(64), testsSha256: `${shard}`.repeat(64), success: true },
      ...(group.package ? { package: { name: 'dist/win-unpacked/resources/app.asar', sha256: 'f'.repeat(64) } } : {})
    }
  }));
  const jobs = [
    ...cells.map(({ group, shard }) => ({ name: group.job.replace('{shard}', String(shard)), conclusion: group.runs.includes(kind) ? 'success' : 'skipped', labels: [group.runner] })),
    ...expected.uncounted.map(({ job }) => ({ name: job, conclusion: 'success', labels: ['ubuntu-latest'] }))
  ];
  const input: MatrixInput = { expected, kind, commit, runId: 42, jobs, reports };
  change({ reports, input, of: (artifact) => reports.find((entry) => entry.artifact === `${ARTIFACT_PREFIX}${artifact}`)!.report });
  return checkMatrix(input);
}
const drop = (reports: unknown[], at: number) => reports.splice(at, 1);
const wrong = (matrix: ReturnType<typeof checkMatrix>) => Object.fromEntries(matrix.groups.filter(({ state }) => state === 'problem').map(({ suite, shard, problems }) => [`${suite}-${shard}`, problems.map(({ code, detail }) => (detail === undefined ? code : `${code}: ${detail}`))]));

describe('the closing check', () => {
  it('expects other groups of a develop PR than of a push to develop, and never counts macOS as done', () => {
    const [pr, push] = [run('develop-pr'), run('release')];
    expect([pr.verdict, pr.expected, pr.arrived]).toEqual(['complete', 6, 6]);
    expect([push.verdict, push.expected, push.arrived]).toEqual(['complete', 9, 9]);
    expect(pr.groups.filter(({ state }) => state === 'other-run').map(({ suite }) => suite)).toEqual(['e2e', 'e2e', 'e2e', 'e2e', 'windows-offline', 'packaged']);
    expect(push.groups.filter(({ state }) => state === 'other-run').map(({ suite }) => suite)).toEqual(['builders', 'bots-e2e', 'bots-e2e']);
    for (const matrix of [pr, push]) {
      expect(matrix.systemsNotRun).toEqual(['macos']);
      expect(matrix.uncounted.map(({ state }) => state)).toEqual(['uncounted']);
      expect(summary({ ...matrix, commit, source: 'target' })).toContain('| macOS | All tests | – | – | ⚪ not run: CI has no job for it |');
    }
  });

  it('Q07: refuses a run with one shard left out, although every job ended with success', () => {
    const matrix = run('release', ({ reports }) => drop(reports, reports.findIndex(({ artifact }) => artifact.endsWith('e2e-3'))));
    expect(matrix.verdict).toBe('incomplete');
    expect(wrong(matrix)).toEqual({ 'e2e-3': ['missing'] });
    expect(summary({ ...matrix, commit, source: 'target' })).toMatch(/Incomplete: 8 of 9[^]*E2E without provider credit 3\/4 \| – \| – \| ❌ no report arrived/);
  });

  it('Q07: refuses one report sent twice, in place of another shard or beside it', () => {
    const instead = run('release', ({ reports, of }) => { reports.find(({ artifact }) => artifact.endsWith('e2e-2'))!.report = of('e2e-1'); });
    expect(instead.verdict).toBe('incomplete');
    expect(wrong(instead)).toEqual({ 'e2e-1': ['duplicate: 2', 'wrong-artifact: test-group-e2e-2'], 'e2e-2': ['missing'] });
    // The same work with only the number changed.
    const renamed = run('release', ({ reports, of }) => { reports.find(({ artifact }) => artifact.endsWith('e2e-2'))!.report = { ...of('e2e-1'), shard: 2 }; });
    expect(wrong(renamed)).toEqual({ 'e2e-1': ['same-tests: shard 2'], 'e2e-2': ['same-tests: shard 1'] });
    // Halves of one file name the same file, so only the same tests are a repeat.
    const half = (testsSha256: string) => run('develop-pr', ({ of }) => { Object.assign(of('bots-e2e-2').tests!, { filesSha256: of('bots-e2e-1').tests!.filesSha256, testsSha256 }); });
    expect(half('2'.repeat(64)).verdict).toBe('complete');
    expect(wrong(half('1'.repeat(64)))).toEqual({ 'bots-e2e-1': ['same-tests: shard 2'], 'bots-e2e-2': ['same-tests: shard 1'] });
    const beside = run('release', ({ reports, of }) => { reports.push({ artifact: `${ARTIFACT_PREFIX}more`, report: of('packaged-1') }); });
    expect(wrong(beside)).toEqual({ 'packaged-1': ['duplicate: 2', 'wrong-artifact: test-group-more'] });
  });

  it.each<[string, (report: Report) => void, string[]]>([
    ['another commit', (report) => { report.commit = 'd'.repeat(40); }, ['wrong-commit: dddddddd']],
    ['another run', (report) => { report.runId = 41; }, ['wrong-run']],
    ['another system', (report) => { report.platform = 'win32'; }, ['wrong-system: win32 x64']],
    ['another architecture', (report) => { report.arch = 'arm64'; }, ['wrong-system: linux arm64']],
    ['no test', (report) => { Object.assign(report.tests!, { passed: 0, files: 0 }); }, ['zero-tests']],
    ['only skipped tests', (report) => { Object.assign(report.tests!, { passed: 0, skipped: 9 }); }, ['zero-tests']],
    ['a skip nobody declared', (report) => { Object.assign(report.tests!, { skipped: 3, undeclaredSkips: 1 }); }, ['skipped: 1']],
    ['a failed test in a green job', (report) => { Object.assign(report.tests!, { failed: 2, success: false }); }, ['failed: 2']],
    ['a file that did not load', (report) => { Object.assign(report.tests!, { success: false }); }, ['run-failed']],
    ['no results', (report) => { report.tests = null; }, ['no-results']],
    ['a shard of another split', (report) => { report.shards = 4; }, ['missing']],
    ['something unreadable', (report) => { report.commit = '$(id)'; }, ['malformed']]
  ])('refuses a group that reports %s', (_, change, codes) => {
    const matrix = run('develop-pr', ({ of }) => change(of('offline-2')));
    expect(matrix.verdict).toBe('incomplete');
    expect(wrong(matrix)).toEqual({ 'offline-2': codes });
  });

  it('accepts declared skips where the list allows them, and none in an E2E group', () => {
    const skip = { skipped: 4, undeclaredSkips: 0 };
    expect(run('develop-pr', ({ of }) => { Object.assign(of('offline-1').tests!, skip); }).verdict).toBe('complete');
    expect(wrong(run('develop-pr', ({ of }) => { Object.assign(of('bots-e2e-1').tests!, skip); }))).toEqual({ 'bots-e2e-1': ['skipped: 4'] });
    expect(wrong(run('release', ({ of }) => { delete of('packaged-1').package; }))).toEqual({ 'packaged-1': ['no-package'] });
  });

  it('believes GitHub about the jobs over what a report says', () => {
    const change = (name: string, over: object) => run('develop-pr', ({ input }) => { Object.assign(input.jobs!.find((job) => job.name === name)!, over); });
    expect(wrong(change('offline tests (ubuntu 1/3)', { conclusion: 'cancelled' }))).toEqual({ 'offline-1': ['job-not-successful: cancelled'] });
    expect(wrong(change('offline tests (ubuntu 1/3)', { labels: ['windows-latest'] }))).toEqual({ 'offline-1': ['wrong-system: windows-latest'] });
    expect(change('typecheck · lint · build (ubuntu)', { conclusion: 'failure' }).verdict).toBe('incomplete');
    const unknown = run('develop-pr', ({ input }) => { input.jobs = undefined; });
    expect(unknown.groups.filter(({ state }) => state === 'ok')).toEqual([]);
  });

  it('names a group that had nothing to do, but not one whose job failed or that should have run', () => {
    const exempt = (given: Record<string, boolean>, over: (input: MatrixInput) => void = () => undefined) => run('develop-pr', ({ input, reports }) => { reports.splice(0); input.exempt = given; over(input); });
    const documents = exempt({ documents: true, 'no-builder-code': true, 'no-bot-code': true });
    expect([documents.verdict, documents.expected]).toEqual(['nothing-expected', 0]);
    expect(documents.groups.filter(({ state }) => state === 'not-applicable').map(({ suite, reason }) => `${suite} ${reason}`)).toEqual(['offline documents', 'offline documents', 'offline documents', 'builders no-builder-code', 'bots-e2e no-bot-code', 'bots-e2e no-bot-code']);
    // The job said "not applicable" and ended well, but the target branch's rule says it applies.
    expect(wrong(exempt({ documents: true, 'no-builder-code': true, 'no-bot-code': false }))).toEqual({ 'bots-e2e-1': ['missing'], 'bots-e2e-2': ['missing'] });
    expect(wrong(exempt({ documents: true, 'no-builder-code': true, 'no-bot-code': true }, ({ jobs }) => { jobs!.find(({ name }) => name === 'bots E2E (windows 1/2)')!.conclusion = 'failure'; }))).toEqual({ 'bots-e2e-1': ['job-not-successful: failure'] });
    // Nothing is exempt in the release tier.
    expect(run('release', ({ input, reports }) => { reports.splice(0); input.exempt = { documents: true }; }).arrived).toBe(0);
  });

  it('decides from the changed files what applies, and exempts nothing when it has none', () => {
    expect(exemptions(['docs/TESTING.md'], root)).toEqual({ documents: true, 'no-builder-code': true, 'no-bot-code': true });
    expect(exemptions(['docs/TESTING.md', 'src/main/skill-pack-bundle.ts'], root)).toMatchObject({ documents: false, 'no-builder-code': false });
    expect(exemptions(['src/main/bots/service.ts'], root)).toMatchObject({ 'no-bot-code': false });
    expect(exemptions([], root)).toEqual({ documents: false, 'no-builder-code': false, 'no-bot-code': false });
  });
});

describe('a group’s report', () => {
  const file = (name: string, tests: [string, string][]) => ({ name: path.join(root, 'tests', name), assertionResults: tests.map(([title, status]) => ({ title, status, ancestorTitles: [] })) });

  it('counts what ran and tells declared skips from others, without failure messages', () => {
    const tests = countTests({ success: true, testResults: [file('a.test.ts', [['one', 'passed'], ['on Windows', 'skipped'], ['forgotten', 'skipped']]), file('e2e.b.test.ts', [['needs the app', 'skipped']]), file('c.test.ts', [['two', 'failed']])] }, root, ({ title }) => title === 'on Windows');
    expect(tests).toMatchObject({ passed: 1, failed: 1, skipped: 3, undeclaredSkips: 1, undeclaredNames: ['a.test.ts > forgotten'], files: 3, success: true });
    const ran = (...titles: string[]) => countTests({ testResults: [file('a.test.ts', [['one', titles.includes('one') ? 'passed' : 'skipped'], ['two', titles.includes('two') ? 'passed' : 'skipped']])] }, root, () => false)!.testsSha256;
    expect(new Set([ran('one'), ran('two'), ran('one', 'two')]).size).toBe(3);
    expect(countTests(undefined, root, () => false)).toBeNull();
  });

  it('is written from the checkout, and a closing check that runs the script finds it', () => {
    const results = path.join(scratch, 'results.json');
    writeFileSync(results, JSON.stringify({ success: true, testResults: [file('a.test.ts', [['one', 'passed']])] }));
    const reports = path.join(scratch, 'groups');
    const write = (...args: string[]) => execFileSync(process.execPath, [path.join(root, 'scripts/group-report.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_RUN_ID: '42' }, stdio: ['ignore', 'pipe', 'pipe'] });
    write('--suite', 'offline', '--shard', '1/3', '--results', results, '--out', path.join(reports, 'test-group-offline-1', REPORT_FILE));
    // No results, and even no arguments, still end well: the test step before it decides the job.
    write('--suite', 'offline', '--shard', '2/3', '--results', path.join(scratch, 'none.json'), '--out', path.join(reports, 'test-group-offline-2', REPORT_FILE));
    write();
    mkdirSync(path.join(reports, 'test-group-offline-3'));
    writeFileSync(path.join(reports, 'test-group-offline-3', REPORT_FILE), `"${'x'.repeat(70_000)}"`);
    const here = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    expect(readReports(reports).map(({ artifact, report }) => [artifact, report && { ...(report as Report), tests: (report as Report).tests && 'counted' }])).toEqual([
      ['test-group-offline-1', expect.objectContaining({ commit: here, runId: 42, platform: process.platform, arch: process.arch, shard: 1, shards: 3, tests: 'counted' })],
      ['test-group-offline-2', expect.objectContaining({ shard: 2, tests: null })],
      ['test-group-offline-3', undefined]
    ]);

    const [jobs, out] = [path.join(scratch, 'jobs.json'), path.join(scratch, 'out', 'test-matrix.json')];
    writeFileSync(jobs, 'not json');
    const said = execFileSync(process.execPath, [path.join(root, 'scripts/matrix-check.mjs'), '--checkout', root, '--base', here, '--source', 'target', '--reports', reports, '--jobs', jobs, '--out', out], {
      encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_BASE_REF: '', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'o/r', GITHUB_STEP_SUMMARY: '', PR_HEAD_SHA: '' }
    });
    expect(said).toContain('::warning title=Test matrix (report only)::0 of 9 expected');
    // The app reads exactly what the script writes.
    const matrix = matrixSchema.parse(JSON.parse(readFileSync(out, 'utf8')));
    expect(matrix).toMatchObject({ kind: 'release', commit: here, head: here, verdict: 'incomplete', source: 'target' });
    expect(matrix.groups.find(({ artifact }) => artifact === 'test-group-offline-3')?.problems.map(({ code }) => code)).toEqual(['jobs-unknown', 'malformed']);
  });
});

it('prints nothing a report could use to write into the summary', () => {
  const matrix = run('develop-pr', ({ reports, of }) => { reports.push({ artifact: 'test-group-x|</td><script>`', report: { ...of('offline-1'), suite: 'mine' } }); });
  expect(matrix.unexpected).toHaveLength(1);
  expect(matrix.verdict).toBe('incomplete');
  expect(summary({ ...matrix, commit, source: 'target' })).not.toMatch(/<script|x\|/);
});

it('lists exactly the jobs, systems, shards and report names of ci.yml', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  for (const group of expected.groups) {
    const body = workflow.split(/^ {2}(?=[\w-]+:\n)/m).find((part) => part.includes(`    name: ${group.job.replace('{shard}', '${{ matrix.shard }}')}\n`));
    expect(body, group.job).toBeDefined();
    expect(/^ {4}runs-on: (.+)$/m.exec(body!)![1]).toContain(group.runner);
    const shard = group.shards > 1 ? '${{ matrix.shard }}' : '1';
    expect(body).toContain(`node scripts/group-report.mjs --suite ${group.suite} ${group.shards > 1 ? `--shard "${shard}/${group.shards}" ` : ''}--results `);
    expect(body).toContain(`          name: ${ARTIFACT_PREFIX}${group.suite}-${shard}\n`);
    if (group.shards > 1) expect(body).toContain(`shard: [${Array.from({ length: group.shards }, (_, at) => at + 1).join(', ')}]`);
    expect(body!.includes('--package '), group.suite).toBe(group.package === true);
  }
  expect(workflow.match(/node scripts\/group-report\.mjs/g)).toHaveLength(expected.groups.length);
  for (const { job } of expected.uncounted) expect(workflow).toContain(`    name: ${job}\n`);
  expect(/runs-on: .*macos/.test(workflow)).toBe(!expected.systemsNotRun.includes('macos'));
});

describe('in the app', () => {
  it('has words for every problem and exemption the script knows', () => {
    expect(Object.keys(MATRIX_PROBLEMS)).toEqual(Object.keys(PROBLEMS));
    expect(MATRIX_EXEMPTIONS).toEqual(EXEMPTIONS);
  });

  it('keeps the results the bots E2E shows equal to what the script says', () => {
    const shown = (change: (reports: Sent[]) => unknown = () => undefined) => run('develop-pr', ({ input, reports }) => { input.exempt = { 'no-builder-code': true }; drop(reports, 3); change(reports); });
    expect(testMatrix).toEqual(JSON.parse(JSON.stringify({ complete: shown(), incomplete: shown((reports) => drop(reports, 1)) })));
  });

  const saved = (over: object = {}) => ({ schemaVersion: 1, repository: 'o/r', event: 'pull_request', kind: 'develop-pr', commit, head, runId: 42, attempt: 2, source: 'target', expectedSha256: 'x', ...run('develop-pr', ({ input, reports }) => { input.exempt = { 'no-builder-code': true }; drop(reports, 1); drop(reports, 2); }), ...over });
  /** GitHub with one CI run of the pull request's commit. */
  const ask = async ({ matrix = saved() as unknown, runs = [{ id: 42, run_attempt: 2, status: 'completed', head_sha: head, html_url: 'https://github.com/o/r/actions/runs/42' }], artifacts = [{ name: 'test-matrix-2', expired: false, size_in_bytes: 900 }] } = {}) => {
    const github = vi.fn<typeof gh>(async (_cwd, args) => {
      if (args[0] === 'run') writeFileSync(path.join(args[args.indexOf('--dir') + 1]!, 'test-matrix.json'), JSON.stringify(matrix));
      const route = args[1]!;
      return { code: 0, stderr: '', stdout: JSON.stringify(route.endsWith('pulls/7') ? { head: { sha: head } } : route.includes('/workflows/ci.yml/runs?') ? { workflow_runs: runs } : { artifacts }) };
    });
    return jobTestMatrix({ pr: { url: 'https://github.com/o/r/pull/7', number: 7, state: 'open', checks: 'passed', merge: 'ready' } }, github);
  };

  it('shows each group by system, what is wrong with it, and macOS as not run', async () => {
    const answer = await ask();
    const html = renderToStaticMarkup(<TestMatrixTable matrix={(answer as { matrix: TestMatrix }).matrix} />).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(html).toContain('4 of 5 expected test groups ran as they should.');
    expect(html).toContain('Offline tests 1 of 3 10 run, 0 skipped Ran');
    expect(html).toContain('Offline tests 2 of 3 unknown Not confirmed No report arrived.');
    expect(html).toContain('Builder lifecycle – Not applicable Because no Builder code changed.');
    expect(html).toContain('Packaged app start – Not in this run');
    expect(html).toContain('E2E without provider credit – Not in this run Ownership and recovery');
    expect(html).toContain('macOS All tests – Not run');
    expect(html).toContain('This only reports and holds nothing.');
  });

  it('says why there is nothing to show, and takes no report about something else', async () => {
    const running = [{ id: 42, run_attempt: 2, status: 'in_progress', head_sha: head, html_url: '' }];
    for (const [given, said] of [
      [{ runs: [] }, /CI has not run/], [{ artifacts: [] }, /closing check is missing/], [{ artifacts: [], runs: running }, /still running/],
      [{ artifacts: [{ name: 'test-matrix-2', expired: true, size_in_bytes: 1 }] }, /too old/], [{ artifacts: [{ name: 'test-matrix-2', expired: false, size_in_bytes: 1e9 }] }, /can’t be read/],
      [{ artifacts: [{ name: 'test-matrix-1', expired: false, size_in_bytes: 1 }] }, /is missing/],
      [{ matrix: { groups: 'all fine' } }, /can’t be read/], [{ matrix: saved({ head: 'b'.repeat(40) }) }, /something else/], [{ matrix: saved({ runId: 41 }) }, /something else/], [{ matrix: saved({ repository: 'o/fork' }) }, /something else/]
    ] as const) expect((await ask(given as Parameters<typeof ask>[0]) as { held: string }).held).toMatch(said);
    expect(await jobTestMatrix({})).toEqual({ held: expect.stringContaining('no pull request yet') });
  });
});
