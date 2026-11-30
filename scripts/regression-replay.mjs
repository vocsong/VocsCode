#!/usr/bin/env node
/**
 * From the repo root (trusted refs/test/config and prepare command only):
 * node scripts/regression-replay.mjs --baseline <sha> --candidate <sha> --test <repo-relative file>
 *   --name <full test name> [--prepare "<neutral fixture command>"] [--seed <n>]
 *   [--expect <regex>] [--record <out.json>]
 *
 * The detached worktrees link the installed repo node_modules (junctions on Windows) so imports
 * resolve normally from each checkout without a fresh install. Prepare must not change the code,
 * test or shared dependencies. This is not a sandbox. Do not put secrets in arguments or fixtures.
 * stdout is one JSON result; exit 0 = CONFIRMED, 1 = INCONCLUSIVE, 2 = invalid input/usage.
 * --record also saves raw Vitest reports alongside the record; review them before sharing.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateE2eReport } from './e2e-guard-report.mjs';
import { snapshot, validateEvidence } from './verify-evidence.mjs';
import { resolveVitestBin } from './vitest-bin.mjs';

const sides = ['baseline', 'candidate'];
const scriptPath = fileURLToPath(import.meta.url);
const slash = (file) => file.replaceAll('\\', '/');
const regexLiteral = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const shellWord = (value) => /^[\w./:@=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function parseOptions(args) {
  const options = Object.fromEntries(['baseline', 'candidate', 'test', 'name', 'prepare', 'seed', 'expect', 'record']
    .map((name) => [name, { type: 'string', multiple: true }]));
  const { values } = parseArgs({ args, options });
  for (const [name, valuesForOption] of Object.entries(values)) {
    if (valuesForOption.length !== 1 || !valuesForOption[0].trim()) throw new Error(`Supply one non-blank --${name}`);
  }
  const opts = Object.fromEntries(Object.entries(values).map(([name, [value]]) => [name, value]));
  for (const name of ['baseline', 'candidate', 'test', 'name']) {
    if (!opts[name]) throw new Error(`Missing --${name}`);
  }
  if (/[\\:\x00-\x1f]/.test(opts.test) || opts.test.split('/').some((part) => !part || ['.', '..', '.git', 'node_modules'].includes(part.toLowerCase()))) {
    throw new Error('--test must be a repo-relative file with forward slashes');
  }
  const seed = opts.seed === undefined ? null : Number(opts.seed);
  if (opts.seed !== undefined && (!/^-?\d+$/.test(opts.seed) || !Number.isSafeInteger(seed))) {
    throw new Error('--seed must be a safe integer');
  }
  return { ...opts, seed, expect: opts.expect === undefined ? null : new RegExp(opts.expect) };
}

function command(bin, args, cwd, options = {}) {
  return spawnSync(bin, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options });
}

function git(cwd, args, reason) {
  const result = command('git', args, cwd);
  if (result.status !== 0) throw new Error(reason);
  return result.stdout;
}

function statIfPresent(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function safeTestPath(tree, file, create = false) {
  const parts = file.split('/');
  const leaf = parts.pop();
  let dir = tree;
  for (const part of parts) {
    dir = path.join(dir, part);
    const stat = statIfPresent(dir);
    if (!stat && create) mkdirSync(dir);
    else if (!stat?.isDirectory()) throw new Error('Test parent is not a regular directory in the worktree');
  }
  const target = path.join(dir, leaf);
  const stat = statIfPresent(target);
  if ((!stat && !create) || (stat && !stat.isFile())) throw new Error('Test path is not a regular file in the worktree');
  return target;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function runSide({ tree, opts, testBytes, vitest, report, listing, env }) {
  if (opts.prepare) {
    const prep = command(opts.prepare, [], tree, { shell: true, env, stdio: 'ignore' });
    if (prep.status !== 0) return { status: 'setup-error', reason: `prepare failed (exit ${prep.status ?? 'unknown'})` };
  }
  if (!readFileSync(safeTestPath(tree, opts.test)).equals(testBytes)) {
    return { status: 'setup-error', reason: 'prepare changed the pinned test file' };
  }

  // Vitest CLI file filters are substring matches. Discover matching files without importing
  // them, then exclude the other matches so a similarly named file cannot execute.
  const file = slash(path.resolve(tree, opts.test));
  const common = ['--root', tree,
    ...(opts.seed === null ? [] : [`--sequence.seed=${opts.seed}`])];
  const discovered = command(process.execPath, [vitest, 'list', file, '--filesOnly', `--json=${listing}`, ...common], tree, { env });
  if (discovered.status !== 0 || !statIfPresent(listing)) {
    return { status: 'setup-error', reason: `Vitest discovery failed (exit ${discovered.status ?? 'unknown'})` };
  }
  const matches = readJson(listing).map((item) => slash(path.resolve(tree, item.file)));
  const exact = matches.filter((match) => match === file);
  if (!exact.length) return { status: 'not-collected', reason: 'Test file was not discovered' };
  if (exact.length > 1) return { status: 'setup-error', reason: 'Test file belongs to multiple Vitest projects' };
  const excludes = matches.filter((match) => match !== file).flatMap((match) => {
    // Quote glob metacharacters for tinyglobby using character classes (not OS separators).
    const glob = match.replace(/[[\]*?{}()!+@]/g, (char) => char === ']' ? '[]]' : `[${char}]`);
    return ['--exclude', glob];
  });
  const health = `${listing}.health`;
  const run = command(process.execPath, [vitest, 'run', file, '-t', `^${regexLiteral(opts.name)}$`,
    '--reporter=json', `--reporter=${scriptPath}`, `--outputFile.json=${report}`, ...common, ...excludes],
    tree, { env: { ...env, VOCS_REPLAY_HEALTH_FILE: health } });
  if (!statIfPresent(report) || !statIfPresent(health) || run.error || run.signal) {
    return { status: 'setup-error', reason: `Vitest did not complete with a JSON report (exit ${run.status ?? 'unknown'})` };
  }
  const text = readFileSync(report, 'utf8');
  const results = JSON.parse(text)?.testResults;
  if (Array.isArray(results) && results.length === 0 && run.status === 0) {
    return { status: 'not-collected', reason: 'Vitest reported no tests' };
  }
  const suite = results?.[0];
  if (results?.length !== 1 || typeof suite?.name !== 'string' || slash(path.resolve(tree, suite.name)) !== file ||
    suite.message || readJson(health) !== true || !Array.isArray(suite.assertionResults)) {
    return { status: 'setup-error', reason: 'Vitest reported a file setup/collection error or unexpected test files',
      ...(suite?.message ? { message: suite.message } : {}) };
  }
  const assertions = suite.assertionResults.filter((test) => test.fullName === opts.name);
  if (!assertions.length) {
    return run.status === 0 ? { status: 'not-collected', reason: 'Named test was not collected' }
      : { status: 'setup-error', reason: 'Vitest failed without the named test' };
  }
  if (assertions.length !== 1) return { status: 'setup-error', reason: 'Named test is ambiguous' };
  const [test] = assertions;
  if (test.status === 'failed' && run.status === 1 && typeof test.duration === 'number' && test.failureMessages?.length &&
    !suite.assertionResults.some((other) => other !== test && ['passed', 'failed'].includes(other.status))) {
    return { status: 'failed', message: test.failureMessages.join('\n') };
  }
  if (['pending', 'skipped', 'todo'].includes(test.status) && run.status === 0) return { status: 'skipped' };
  if (test.status === 'passed' && !validateE2eReport(text, [opts.test], run.status, tree, {
    expectedSkip: (other) => other.fullName !== opts.name
  }).problems.length && !suite.assertionResults.some((other) => other !== test && other.status === 'passed')) return { status: 'passed' };
  return { status: 'setup-error', reason: 'Vitest did not complete the named assertion as expected' };
}

// The JSON reporter omits nested suite errors and unhandled errors. A second reporter records
// only whether those or an interrupted hook occurred; assertion evidence still comes from JSON.
export default class ReplayHealthReporter {
  #hooks = new Map();

  onHookStart({ name, entity }) {
    this.#hooks.set(`${entity.id}:${name}`, entity);
  }

  onHookEnd({ name, entity }) {
    this.#hooks.delete(`${entity.id}:${name}`);
  }

  onTestRunEnd(modules, unhandledErrors) {
    const suiteHasErrors = (suite) => suite.errors().length > 0 || suite.children.array()
      .some((child) => child.type === 'suite' && suiteHasErrors(child));
    const ok = !unhandledErrors.length && !modules.some(suiteHasErrors) &&
      ![...this.#hooks.values()].some((entity) => entity.type !== 'test' || entity.result().state === 'failed');
    writeFileSync(process.env.VOCS_REPLAY_HEALTH_FILE, json(ok));
  }
}

function captureInputs(scratch, args, opts, result, versions) {
  const inputsPlan = path.join(scratch, 'inputs.json');
  const criterion = `regression:${opts.test}#${opts.name}`;
  writeFileSync(inputsPlan, json({ version: 1, task: criterion, entries: [{
    criterion, required: true, check: ['node', 'scripts/regression-replay.mjs', ...args].map(shellWord).join(' '),
    inputs: [{ path: opts.test }, ...Object.entries({ baseline: result.baseline.sha,
      candidate: result.candidate.sha, ...versions, seed: String(opts.seed), prepare: opts.prepare ?? '' })
      .map(([name, value]) => ({ name, value }))]
  }] }));
  return snapshot(inputsPlan);
}

function writeRecord(out, current, result, reports, cleanupFailed) {
  const evidenceRefs = reports.filter((file) => statIfPresent(file)).map((file) => slash(path.relative(path.dirname(out), file)));
  const status = result.verdict === 'CONFIRMED' ? 'PASS' : cleanupFailed || !evidenceRefs.length ||
    result.baseline.status === 'setup-error' || result.candidate.status === 'setup-error' ? 'BLOCKED' : 'FAIL';
  const record = { ...current, decisions: [], holds: [], next: [], entries: [{ ...current.entries[0], status, evidenceRefs }] };
  if (validateEvidence(record, current).exitCode === 2) throw new Error('Invalid replay verification record');
  writeFileSync(out, json(record));
}

export function runReplay(args, cwd = process.cwd()) {
  let opts, root, pins, bytes;
  try {
    opts = parseOptions(args);
    root = git(cwd, ['rev-parse', '--show-toplevel'], 'Not in a Git worktree').toString().trim();
    pins = sides.map((side) => git(root, ['rev-parse', '--verify', '--end-of-options', `${opts[side]}^{commit}`],
      `Cannot resolve --${side} to a commit`).toString().trim());
    bytes = git(root, ['show', `${pins[1]}:${opts.test}`], 'Cannot read the candidate test');
    const treeEntry = git(root, ['ls-tree', pins[1], '--', `:(literal)${opts.test}`], 'Cannot inspect the candidate test');
    if (!/^100(?:644|755) blob /.test(treeEntry.toString())) throw new Error('--test must be a tracked regular file in the candidate');
  } catch (error) {
    return { exitCode: 2, result: { verdict: 'INCONCLUSIVE', reason: error.message } };
  }

  const [baseline, candidate] = pins.map((sha) => ({ sha, status: 'setup-error', reason: 'Replay not started' }));
  const result = { baseline, candidate, seed: opts.seed, verdict: 'INCONCLUSIVE', reason: '' };
  let scratch, out, reports, inputs;
  const attempted = [];
  const cleanupErrors = [];
  try {
    const manifest = createRequire(import.meta.url).resolve('vitest/package.json');
    const vitest = resolveVitestBin();
    const modules = realpathSync(path.join(path.dirname(manifest), '..'));
    const versions = { node: process.version, vitest: readJson(manifest).version,
      platform: `${process.platform}/${process.arch}/${release()}` };
    const env = { ...process.env };
    if (opts.seed !== null) env.VOCS_REPLAY_SEED = String(opts.seed);
    else delete env.VOCS_REPLAY_SEED;
    scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'vocs-regression-'));
    out = opts.record ? path.resolve(cwd, opts.record) : null;
    const reportDir = out ? mkdtempSync(path.join(path.dirname(out), `${path.basename(out)}.reports-`)) : scratch;
    reports = sides.map((side) => path.join(reportDir, `${side}.json`));
    if (out) {
      // Keep the fingerprint inputs separate from checkout and runner paths.
      const inputDir = path.join(scratch, 'inputs');
      mkdirSync(inputDir);
      writeFileSync(safeTestPath(inputDir, opts.test, true), bytes);
      inputs = captureInputs(inputDir, args, opts, result, versions);
    }
    for (const [i, side] of sides.entries()) {
      const tree = path.join(scratch, `tree-${side}`);
      const link = path.join(tree, 'node_modules');
      const worktree = { tree, link, added: false, linked: false };
      attempted.push(worktree);
      try {
        git(root, ['worktree', 'add', '--detach', tree, pins[i]], `Could not create ${side} worktree`);
        worktree.added = true;
        symlinkSync(modules, link, process.platform === 'win32' ? 'junction' : 'dir');
        worktree.linked = true;
        writeFileSync(safeTestPath(tree, opts.test, true), bytes);
        result[side] = { sha: pins[i], ...runSide({ tree, opts, testBytes: bytes, vitest, report: reports[i],
          listing: path.join(scratch, `${side}-list.json`), env }) };
      } catch (error) {
        result[side] = { sha: pins[i], status: 'setup-error', reason: error.message };
      }
    }
    if (result.baseline.status === 'failed' && result.candidate.status === 'passed') {
      if (opts.expect && !opts.expect.test(result.baseline.message)) result.reason = 'Baseline failure did not match --expect';
      else {
        result.verdict = 'CONFIRMED';
        result.reason = 'Named assertion failed on baseline and passed on candidate';
      }
    } else {
      result.reason = `Baseline: ${result.baseline.status}; candidate: ${result.candidate.status}`;
    }
  } catch (error) {
    result.verdict = 'INCONCLUSIVE';
    result.reason = error.message;
  } finally {
    for (const { tree, link, added, linked } of attempted.reverse()) {
      try {
        if (linked && statIfPresent(link)?.isSymbolicLink()) unlinkSync(link);
        // Git can leave a registered worktree behind if checkout fails partway through add.
        const registered = added || git(root, ['worktree', 'list', '--porcelain', '-z'], 'Could not list worktrees')
          .toString().split('\0').some((line) => line.startsWith('worktree ') && path.resolve(line.slice(9)) === tree);
        if (registered) git(root, ['worktree', 'remove', '--force', tree], `Could not remove replay worktree ${tree}`);
      } catch (error) {
        cleanupErrors.push(error.message);
      }
    }
    if (scratch && !cleanupErrors.length) {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch (error) {
        cleanupErrors.push(error.message);
      }
    }
  }
  if (cleanupErrors.length) {
    result.verdict = 'INCONCLUSIVE';
    result.reason = cleanupErrors.join('; ');
  }
  if (inputs) {
    try {
      writeRecord(out, inputs, result, reports, cleanupErrors.length > 0);
    } catch (error) {
      result.verdict = 'INCONCLUSIVE';
      result.reason = `Could not write verification record: ${error.message}`;
    }
  }
  return { exitCode: result.verdict === 'CONFIRMED' ? 0 : 1, result };
}

function isMainByPath() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (import.meta.main ?? isMainByPath()) {
  const { exitCode, result } = runReplay(process.argv.slice(2));
  process.stdout.write(json(result));
  process.exitCode = exitCode;
}
