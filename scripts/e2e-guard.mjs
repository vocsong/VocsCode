/**
 * Runs the given e2e suites and fails if any of them was skipped.
 *
 * Every e2e suite self-skips unless its env var is set, so a plain `vitest run` reports them green
 * without having executed anything — AGENTS.md calls that out as "not verification". This wrapper
 * sets the gates, then reads vitest's JSON report and treats a skipped or uncollected test as a
 * failure, so an automated check cannot pass while the E2E layer is dark.
 *
 * Usage: node scripts/e2e-guard.mjs tests/e2e.vision.test.ts [...]
 * With VOCS_CODE_TEST_SHARD=<index>/<total> (test-shard.mjs) it runs and validates only this CI
 * shard's share of the named suites. With VOCS_CODE_TEST_PART=<index>/<total> (e2e-guard-parts.mjs)
 * it does the same with the tests of the one suite named.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVitestBin } from './vitest-bin.mjs';
import { validateE2eReport } from './e2e-guard-report.mjs';
import { staleBuildReason } from './e2e-guard-freshness.mjs';
import { listTests, namePattern, PART_ENV, parsePart, partOfReport, splitId, splitTests, testSeconds } from './e2e-guard-parts.mjs';
import { parseShard, SHARD_ENV, shardFiles } from './test-shard.mjs';

const named = process.argv.slice(2);
if (named.length === 0) {
  console.error('usage: node scripts/e2e-guard.mjs <test file> [...]');
  process.exit(2);
}
const shard = parseShard(process.env[SHARD_ENV]);
const files = shard ? shardFiles(named, shard) : named;
if (files.length === 0) {
  console.error(`e2e guard: shard ${shard?.index}/${shard?.total} owns none of the ${named.length} named suite(s)`);
  process.exit(2);
}
if (shard) console.log(`e2e guard: shard ${shard.index}/${shard.total} runs ${files.length} of ${named.length} suite(s): ${files.join(' ')}`);
const part = parsePart(process.env[PART_ENV]);
if (part && files.length !== 1) {
  console.error(`e2e guard: ${PART_ENV} splits one suite, got ${files.length}`);
  process.exit(2);
}

const stale = staleBuildReason({ root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), files });
if (stale) {
  console.error(`e2e guard: ${stale}`);
  process.exit(1);
}

const dir = mkdtempSync(path.join(tmpdir(), 'vocs-e2e-guard-'));
const report = path.join(dir, 'report.json');

// The gates the suites check. Only the files named on the command line are collected, so this
// cannot pull in a suite that needs provider credit.
const env = { ...process.env, VOCS_CODE_E2E_UI: '1', HARNESS_E2E: '1' };
// The shard and part belong to this guard run only; suites that spawn a guard must not inherit them.
delete env[SHARD_ENV];
delete env[PART_ENV];

const vitest = resolveVitestBin(import.meta.url);
const parts = part && splitTests(listTests(vitest, files[0], env, path.join(dir, 'tests.json')), part.total, testSeconds(files[0]));
const mine = part && parts?.[part.index - 1];
if (mine) {
  if (!mine.names.length) {
    console.error(`e2e guard: part ${part.index}/${part.total} owns none of the tests in ${files[0]}`);
    process.exit(2);
  }
  console.log(`e2e guard: part ${part.index}/${part.total} runs ${mine.names.length} of ${splitId(parts)}, about ${Math.round(mine.seconds)} s:\n${mine.names.map((name) => `  ${name}`).join('\n')}`);
}

const run = spawnSync(
  process.execPath,
  [vitest, 'run', '--reporter=default', '--reporter=json', `--outputFile=${report}`, ...(mine ? [`--testNamePattern=${namePattern(mine.names)}`] : []), ...files],
  { env, stdio: 'inherit' }
);

let reportText;
try {
  reportText = readFileSync(report, 'utf8');
} catch {
  // Missing reports (including a child that never started) are rejected by the validator.
} finally {
  rmSync(dir, { recursive: true, force: true });
}
/** @type {string[]} */
let partProblems = [];
if (part && parts && reportText) {
  try {
    ({ text: reportText, problems: partProblems } = partOfReport(reportText, parts, part.index));
  } catch {
    // Left as it is: the validator rejects a report it can't read.
  }
}
// CI retains the same report that was validated; standalone runs keep the temp-only default.
if (process.env.VOCS_CODE_TEST_REPORT && reportText !== undefined) {
  mkdirSync(path.dirname(process.env.VOCS_CODE_TEST_REPORT), { recursive: true });
  writeFileSync(process.env.VOCS_CODE_TEST_REPORT, reportText);
}

const { passed, failed, skipped, problems } = validateE2eReport(reportText, files, run.status);
problems.push(...partProblems);
console.log(`\ne2e guard: ${passed} passed, ${failed} failed, ${skipped} skipped across ${files.length} suite(s).`);

if (problems.length > 0) {
  console.error('\ne2e guard: FAIL');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('\nA skipped suite is not verification (AGENTS.md).');
  process.exit(1);
}

console.log('e2e guard: OK — every named suite actually ran.');
// For the job that requires every part: they add up to the suite only if all split it the same way.
if (part && parts && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `part=${part.index}/${part.total} ${splitId(parts)}\n`);
