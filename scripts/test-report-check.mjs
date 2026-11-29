#!/usr/bin/env node
/**
 * Fail if any explicitly requested offline file did not execute and pass. `--allow-skips` accepts
 * skipped cases (a platform-gated test on the other OS) but still requires every file to be
 * collected with no failures.
 */
import { readFileSync } from 'node:fs';
import { validateE2eReport } from './e2e-guard-report.mjs';

const args = process.argv.slice(2);
const allowSkips = args[0] === '--allow-skips';
if (allowSkips) args.shift();
const [reportPath, ...files] = args;
if (!reportPath || files.length === 0) {
  console.error('usage: node scripts/test-report-check.mjs [--allow-skips] <vitest-report.json> <test file> [...]');
  process.exit(2);
}
let report;
try {
  report = readFileSync(reportPath, 'utf8');
} catch {
  // A missing report is a failed run, not a green skip.
}
const result = validateE2eReport(report, files, 0, undefined, { allowSkips });
if (result.problems.length) {
  for (const problem of result.problems) console.error(problem);
  process.exit(1);
}
console.log(allowSkips
  ? `${result.passed} tests passed across ${files.length} requested files; ${result.skipped} skipped (allowed here).`
  : `${result.passed} tests passed across ${files.length} requested files; no skips.`);
