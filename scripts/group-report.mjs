#!/usr/bin/env node
/**
 * node scripts/group-report.mjs --suite <id> [--shard <i>/<n>] --results <vitest.json> --out <file> [--package <file>]
 * What one CI test group really did, for the closing check (scripts/matrix-check.mjs): the commit in
 * this checkout, the system, the shard, tests run and skipped, and the package it opened. It carries
 * counts and the names of undeclared skips, never failure messages. Always exits 0: the test step
 * before it decides the job, and a report that could not be written shows up as missing.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Suites that need Electron, a provider, an installed runtime or a deployment skip themselves offline. */
const OPT_IN = /^tests\/(?:e2e\.|smoke\.)|\.integration\.test\.tsx?$/;
const SKIPPED = ['pending', 'skipped', 'todo'];
export const MOST_NAMES = 20;

const sha256 = (/** @type {string | Buffer} */ value) => createHash('sha256').update(value).digest('hex');

/**
 * @param {any} report Vitest's JSON report, or undefined when there is none
 * @param {string} root
 * @param {(test: { file?: string, title?: string, ancestorTitles?: string[] }) => boolean} declared
 */
export function countTests(report, root, declared) {
  if (!Array.isArray(report?.testResults)) return null;
  const relative = (/** @type {string} */ file) => path.relative(root, file).replace(/\\/g, '/');
  const files = [...new Set(report.testResults.map((/** @type {any} */ file) => relative(String(file.name))))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const tests = report.testResults.flatMap((/** @type {any} */ file) => (file.assertionResults ?? []).map((/** @type {any} */ test) => ({ ...test, file: file.name })));
  const count = (/** @type {string[]} */ ...statuses) => tests.filter((/** @type {any} */ test) => statuses.includes(test.status)).length;
  const undeclared = tests.filter((/** @type {any} */ test) => SKIPPED.includes(test.status) && !OPT_IN.test(relative(test.file)) && !declared(test));
  const ran = tests.filter((/** @type {any} */ test) => ['passed', 'failed'].includes(test.status))
    .map((/** @type {any} */ test) => JSON.stringify([relative(test.file), ...(test.ancestorTitles ?? []), test.title])).sort();
  return {
    passed: count('passed'), failed: count('failed'), skipped: count(...SKIPPED), undeclaredSkips: undeclared.length,
    undeclaredNames: undeclared.slice(0, MOST_NAMES).map((/** @type {any} */ test) => `${path.basename(test.file)} > ${test.title}`.slice(0, 200)),
    files: files.length, filesSha256: sha256(files.join('\n')), testsSha256: sha256(ran.join('\n')), success: report.success === true
  };
}

async function main() {
  const { values } = parseArgs({ options: { suite: { type: 'string' }, shard: { type: 'string', default: '1/1' }, results: { type: 'string' }, out: { type: 'string' }, package: { type: 'string' } } });
  const [, shard, shards] = /^(\d+)\/(\d+)$/.exec(values.shard) ?? [];
  if (!values.suite || !values.results || !values.out || !shard) throw new Error('usage: node scripts/group-report.mjs --suite <id> [--shard <i>/<n>] --results <vitest.json> --out <file> [--package <file>]');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let results;
  try { results = JSON.parse(readFileSync(values.results, 'utf8')); } catch { console.error(`group-report: there are no readable results at ${values.results}`); }
  /** @type {(test: { file?: string }) => boolean} */
  let declared = () => false;
  // Parsing the gates needs the installed TypeScript; without it every skip counts as undeclared.
  try { declared = (await import('./test-platform-gates.mjs')).expectedSkip(root); } catch (error) { console.error(`group-report: the declared skips can't be read: ${String(error)}`); }
  const report = {
    schemaVersion: 1, suite: values.suite, shard: Number(shard), shards: Number(shards),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    runId: Number(process.env.GITHUB_RUN_ID) || null,
    platform: process.platform, arch: process.arch,
    tests: countTests(results, root, declared),
    ...(values.package ? { package: { name: path.relative(root, path.resolve(values.package)).replace(/\\/g, '/'), sha256: sha256(readFileSync(values.package)) } } : {})
  };
  mkdirSync(path.dirname(values.out), { recursive: true });
  writeFileSync(values.out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (error) { console.error(`group-report: ${error instanceof Error ? error.message : String(error)}`); }
}
