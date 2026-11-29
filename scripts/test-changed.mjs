#!/usr/bin/env node
/** The develop-tier local test run: offline tests reachable from the diff against origin/develop. */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { changedFiles, fullRunReason, resolveBase } from './test-changed-scope.mjs';
import { resolveVitestBin } from './vitest-bin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseRef = process.env.VOCS_CODE_TEST_BASE || 'origin/develop';
const vitest = resolveVitestBin(import.meta.url);

const base = resolveBase(root, baseRef);
if (!base) {
  console.error(`${baseRef} does not name a commit; fetch it or set VOCS_CODE_TEST_BASE.`);
  process.exit(1);
}
let changed;
try {
  changed = changedFiles(root, base);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const reason = fullRunReason(changed);
const scope = reason ? [] : ['--changed', base, '--passWithNoTests'];
const args = process.argv.slice(2);
const listOnly = args[0] === '--list';
const command = listOnly ? ['list', '--filesOnly'] : ['run'];
if (listOnly) args.shift();
const action = listOnly ? 'listing' : 'running';
const log = listOnly ? console.error : console.log;
log(reason
  ? `${reason} changed on this branch or worktree: ${action} the full offline suite.`
  : `${changed.length} file(s) changed against ${baseRef}: ${action} affected offline test files.`);
const run = spawnSync(process.execPath, [vitest, ...command, ...scope, '--exclude', 'tests/smoke.remote-live.test.ts', ...args], { cwd: root, stdio: 'inherit' });
if (run.error) throw run.error;
process.exit(run.status ?? 1);
