#!/usr/bin/env node
/**
 * Fail if any explicitly requested offline file did not execute and pass. The only skips accepted
 * are the ones a file declares with `it.runIf` / `it.skipIf` for the other platform or an opt-in
 * variable (scripts/test-platform-gates.mjs); every file must still be collected and fail nothing.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateE2eReport } from './e2e-guard-report.mjs';

const [reportPath, ...files] = process.argv.slice(2);
if (!reportPath || files.length === 0) {
  console.error('usage: node scripts/test-report-check.mjs <vitest-report.json> <test file> [...]');
  process.exit(2);
}
let report;
try {
  report = readFileSync(reportPath, 'utf8');
} catch {
  // A missing report is a failed run, not a green skip.
}
// Parse test sources only when something skipped: the common, all-green report needs no AST.
let expectedSkip;
if (report && /"status":\s*"(?:skipped|pending|todo)"/.test(report)) {
  const { expectedSkip: declared } = await import('./test-platform-gates.mjs');
  expectedSkip = declared(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
}
const result = validateE2eReport(report, files, 0, undefined, { expectedSkip });
if (result.problems.length) {
  for (const problem of result.problems) console.error(problem);
  process.exit(1);
}
console.log(result.expectedSkips
  ? `${result.passed} tests passed across ${files.length} requested files; ${result.expectedSkips} skipped by a declared platform or opt-in gate.`
  : `${result.passed} tests passed across ${files.length} requested files; no skips.`);
