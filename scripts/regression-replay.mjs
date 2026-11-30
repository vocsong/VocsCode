#!/usr/bin/env node
/**
 * From the repo root (trusted refs/test/config and prepare command only):
 * node scripts/regression-replay.mjs --baseline <sha> --candidate <sha> --test <repo-relative file>
 *   --name <full test name> [--prepare "<neutral fixture command>"] [--seed <n>]
 *   [--expect <regex>] [--record <out.json>]
 *
 * Prepare runs before dependencies are linked and must not change the pinned code or test. Each
 * Vitest invocation gets a temporary ancestor node_modules link (junction on Windows) for normal
 * module resolution. The link is outside the Git worktrees so even forced Git removal after a
 * hard kill cannot traverse it. This is not a sandbox; use trusted inputs without secrets.
 * stdout is one JSON result; exit 0 = CONFIRMED, 1 = INCONCLUSIVE, 2 = invalid input/usage.
 * On interruption, clean up then re-raise on POSIX or exit with 128 + signal number on Windows.
 * Windows console Ctrl-C/Break is catchable; child.kill('SIGINT'/'SIGTERM') is a hard kill there.
 * --record saves path-redacted reports relative to the record directory; review before sharing.
 * The check is `node scripts/regression-replay.mjs argv=<JSON array>` (not shell syntax). Parse
 * the array after `argv=` and pass its elements directly to Node from the repo root. File args
 * are relative to that root where possible (an absolute --record is rebased if on the same drive).
 */
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants, homedir, release, tmpdir } from 'node:os';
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
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function parseOptions(args) {
  const options = Object.fromEntries(['baseline', 'candidate', 'test', 'name', 'prepare', 'seed', 'expect', 'record']
    .map((name) => [name, { type: 'string', multiple: true }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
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
  const recordToken = tokens.find((token) => token.kind === 'option' && token.name === 'record');
  return { ...opts, seed, recordToken, expect: opts.expect === undefined ? null : new RegExp(opts.expect) };
}

function command(bin, args, cwd, options = {}) {
  return spawnSync(bin, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options });
}

// Unlike spawnSync, an awaited child leaves the event loop free to handle Windows console events.
function runChild(bin, args, cwd, signal, options) {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    const child = spawn(bin, args, { cwd, windowsHide: true, detached: !windows, stdio: 'ignore', ...options });
    let error;
    const stop = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (windows) {
        const stopped = command('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], cwd, { stdio: 'ignore' });
        if (stopped.status !== 0) child.kill();
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (killError) {
          if (killError.code !== 'ESRCH') error = killError;
        }
      }
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.once('error', (failure) => { error = failure; });
    child.once('close', (status, signalName) => {
      signal?.removeEventListener('abort', stop);
      resolve({ status, signal: signalName, error });
    });
  });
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

async function runSide({ tree, opts, testBytes, runVitest, report, listing, env, signal }) {
  if (opts.prepare) {
    const prep = await runChild(opts.prepare, [], tree, signal, { shell: true, env });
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
  const discovered = await runVitest(['list', file, '--filesOnly', `--json=${listing}`, ...common], tree, env);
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
  const run = await runVitest(['run', file, '-t', `^${regexLiteral(opts.name)}$`,
    '--reporter=json', `--reporter=${scriptPath}`, `--outputFile.json=${report}`, ...common, ...excludes],
    tree, { ...env, VOCS_REPLAY_HEALTH_FILE: health });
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

function portableArgs(args, root, out, { index, inlineValue, value }) {
  if (!path.isAbsolute(value) && path.resolve(root, value) === out) return args;
  const relative = path.relative(root, out);
  const file = slash(path.isAbsolute(relative) ? out : relative);
  const portable = [...args];
  if (inlineValue) portable[index] = `--record=${file}`;
  else portable[index + 1] = file;
  return portable;
}

function redactReport(report, tree, side, scratch, root, modules) {
  const paths = [[tree, `<${side}>`], [scratch, '<replay-temp>'], [root, '<repo>'],
    [path.dirname(modules), '<runner>'], [tmpdir(), '<temp>'], [realpathSync(tmpdir()), '<temp>'],
    [homedir(), '<home>']];
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  const replacements = paths.flatMap(([dir, placeholder]) =>
    [...new Set([dir, slash(dir), path.normalize(dir), pathToFileURL(dir).href])]
      .map((form) => [form, placeholder])).sort(([a], [b]) => b.length - a.length)
    .map(([from, to]) => [new RegExp(regexLiteral(from), flags), to]);
  const redact = (str) => replacements.reduce((text, [from, to]) => text.replace(from, to), str);
  const walk = (value) => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .map(([key, child]) => [redact(key), walk(child)]));
    return value;
  };
  return json(walk(readJson(report)));
}

function captureInputs(scratch, args, opts, result, versions) {
  const inputsPlan = path.join(scratch, 'inputs.json');
  const criterion = `regression:${opts.test}#${opts.name}`;
  writeFileSync(inputsPlan, json({ version: 1, task: criterion, entries: [{
    criterion, required: true, check: `node scripts/regression-replay.mjs argv=${JSON.stringify(args)}`,
    inputs: [{ path: opts.test }, ...Object.entries({ baseline: result.baseline.sha,
      candidate: result.candidate.sha, ...versions, seed: String(opts.seed), prepare: opts.prepare ?? '' })
      .map(([name, value]) => ({ name, value }))]
  }] }));
  return snapshot(inputsPlan);
}

function writeRecord(out, current, result, reports, cleanupFailed) {
  const dir = path.dirname(out);
  const reportDir = reports.some(Boolean) ? mkdtempSync(path.join(dir, `${path.basename(out)}.reports-`)) : null;
  const evidenceRefs = reportDir ? reports.flatMap((text, i) => {
    if (!text) return [];
    const file = path.join(reportDir, `${sides[i]}.json`);
    writeFileSync(file, text);
    return [slash(path.relative(dir, file))];
  }) : [];
  const status = result.verdict === 'CONFIRMED' ? 'PASS' : cleanupFailed || !evidenceRefs.length ||
    result.baseline.status === 'setup-error' || result.candidate.status === 'setup-error' ? 'BLOCKED' : 'FAIL';
  const record = { ...current, decisions: [], holds: [], next: [], entries: [{ ...current.entries[0], status, evidenceRefs }] };
  if (validateEvidence(record, current).exitCode === 2) throw new Error('Invalid replay verification record');
  writeFileSync(out, json(record));
}

export async function runReplay(args, cwd = process.cwd(), signal) {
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
  let scratch, link, out, inputs;
  let linked = false;
  const reports = [];
  const attempted = [];
  const unlinkModules = () => {
    if (!linked) return;
    if (statIfPresent(link)?.isSymbolicLink()) unlinkSync(link);
    linked = false;
  };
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
    // Keep child temp files removable even when a runner never gets to its own teardown.
    const childTemp = path.join(scratch, 'child-temp');
    mkdirSync(childTemp);
    // Windows environment names are case-insensitive (and Node can inherit mixed-case keys).
    for (const key of Object.keys(env)) if (['TMPDIR', 'TEMP', 'TMP'].includes(key.toUpperCase())) delete env[key];
    Object.assign(env, { TMPDIR: childTemp, TEMP: childTemp, TMP: childTemp });
    link = path.join(scratch, 'node_modules');
    const runVitest = async (argv, tree, runEnv) => {
      signal?.throwIfAborted();
      symlinkSync(modules, link, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
      try {
        return await runChild(process.execPath, [vitest, ...argv], tree, signal, { env: runEnv });
      } finally {
        unlinkModules();
      }
    };
    out = opts.record ? path.resolve(cwd, opts.record) : null;
    if (out) {
      // Keep the fingerprint inputs separate from checkout and runner paths.
      const inputDir = path.join(scratch, 'inputs');
      mkdirSync(inputDir);
      writeFileSync(safeTestPath(inputDir, opts.test, true), bytes);
      inputs = captureInputs(inputDir, portableArgs(args, root, out, opts.recordToken), opts, result, versions);
    }
    for (const [i, side] of sides.entries()) {
      signal?.throwIfAborted();
      const tree = path.join(scratch, `tree-${side}`);
      const report = path.join(scratch, `${side}.json`);
      const worktree = { tree, added: false };
      attempted.push(worktree);
      try {
        git(root, ['worktree', 'add', '--detach', tree, pins[i]], `Could not create ${side} worktree`);
        worktree.added = true;
        writeFileSync(safeTestPath(tree, opts.test, true), bytes);
        result[side] = { sha: pins[i], ...await runSide({ tree, opts, testBytes: bytes, runVitest, report,
          listing: path.join(scratch, `${side}-list.json`), env, signal }) };
        if (out && statIfPresent(report) && !signal?.aborted) reports[i] = redactReport(report, tree, side, scratch, root, modules);
      } catch (error) {
        if (linked) throw error;
        result[side] = { sha: pins[i], status: 'setup-error', reason: error.message };
      }
    }
    signal?.throwIfAborted();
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
    try {
      unlinkModules();
    } catch (error) {
      cleanupErrors.push(error.message);
    }
    for (const { tree, added } of attempted.reverse()) {
      try {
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
    if (signal?.aborted) process.stderr.write(`Replay cleanup failed: ${result.reason}\n`);
  }
  if (inputs && !signal?.aborted) {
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
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];
  const interrupt = (signal) => controller.abort(signal);
  for (const signal of signals) process.on(signal, interrupt);
  const { exitCode, result } = await runReplay(process.argv.slice(2), process.cwd(), controller.signal);
  for (const signal of signals) process.removeListener(signal, interrupt);
  if (controller.signal.aborted) {
    const signal = controller.signal.reason;
    // Windows process.kill would call TerminateProcess rather than re-deliver the console event.
    process.exitCode = 128 + constants.signals[signal];
    if (process.platform !== 'win32') process.kill(process.pid, signal);
  } else {
    process.stdout.write(json(result));
    process.exitCode = exitCode;
  }
}
