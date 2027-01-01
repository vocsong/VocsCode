#!/usr/bin/env node
/**
 * The closing check of a CI run: did every expected test group really run, on this commit and system?
 * REPORT ONLY. It is not a required check, and its job never fails a run.
 *
 * node scripts/matrix-check.mjs --checkout <dir> --base <commit> --source <target|commit|change>
 *   --reports <dir> --jobs <jobs.json> --out <file>
 *
 * CI runs the copy on the target branch, with that branch's matrix-expected.json, so a change can't
 * drop a group or call itself exempt. Which groups apply comes from the diff. What ran comes from
 * GitHub's own list of jobs and from the groups' reports (scripts/group-report.mjs). Those reports
 * come from jobs that run the change, so they are only data here: read with a size limit, checked
 * field by field, and never run or printed unescaped.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { needsBotsE2e } from './bots-e2e-scope.mjs';
import { matchesBuilderLifecyclePath } from './builder-lifecycle-scope.mjs';
import { isDocumentOnly } from './document-only-scope.mjs';

export const ARTIFACT_PREFIX = 'test-group-';
export const REPORT_FILE = 'test-group.json';
const MOST_BYTES = 64 * 1024;
const PLATFORMS = { linux: 'linux', windows: 'win32', macos: 'darwin' };
const SYSTEMS = { linux: 'Linux', windows: 'Windows', macos: 'macOS' };

/** Also in src/shared/test-matrix.ts, with the app's words. `{}` is the problem's detail. */
export const PROBLEMS = {
  missing: 'no report arrived',
  duplicate: 'reported {} times',
  'wrong-commit': 'reported commit {}',
  'wrong-run': 'the report is from another run',
  'wrong-system': 'ran on {}',
  'wrong-artifact': 'its report came under the name {}',
  malformed: 'its report is not readable',
  'no-results': 'the tests left no results',
  'zero-tests': 'no test ran',
  failed: '{} tests failed',
  'run-failed': 'the test run itself did not end well',
  skipped: '{} tests were skipped that should run',
  'same-tests': 'ran the same tests as {}',
  'no-package': 'does not name the package it opened',
  'no-job': 'its job is not in this run',
  'job-not-successful': 'its job ended as {}',
  'jobs-unknown': 'the jobs of this run could not be read'
};
export const EXEMPTIONS = {
  documents: 'only documents changed',
  'no-builder-code': 'no Builder code changed',
  'no-bot-code': 'nothing the bots test depends on changed'
};

const whole = (/** @type {unknown} */ value) => Number.isSafeInteger(value) && Number(value) >= 0;
const text = (/** @type {unknown} */ value, /** @type {RegExp} */ shape) => typeof value === 'string' && shape.test(value);

/** A group's report with only the known fields, or undefined when anything about it is off. @param {any} value */
export function parseReport(value) {
  const { schemaVersion, suite, shard, shards, commit, runId, platform, arch, tests, package: opened } = value ?? {};
  if (schemaVersion !== 1 || !text(suite, /^[a-z0-9-]{1,40}$/) || !whole(shard) || !whole(shards) || !text(commit, /^[a-f0-9]{40}$/) ||
    !(runId === null || whole(runId)) || !text(platform, /^[a-z0-9]{1,20}$/) || !text(arch, /^[a-z0-9]{1,20}$/)) return undefined;
  const report = { suite, shard, shards, commit, runId, platform, arch };
  if (opened !== undefined && !(text(opened?.name, /^[\w ./()-]{1,200}$/) && text(opened?.sha256, /^[a-f0-9]{64}$/))) return undefined;
  const pack = opened === undefined ? {} : { package: { name: opened.name, sha256: opened.sha256 } };
  if (tests === null) return { ...report, ...pack, tests: null };
  const { passed, failed, skipped, undeclaredSkips, undeclaredNames, files, filesSha256, testsSha256, success } = tests ?? {};
  if (![passed, failed, skipped, undeclaredSkips, files].every(whole) || undeclaredSkips > skipped || !text(filesSha256, /^[a-f0-9]{64}$/) || !text(testsSha256, /^[a-f0-9]{64}$/) || typeof success !== 'boolean' ||
    !Array.isArray(undeclaredNames) || undeclaredNames.length > 20 || undeclaredNames.some((name) => typeof name !== 'string' || name.length > 300)) return undefined;
  return { ...report, ...pack, tests: { passed, failed, skipped, undeclaredSkips, undeclaredNames, files, filesSha256, testsSha256, success } };
}

/** Which groups have nothing to do for this change. Only a develop PR has any. @param {string[]} files @param {string} checkout */
export function exemptions(files, checkout) {
  const documents = isDocumentOnly(files);
  return {
    documents,
    'no-builder-code': files.length > 0 && !files.some(matchesBuilderLifecyclePath),
    // An unreadable import graph runs the test, as in its job.
    'no-bot-code': (() => { try { return !needsBotsE2e(files, checkout); } catch { return false; } })()
  };
}

/**
 * @param {{ expected: any, kind: 'develop-pr' | 'release', exempt?: Record<string, boolean>, commit: string, runId: number | null,
 *   jobs: { name: string, conclusion: string | null, labels: string[] }[] | undefined, reports: { artifact: string, report: any }[] }} input
 */
export function checkMatrix({ expected, kind, exempt = {}, commit, runId, jobs, reports }) {
  const read = reports.map(({ artifact, report }) => ({ artifact, report: parseReport(report) }));
  const used = new Set();
  const jobProblems = (/** @type {string} */ name, /** @type {string | undefined} */ runner) => {
    if (!jobs) return [{ code: 'jobs-unknown' }];
    const job = jobs.find((entry) => entry.name === name);
    if (!job) return [{ code: 'no-job' }];
    return [
      ...(job.conclusion === 'success' ? [] : [{ code: 'job-not-successful', detail: job.conclusion ?? 'unfinished' }]),
      // The label comes from GitHub, so a report can't talk its way onto another system.
      ...(runner && job.conclusion !== 'skipped' && !job.labels.includes(runner) ? [{ code: 'wrong-system', detail: job.labels.join(', ') || 'an unknown runner' }] : [])
    ];
  };

  const groups = expected.groups.flatMap((/** @type {any} */ group) => Array.from({ length: group.shards }, (_, at) => {
    const shard = at + 1;
    const artifact = `${ARTIFACT_PREFIX}${group.suite}-${shard}`;
    const job = group.job.replace('{shard}', String(shard));
    const cell = { suite: group.suite, title: group.title, system: group.system, arch: group.arch, shard, shards: group.shards, job, artifact };
    const own = read.filter(({ artifact: name, report }) => report ? report.suite === group.suite && report.shard === shard && report.shards === group.shards : name === artifact);
    for (const entry of own) used.add(entry);
    const readable = own.filter(({ report }) => report);
    const first = readable[0]?.report;
    const facts = first ? { tests: first.tests && { run: first.tests.passed + first.tests.failed, failed: first.tests.failed, skipped: first.tests.skipped }, ...(first.package ? { package: first.package } : {}) } : { tests: null };
    if (!group.runs.includes(kind) && !own.length) return { ...cell, ...facts, state: 'other-run', problems: [] };
    const isExempt = kind === 'develop-pr' && group.unless && exempt[group.unless] === true;
    if (isExempt && !own.length) {
      // Its job still has to end well: a failed one is never "not applicable".
      const problems = jobProblems(job, undefined);
      return { ...cell, ...facts, state: problems.length ? 'problem' : 'not-applicable', reason: group.unless, problems };
    }
    const problems = [...jobProblems(job, group.runner)];
    const add = (/** @type {string} */ code, /** @type {string | number | undefined} */ detail) => {
      if (!problems.some((entry) => entry.code === code)) problems.push(detail === undefined ? { code } : { code, detail: String(detail) });
    };
    if (!own.length) add('missing');
    if (own.length > readable.length) add('malformed');
    if (own.length > 1) add('duplicate', own.length);
    for (const { artifact: name, report } of readable) {
      if (name !== artifact) add('wrong-artifact', name.slice(0, 80));
      if (report.commit !== commit) add('wrong-commit', report.commit.slice(0, 8));
      if (report.runId !== runId) add('wrong-run');
      if (report.platform !== PLATFORMS[/** @type {keyof typeof PLATFORMS} */ (group.system)] || report.arch !== group.arch) add('wrong-system', `${report.platform} ${report.arch}`);
      if (group.package && !report.package) add('no-package');
      if (!report.tests) { add('no-results'); continue; }
      const { passed, failed, skipped, undeclaredSkips, success, files, filesSha256, testsSha256 } = report.tests;
      if (passed + failed === 0) add('zero-tests');
      if (failed) add('failed', failed);
      else if (!success) add('run-failed');
      const wrong = group.skips === 'none' ? skipped : undeclaredSkips;
      if (wrong) add('skipped', wrong);
      // Another shard's work under this shard's name: shards may share a file, never a test.
      const twin = files ? read.find((entry) => entry.report?.tests && entry.report.suite === report.suite && entry.report.shard !== shard && entry.report.tests.filesSha256 === filesSha256 && entry.report.tests.testsSha256 === testsSha256) : undefined;
      if (twin) add('same-tests', `shard ${twin.report?.shard}`);
    }
    return { ...cell, ...facts, state: problems.length ? 'problem' : 'ok', problems };
  }));

  const uncounted = expected.uncounted.map((/** @type {any} */ entry) => {
    const skip = kind === 'develop-pr' && exempt.documents === true;
    const problems = jobProblems(entry.job, undefined);
    return { title: entry.title, system: entry.system, job: entry.job, state: problems.length ? 'problem' : skip ? 'not-applicable' : 'uncounted', problems };
  });
  const unexpected = read.filter((entry) => !used.has(entry)).map(({ artifact }) => artifact.slice(0, 80)).slice(0, 20);
  const counted = groups.filter((/** @type {any} */ { state }) => state === 'ok' || state === 'problem');
  const problems = [...groups, ...uncounted].filter(({ state }) => state === 'problem').length + unexpected.length;
  return {
    verdict: problems ? 'incomplete' : counted.length ? 'complete' : 'nothing-expected',
    expected: counted.length, arrived: counted.filter((/** @type {any} */ { state }) => state === 'ok').length,
    groups, uncounted, unexpected, systemsNotRun: expected.systemsNotRun
  };
}

/** Everything that did not come from our own files goes through here before it is printed. @param {unknown} value */
const plain = (value) => String(value).replace(/[^\p{L}\p{N} .,:/()·>-]/gu, '?').slice(0, 200);
/** @param {{ code: string, detail?: string }} problem */
const problemText = ({ code, detail }) => PROBLEMS[/** @type {keyof typeof PROBLEMS} */ (code)].replace('{}', plain(detail ?? 'unknown'));

/** @param {any} matrix The saved file. */
export function summary(matrix) {
  const label = (/** @type {any} */ group) => `${group.title}${group.shards > 1 ? ` ${group.shard}/${group.shards}` : ''}`;
  const result = (/** @type {any} */ group) => group.state === 'ok' ? '✅ ran' : group.state === 'problem' ? `❌ ${group.problems.map(problemText).join('; ')}`
    : group.state === 'not-applicable' ? `➖ not applicable: ${EXEMPTIONS[/** @type {keyof typeof EXEMPTIONS} */ (group.reason ?? 'documents')]}`
      : group.state === 'uncounted' ? '✔️ job passed, tests not counted' : '➖ not part of this run';
  const source = { target: 'the target branch', commit: 'the tested commit itself', change: 'this change, since the target branch has none yet' }[/** @type {'target'} */ (matrix.source)];
  const headline = matrix.verdict === 'incomplete' ? `❌ Incomplete: ${matrix.arrived} of ${matrix.expected} expected test groups ran as they should`
    : matrix.verdict === 'complete' ? `✅ Complete: all ${matrix.expected} expected test groups ran` : '➖ No test group was expected here';
  return [
    '## Test matrix (report only)', '', headline, '',
    `Commit \`${matrix.commit}\`. Expected groups from ${source}.`, '',
    '| System | Group | Tests run | Skipped | Result |', '| --- | --- | --- | --- | --- |',
    ...matrix.groups.map((/** @type {any} */ group) => `| ${SYSTEMS[/** @type {'linux'} */ (group.system)]} ${group.arch} | ${label(group)} | ${group.tests?.run ?? '–'} | ${group.tests?.skipped ?? '–'} | ${result(group)} |`),
    ...matrix.uncounted.map((/** @type {any} */ entry) => `| ${SYSTEMS[/** @type {'linux'} */ (entry.system)]} | ${entry.title} | – | – | ${result(entry)} |`),
    ...matrix.systemsNotRun.map((/** @type {'macos'} */ system) => `| ${SYSTEMS[system]} | All tests | – | – | ⚪ not run: CI has no job for it |`),
    ...(matrix.unexpected.length ? ['', `Reports nobody expected: ${matrix.unexpected.map(plain).join(', ')}`] : []),
    '', 'This check holds nothing. The required checks decide.', ''
  ].join('\n');
}

/** One small JSON file per artifact folder; links, big files and broken JSON read as malformed. @param {string} dir */
export function readReports(dir) {
  let names;
  try { names = readdirSync(dir).filter((name) => name.startsWith(ARTIFACT_PREFIX)).slice(0, 200); } catch { return []; }
  return names.map((artifact) => {
    try {
      const file = path.join(dir, artifact, REPORT_FILE);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MOST_BYTES) return { artifact, report: undefined };
      return { artifact, report: JSON.parse(readFileSync(file, 'utf8')) };
    } catch {
      return { artifact, report: undefined };
    }
  });
}

/** @param {string} file */
function readJobs(file) {
  try {
    const { jobs } = JSON.parse(readFileSync(file, 'utf8'));
    return jobs.map((/** @type {any} */ job) => ({ name: String(job.name), conclusion: job.conclusion === null ? null : String(job.conclusion), labels: job.labels.map(String) }));
  } catch {
    return undefined;
  }
}

function main() {
  const { values } = parseArgs({ options: { checkout: { type: 'string' }, base: { type: 'string' }, source: { type: 'string' }, reports: { type: 'string' }, jobs: { type: 'string' }, out: { type: 'string' } } });
  const { checkout, base, source, reports, jobs, out } = values;
  if (!checkout || !base || !source || !reports || !jobs || !out) throw new Error('usage: see the top of scripts/matrix-check.mjs');
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', maxBuffer: 1 << 26 }).trim();
  const { GITHUB_EVENT_NAME: event, GITHUB_BASE_REF: target, PR_HEAD_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
  const expectedText = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'matrix-expected.json'), 'utf8');
  const kind = event === 'pull_request' && target === 'develop' ? 'develop-pr' : 'release';
  const commit = git('rev-parse', 'HEAD');
  const head = PR_HEAD_SHA || commit;
  // Three dots diff from the merge base, as the jobs' own scope steps do.
  const files = kind === 'develop-pr' ? git('diff', '--name-only', '-z', '--no-renames', '--end-of-options', `${base}...${head}`, '--').split('\0').filter(Boolean) : [];
  const runId = Number(GITHUB_RUN_ID) || null;
  const matrix = {
    schemaVersion: 1, repository: GITHUB_REPOSITORY ?? null, event: event ?? null, kind, commit, head, runId, attempt: Number(GITHUB_RUN_ATTEMPT) || null,
    source, expectedSha256: createHash('sha256').update(expectedText).digest('hex'),
    ...checkMatrix({ expected: JSON.parse(expectedText), kind, exempt: files.length ? exemptions(files, checkout) : {}, commit, runId, jobs: readJobs(jobs), reports: readReports(reports) })
  };
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(matrix, null, 2));
  const words = summary(matrix);
  console.log(words);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, words);
  if (matrix.verdict === 'incomplete') console.log(`::warning title=Test matrix (report only)::${matrix.arrived} of ${matrix.expected} expected test groups ran as they should. See the summary of this run.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
