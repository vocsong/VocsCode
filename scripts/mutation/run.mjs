#!/usr/bin/env node
/**
 * Would the tests notice? Breaks one decision of the code at a time, as `list.mjs` says, and runs the one test that has
 * to fail because of it. Run by hand, not in CI:
 *
 *   node scripts/mutation/run.mjs                     the whole list
 *   node scripts/mutation/run.mjs --only <id>         one of them; can be given more than once
 *   node scripts/mutation/run.mjs --dir <folder>      where the copies go, instead of the system's temp folder
 *   node scripts/mutation/run.mjs --at-once <number>  how many run side by side, each in a copy of its own (3)
 *   node scripts/mutation/run.mjs --timeout <seconds> the most one test run may take (200)
 *   node scripts/mutation/run.mjs --root <project> --list <file.mjs>   another project or list
 *
 * It copies the checkout as it is, with edits that aren't committed, and breaks only the copies. The checkout is never
 * written to, so there is nothing to put back in it, whatever happens. The copies are deleted at the end and on Ctrl+C;
 * what a killed run left behind is deleted by the next one. `node_modules` is a link in a copy, removed as a link.
 *
 * caught     the named test passes on the untouched copy, and fails on an assertion once the code is broken
 * survived   it still passes: a missing assertion, or a break that changes nothing
 * invalid    the recorded text is not in the code exactly once any more, the test isn't there or isn't green to begin
 *            with, or it ended in another way than on an assertion, such as code that doesn't compile
 * timed-out  it did not end in time
 *
 * Only `caught` is a catch. Exits 0 if every one is caught, 1 if not, 2 if it could not run.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveVitestBin } from '../vitest-bin.mjs';

const PREFIX = 'vocs-mutation-';
const TIMEOUT_MS = 200_000;
const AT_ONCE = 3;
/** Ends Vitest with this process, however that ends: an orphan would go on in a folder the next run has to delete. */
const WITH_PARENT = `data:text/javascript,${encodeURIComponent("process.on('disconnect', () => process.exit(1)); process.channel?.unref();")}`;

const git = (root, ...args) => {
  const { status, stdout, stderr, error } = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (error || status !== 0) throw new Error(`git ${args[0]} failed: ${error?.message ?? stderr.trim()}`);
  return stdout;
};
const isThere = (target) => lstatSync(target, { throwIfNoEntry: false });

/** An empty or double list would look like a good result. */
export function checkList(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('The list holds no breaks.');
  const ids = new Set();
  for (const entry of list) {
    for (const key of ['id', 'why', 'file', 'find', 'testFile', 'test']) if (typeof entry?.[key] !== 'string' || !entry[key]) throw new Error(`${entry?.id ?? 'An entry'} has no “${key}”.`);
    if (typeof entry.replace !== 'string' || entry.replace === entry.find) throw new Error(`${entry.id} changes nothing.`);
    for (const file of [entry.file, entry.testFile]) if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error(`${entry.id} names a file outside the project.`);
    if (ids.has(entry.id)) throw new Error(`Two entries are called ${entry.id}.`);
    ids.add(entry.id);
  }
}

// ---- the copy ---------------------------------------------------------------------------------

/** One folder of this run with `count` copies in it. */
function makeCopies(root, dir, count, timeoutMs) {
  mkdirSync(dir, { recursive: true });
  // By its real path: on Windows the temp folder can be a short name, which tests would see as another folder.
  const folder = realpathSync.native(mkdtempSync(path.join(dir, `${PREFIX}${process.pid}-`)));
  try {
    const vitest = resolveVitestBin();
    // One that was deleted and not committed is still listed.
    const names = [...new Set(git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0'))].filter((name) => name && isThere(path.join(root, name))?.isFile());
    const lanes = Array.from({ length: count }, (_, at) => ({ copy: path.join(folder, `copy-${at + 1}`), report: path.join(folder, `report-${at + 1}.json`), folder, vitest, timeoutMs }));
    for (const { copy } of lanes) {
      for (const name of names) {
        mkdirSync(path.dirname(path.join(copy, name)), { recursive: true });
        copyFileSync(path.join(root, name), path.join(copy, name));
      }
      symlinkSync(path.dirname(path.dirname(vitest)), path.join(copy, 'node_modules'), 'junction');
    }
    return { folder, lanes };
  } catch (error) {
    remove(folder);
    throw error;
  }
}

/** The links go first and as links: what they point at is the checkout's own. */
function remove(folder) {
  for (const name of readdirSync(folder)) {
    const link = path.join(folder, name, 'node_modules');
    if (name.startsWith('copy-') && isThere(link)) unlinkSync(link);
  }
  rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}

const isRunning = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

/** Deletes what runs that were killed left behind. One that still runs keeps its own. */
function sweep(dir, warn) {
  for (const name of isThere(dir) ? readdirSync(dir) : []) {
    const pid = new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1];
    if (!pid || isRunning(Number(pid))) continue;
    try { remove(path.join(dir, name)); } catch (error) { warn(`What an earlier run left in ${path.join(dir, name)} could not be deleted: ${error.message}`); }
  }
}

// ---- one test run -----------------------------------------------------------------------------

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

/** Runs the named tests of one file. `tests`: what became of each that ran. */
async function runTests(lane, file, names) {
  const { folder, copy, report, vitest, timeoutMs } = lane;
  rmSync(report, { force: true });
  const pattern = `^(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
  const args = ['--import', WITH_PARENT, vitest, 'run', file, '-t', pattern, '--reporter=json', `--outputFile=${report}`, '--configLoader=runner', '--no-cache'];
  // Git looks no further up than the copy, so nothing in it can reach a repository around it.
  const child = spawn(process.execPath, args, { cwd: copy, env: { ...process.env, GIT_CEILING_DIRECTORIES: folder }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: process.platform !== 'win32', windowsHide: true });
  lane.child = child;
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { said = `${said}${chunk}`.slice(-4_000); });
  let late = false;
  const limit = setTimeout(() => { late = true; killTree(child); }, timeoutMs);
  try {
    await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  } finally {
    clearTimeout(limit);
    delete lane.child;
  }
  if (late) return { late, tests: [], said };
  let suites = [];
  try { suites = JSON.parse(readFileSync(report, 'utf8')).testResults; } catch { /* It wrote none: `said` tells why. */ }
  return { late, tests: suites.flatMap(({ assertionResults }) => assertionResults).filter(({ status }) => status === 'passed' || status === 'failed'), said: suites.map(({ message }) => message).find(Boolean) ?? said };
}

const plain = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
const firstLine = (text) => plain(text).split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? 'nothing was said';

/** What one run says about one test. More than one of that name can't be told apart. */
function look({ late, tests, said }, name) {
  if (late) return { as: 'timed-out', detail: 'The test run did not end in time.' };
  const found = tests.filter(({ fullName }) => fullName === name);
  if (found.length !== 1) return { as: 'none', detail: found.length ? 'More than one test has this name.' : `The test did not run: ${firstLine(said)}` };
  const [{ status, failureMessages = [] }] = found;
  if (status === 'passed') return { as: 'passed', detail: 'The test still passes.' };
  const messages = failureMessages.map(plain);
  const assertion = messages.find((message) => /^(?:\w*AssertionError)\b/.test(message));
  // A wait that ran out says nothing about what the code decided, whatever else went wrong after it.
  // Vitest's JSON has only this placeholder for its own time limits, not the message.
  if (messages.some((message) => /^Error: STACK_TRACE_ERROR\b|\b(?:Test|Hook) timed out in \d/.test(message))) return { as: 'timed-out', detail: 'The test or one of its hooks reached its time limit.' };
  return assertion ? { as: 'failed', detail: firstLine(assertion) } : { as: 'broken', detail: `It failed, but not on an assertion: ${firstLine(messages[0] ?? said)}` };
}

// ---- the list ---------------------------------------------------------------------------------

async function tryBreak(lane, entry, before) {
  if (before.as !== 'passed') return { status: 'invalid', detail: `Without the break: ${before.detail}` };
  const target = path.join(lane.copy, entry.file);
  const original = isThere(target)?.isFile() ? readFileSync(target, 'utf8') : undefined;
  const parts = original?.split(entry.find) ?? [];
  if (original === undefined || parts.length !== 2) return { status: 'invalid', detail: original === undefined ? `${entry.file} is gone.` : `The recorded text is in ${entry.file} ${parts.length - 1} times, not once.` };
  try {
    writeFileSync(target, parts.join(entry.replace));
    const { as, detail } = look(await runTests(lane, entry.testFile, [entry.test]), entry.test);
    return { status: as === 'failed' ? 'caught' : as === 'passed' ? 'survived' : as === 'timed-out' ? as : 'invalid', detail };
  } finally {
    writeFileSync(target, original);
  }
}

/** Runs the list on copies of `root`. `onResult` is called as each one is known; what it returns is in the list's order. */
export async function runMutations({ root, list, dir = tmpdir(), timeoutMs = TIMEOUT_MS, atOnce = AT_ONCE, onResult = () => undefined, warn = console.warn }) {
  checkList(list);
  sweep(dir, warn);
  const { folder, lanes } = makeCopies(root, dir, Math.min(atOnce, list.length), timeoutMs);
  const clear = () => { try { remove(folder); } catch (error) { warn(`${folder} could not be deleted; the next run does it. ${error.message}`); } };
  const stop = (signal) => {
    for (const { child } of lanes) if (child) killTree(child);
    clear();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  /** Hands out the work, one piece per copy at a time. Every copy is at rest when this is over, also after an error. */
  const share = async (work, run) => {
    const waiting = [...work.entries()];
    const ended = await Promise.allSettled(lanes.map(async (lane) => {
      for (let next = waiting.shift(); next; next = waiting.shift()) await run(lane, next[1], next[0]);
    }));
    for (const end of ended) if (end.status === 'rejected') throw end.reason;
  };
  try {
    // Each test file once without a break: a test that is red anyway catches nothing.
    const green = new Map();
    await share([...new Set(list.map(({ testFile }) => testFile))], async (lane, file) => {
      const names = [...new Set(list.flatMap(({ testFile, test }) => (testFile === file ? [test] : [])))];
      const ran = await runTests(lane, file, names);
      for (const name of names) green.set(`${file}\n${name}`, look(ran, name));
    });
    const results = [];
    await share(list, async (lane, entry, at) => {
      const began = Date.now();
      const result = { id: entry.id, ...await tryBreak(lane, entry, green.get(`${entry.testFile}\n${entry.test}`)), ms: Date.now() - began };
      results[at] = result;
      onResult(result);
    });
    return results;
  } finally {
    for (const signal of signals) process.off(signal, stop);
    clear();
  }
}

async function main() {
  const { values } = parseArgs({ options: { only: { type: 'string', multiple: true }, root: { type: 'string' }, list: { type: 'string' }, dir: { type: 'string' }, 'at-once': { type: 'string' }, timeout: { type: 'string' } } });
  const here = path.dirname(fileURLToPath(import.meta.url));
  const { BREAKS } = await import(pathToFileURL(path.resolve(values.list ?? path.join(here, 'list.mjs'))).href);
  checkList(BREAKS);
  const unknown = values.only?.find((id) => !BREAKS.some((entry) => entry.id === id));
  if (unknown) throw new Error(`No entry is called ${unknown}. There are: ${BREAKS.map(({ id }) => id).join(', ')}.`);
  const number = (name) => {
    if (values[name] === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(values[name])) throw new Error(`--${name} takes a whole number above zero.`);
    return Number(values[name]);
  };
  const [seconds, atOnce] = [number('timeout'), number('at-once')];
  const list = values.only ? BREAKS.filter(({ id }) => values.only.includes(id)) : BREAKS;
  const results = await runMutations({
    root: path.resolve(values.root ?? path.join(here, '../..')), list, ...(values.dir ? { dir: path.resolve(values.dir) } : {}), ...(seconds ? { timeoutMs: seconds * 1000 } : {}), ...(atOnce ? { atOnce } : {}),
    onResult: ({ id, status, detail, ms }) => console.log(`${status.padEnd(9)}  ${id}  (${(ms / 1000).toFixed(1)} s)\n           ${detail}`)
  });
  const count = (status) => results.filter((result) => result.status === status).length;
  console.log(`\n${results.length} of ${BREAKS.length} breaks tried: ${['caught', 'survived', 'invalid', 'timed-out'].map((status) => `${count(status)} ${status}`).join(', ')}.`);
  return count('caught') === results.length ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); } catch (error) {
    console.error(`mutation: ${error.message}`);
    process.exitCode = 2;
  }
}
