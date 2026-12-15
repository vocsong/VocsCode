#!/usr/bin/env node
/**
 * The hosted develop PR gate. Runs the reviewed allowlist (two workers) plus every other offline test
 * file the diff reaches through the import graph (serially, like the full suite). Every file must
 * pass, and nothing may skip except a case its file gates to the other platform or an opt-in
 * variable (test-report-check.mjs). A toolchain change, an affected set over the cap, or a base that
 * does not resolve runs the full offline suite.
 *
 * VOCS_CODE_TEST_BASE (default origin/develop) is the base; VOCS_CODE_PR_AFFECTED_CAP the cap.
 * VOCS_CODE_TEST_SHARD=<index>/<total> runs one CI shard (test-shard.mjs): every shard computes the
 * same selection and runs, and no-skip checks, only the files it owns; together they run them all.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { affectedExtras, changedFiles, CSS_LAYER_SUITE, fullRunReason, resolveBase } from './test-changed-scope.mjs';
import { offlineFiles, parseShard, SHARD_ENV, shardFiles } from './test-shard.mjs';
import { resolveVitestBin } from './vitest-bin.mjs';

const DEFAULT_AFFECTED_CAP = 120;
const LIVE = 'tests/smoke.remote-live.test.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const allowlist = JSON.parse(readFileSync(path.join(root, 'scripts/pr-test-files.json'), 'utf8'));
const report = process.env.VOCS_CODE_TEST_REPORT ?? path.join(os.tmpdir(), `vocs-pr-tests-${process.pid}.json`);
const baseRef = process.env.VOCS_CODE_TEST_BASE || 'origin/develop';
const cap = Number(process.env.VOCS_CODE_PR_AFFECTED_CAP || DEFAULT_AFFECTED_CAP);
const shard = parseShard(process.env[SHARD_ENV]);
const vitest = resolveVitestBin(import.meta.url);
// The shard belongs to this run only: tests that spawn this gate must not inherit it.
const childEnv = { ...process.env };
delete childEnv[SHARD_ENV];

/** @param {string[]} args @param {import('node:child_process').StdioOptions} [stdio] */
function node(args, stdio = 'inherit') {
  const run = spawnSync(process.execPath, args, { cwd: root, stdio, env: childEnv });
  if (run.error) throw run.error;
  return run.status ?? 1;
}

const reporters = (file) => ['--reporter=default', '--reporter=json', `--outputFile=${file}`];
const check = (file, files, ...flags) => node([path.join(root, 'scripts', 'test-report-check.mjs'), ...flags, file, ...files]);

/** @param {string[]} files @param {string} report @param {boolean} parallel */
function runSelected(files, report, parallel) {
  const run = spawnSync(process.execPath, [path.join(root, 'scripts/test-changed-selected.mjs')], {
    cwd: root, env: childEnv, stdio: ['pipe', 'inherit', 'inherit'],
    input: JSON.stringify({ action: 'run', files, report, parallel }),
  });
  if (run.error) throw run.error;
  return run.status ?? 1;
}

/** @returns {{ full: string } | { extras: string[], changed: number }} */
function scope() {
  const base = resolveBase(root, baseRef);
  if (!base) return { full: `${baseRef} does not resolve to a commit` };
  const changed = changedFiles(root, base);
  const reason = fullRunReason(changed);
  if (reason) return { full: `${reason} changed` };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vocs-pr-affected-'));
  try {
    const list = path.join(dir, 'list.json');
    const status = node([vitest, 'list', '--filesOnly', '--changed', base, '--passWithNoTests', '--exclude', LIVE, `--json=${list}`], ['ignore', 'ignore', 'inherit']);
    if (status !== 0) return { full: 'listing the affected test files failed' };
    const affected = JSON.parse(readFileSync(list, 'utf8')).map((entry) => path.relative(root, entry.file).replace(/\\/g, '/'));
    const extras = affectedExtras(affected, allowlist);
    if (extras.length > cap) return { full: `${extras.length} affected test files exceed the cap of ${cap}` };
    return { extras, changed: changed.length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const selected = scope();
const shardLabel = shard ? ` (shard ${shard.index}/${shard.total})` : '';
if ('full' in selected) {
  console.log(`${selected.full}: running the full offline suite${shardLabel}.`);
  if (shard) {
    // Deal the allowlist in too: a listed file Vitest no longer discovers is still owned by a shard,
    // whose check then fails it as uncollected, as the unsharded run does.
    const owned = shardFiles([...offlineFiles(root), ...allowlist], shard);
    console.log(`This shard runs ${owned.length} offline file(s).`);
    // With no file filters Vitest would run the whole suite, repeating every other shard's work.
    if (!owned.length) process.exit(0);
    const status = owned.includes(CSS_LAYER_SUITE) ? runSelected(owned, report, false)
      : node([vitest, 'run', '--exclude', LIVE, ...owned, ...reporters(report)]);
    if (status !== 0) process.exit(status);
    const ownedAllowlist = allowlist.filter((file) => owned.includes(file));
    process.exit(ownedAllowlist.length ? check(report, ownedAllowlist) : 0);
  }
  const status = node([vitest, 'run', '--exclude', LIVE, ...reporters(report)]);
  if (status !== 0) process.exit(status);
  // The allowlist keeps its no-skip evidence inside the full run.
  process.exit(check(report, allowlist));
}

const extras = shard ? shardFiles(selected.extras, shard) : selected.extras;
const listed = shard ? shardFiles(allowlist, shard) : allowlist;
console.log(`${selected.changed} file(s) changed against ${baseRef}: the ${allowlist.length}-file allowlist plus ${selected.extras.length} affected file(s).`);
if (shard) console.log(`This shard${shardLabel} runs ${listed.length} allowlisted and ${extras.length} affected file(s).`);
if (extras.length) console.log(extras.map((file) => `  + ${file}`).join('\n'));
// Only a shard may own nothing; an unsharded run always runs and checks the allowlist, as before.
const runListed = listed.length > 0 || !shard;
if (!runListed && !extras.length) process.exit(0);

// Parallelize only the reviewed allowlist. Affected files run serially, as in the full suite.
let status = 0;
if (runListed) {
  status = listed.includes(CSS_LAYER_SUITE) ? runSelected(listed, report, true)
    : node([vitest, 'run', '--fileParallelism', '--maxWorkers=2', ...listed, ...reporters(report)]);
}
if (status === 0 && runListed) status = check(report, listed);

if (extras.length) {
  // A shard that owns no allowlisted file writes its affected files straight to the one report.
  const extraReport = runListed ? report.replace(/(\.json)?$/, '.affected.json') : report;
  // A positional filter could also run a case-variant or substring match owned by another shard.
  let extraStatus = runSelected(extras, extraReport, false);
  if (extraStatus === 0) extraStatus = check(extraReport, extras);
  // One report for the timing summary: fold the affected files into the allowlist's.
  if (runListed) {
    try {
      const main = JSON.parse(readFileSync(report, 'utf8'));
      const more = JSON.parse(readFileSync(extraReport, 'utf8'));
      main.testResults = [...(main.testResults ?? []), ...(more.testResults ?? [])];
      writeFileSync(report, JSON.stringify(main));
    } catch {
      // A missing report already failed its check above.
    }
  }
  if (status === 0) status = extraStatus;
}
process.exit(status);
