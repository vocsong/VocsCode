#!/usr/bin/env node
/** The develop-tier local test run: offline tests reachable from the diff against origin/develop. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { changedFiles, CSS_LAYER_SUITE, fullRunReason, rendererCssChanged, resolveBase } from './test-changed-scope.mjs';
import { resolveVitestBin } from './vitest-bin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseRef = process.env.VOCS_CODE_TEST_BASE || 'origin/develop';
const excludeLive = ['--exclude', 'tests/smoke.remote-live.test.ts'];
const args = process.argv.slice(2);
const planOnly = args.some((arg) => arg === '--plan' || arg.startsWith('--plan='));
if (planOnly && (args.length !== 1 || args[0] !== '--plan')) {
  console.error('--plan must be used by itself, without filters or other options.');
  process.exit(1);
}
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
// Match the default string sort's UTF-16 code-unit order without locale collation.
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const reason = fullRunReason(planOnly ? [...changed].sort(compareCodeUnits) : changed);
const scope = reason ? [] : ['--changed', base, '--passWithNoTests'];
const requiresCss = rendererCssChanged(changed);

function withCss(action, listFile) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/test-changed-selected.mjs')], {
    cwd: root,
    input: JSON.stringify({ action, base: reason ? undefined : base, listFile }),
    stdio: ['pipe', listFile ? 'ignore' : 'inherit', 'inherit'],
  });
}

function discoverSuites() {
  // Like test:pr, use Vitest's JSON file rather than stdout (config can print logs).
  const dir = mkdtempSync(path.join(tmpdir(), 'vocs-test-plan-'));
  try {
    const list = path.join(dir, 'list.json');
    const run = requiresCss ? withCss('list', list)
      : spawnSync(process.execPath, [vitest, 'list', '--filesOnly', ...scope, ...excludeLive, `--json=${list}`], {
        cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
      });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`Vitest listing failed (${run.signal ?? run.status})`);
    const entries = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(list)));
    if (!Array.isArray(entries)) throw new Error('Expected an array from Vitest file listing');
    const suites = entries.map((entry) => {
      if (typeof entry?.file !== 'string' || entry.file.includes('\0') || !path.isAbsolute(entry.file)) {
        throw new Error('Expected an absolute file path in Vitest file listing');
      }
      const relative = path.relative(root, entry.file);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('Expected a suite path inside the repository');
      }
      return relative.split(path.sep).join('/');
    });
    return [...new Set(suites)].sort(compareCodeUnits);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (planOnly) {
  try {
    const suites = discoverSuites();
    const { version: vitestVersion } = createRequire(import.meta.url)('vitest/package.json');
    console.log(JSON.stringify({
      criterion: 'offline.changed-tests',
      base,
      mode: reason ? 'full-toolchain' : 'affected',
      reason: reason ?? 'changed-files',
      suites,
      platform: process.platform,
      nodeVersion: process.version,
      vitestVersion,
    }));
    process.exitCode = suites.length ? 0 : 1;
  } catch (error) {
    console.error(`Cannot plan changed tests: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else {
  const listOnly = args[0] === '--list';
  const command = listOnly ? ['list', '--filesOnly'] : ['run'];
  if (listOnly) args.shift();
  const action = listOnly ? 'listing' : 'running';
  const log = listOnly ? console.error : console.log;
  log(reason
    ? `${reason} changed on this branch or worktree: ${action} the full offline suite.`
    : `${changed.length} file(s) changed against ${baseRef}: ${action} affected offline test files.`);
  // Extra arguments keep the existing Vitest CLI semantics, including narrowing by file filter.
  if (requiresCss && !reason && args.length) console.error(`Arguments given; not adding ${CSS_LAYER_SUITE} outside Vitest's import graph.`);
  const run = requiresCss && !args.length ? withCss(listOnly ? 'list' : 'run')
    : spawnSync(process.execPath, [vitest, ...command, ...scope, ...excludeLive, ...args], { cwd: root, stdio: 'inherit' });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
