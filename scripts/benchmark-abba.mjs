#!/usr/bin/env node
/**
 * Did this change make something slower? Compares two prebuilt versions, A (base) and B (candidate).
 *
 *   node scripts/benchmark-abba.mjs --plan <plan.json> [--dry-run] [--restart "<reason>"]
 *
 * Runs A, B, B, A as a block, starts every other block with B, and answers faster, within the
 * accepted slowdown, slower, or can't tell. Everything that decides the answer is in the plan and
 * is stored before the first run. The guide is docs/ABBA-BENCHMARK.md.
 *
 * Exit codes: 0 faster or within the limit, 1 slower, 2 could not start, 3 no answer (can't tell or a dry run).
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = promisify(execFile);

export const METHOD = 'student-t interval on the mean per-block log ratio, confidence split evenly over the planned looks';
const LOCK_FILE = 'benchmark.lock';
const DRY_RUN_BLOCKS = 2;
/** A percentile needs enough samples to be more than the single worst one. */
const STATISTICS = { mean: 1, median: 1, p95: 20, p99: 100 };

// ---------------------------------------------------------------- plan

const number = (min, max, whole) => (value) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value));
const text = (value) => typeof value === 'string' && value.trim() !== '';
const FIELDS = {
  name: { ok: text, says: 'a short name' },
  a: { ok: text, says: 'the folder of the prebuilt base version' },
  b: { ok: text, says: 'the folder of the prebuilt candidate version' },
  workload: { ok: (value) => Array.isArray(value) && value.length > 0 && value.every(text), says: 'the command to measure, as a list of strings' },
  metric: { ok: text, says: 'what is measured, such as "frame time"' },
  unit: { ok: text, says: 'the unit of one sample, such as "ms"' },
  statistic: { ok: (value) => Object.hasOwn(STATISTICS, value), says: `one of ${Object.keys(STATISTICS).join(', ')}` },
  acceptedSlowdownPercent: { ok: number(0, 100), says: 'a number from 0 to 100' },
  minSamplesPerRun: { ok: number(1, 10_000_000, true), says: 'a whole number of at least 1' },
  confidence: { ok: number(0.9, 0.999), says: 'a number from 0.9 to 0.999' },
  minBlocks: { ok: (value) => number(6, 200, true)(value) && value % 2 === 0, says: 'an even whole number from 6 to 200' },
  maxBlocks: { ok: (value) => number(6, 200, true)(value) && value % 2 === 0, says: 'an even whole number from 6 to 200' },
  warmupRuns: { ok: number(0, 20, true), says: 'a whole number from 0 to 20', fallback: 1 },
  runTimeoutSeconds: { ok: number(1, 3600), says: 'a number from 1 to 3600', fallback: 300 },
  maxBusyPercent: { ok: number(1, 100), says: 'a number from 1 to 100', fallback: 10 },
};

/** Checks a plan and fills in the three optional settings. Paths are resolved against `base`. */
export function parsePlan(input, base = process.cwd()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('the plan must be a JSON object');
  const unknown = Object.keys(input).filter((key) => !Object.hasOwn(FIELDS, key));
  if (unknown.length) throw new Error(`unknown plan setting ${unknown.join(', ')}`);
  const plan = {};
  for (const [key, field] of Object.entries(FIELDS)) {
    const value = input[key] ?? field.fallback;
    if (!field.ok(value)) throw new Error(`plan setting ${key} must be ${field.says}`);
    plan[key] = value;
  }
  if (plan.maxBlocks < plan.minBlocks) throw new Error('plan setting maxBlocks must not be below minBlocks');
  const needed = STATISTICS[plan.statistic];
  if (plan.minSamplesPerRun < needed) throw new Error(`${plan.statistic} needs minSamplesPerRun of at least ${needed}`);
  return { ...plan, a: path.resolve(base, plan.a), b: path.resolve(base, plan.b) };
}

/** Block counts at which the result is examined: the minimum, each doubling of it, and the maximum. */
export function plannedLooks(minBlocks, maxBlocks) {
  const looks = [];
  for (let blocks = minBlocks; blocks < maxBlocks; blocks *= 2) looks.push(blocks);
  return [...looks, maxBlocks];
}

export const blockOrder = (index) => (index % 2 === 0 ? ['A', 'B', 'B', 'A'] : ['B', 'A', 'A', 'B']);

export function parseArgs(argv) {
  const options = { plan: undefined, dryRun: false, restart: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || !next.trim() || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--plan') options.plan = value();
    else if (arg === '--restart') options.restart = value();
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help') options.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!options.help && !options.plan) throw new Error('--plan <plan.json> is required');
  if (options.dryRun && options.restart) throw new Error('--restart does not apply to a dry run');
  return options;
}

// ---------------------------------------------------------------- statistics

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

export function statisticOf(samples, statistic) {
  if (statistic === 'mean') return mean(samples);
  const sorted = [...samples].sort((x, y) => x - y);
  if (statistic === 'median') return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
  return sorted[Math.ceil((statistic === 'p95' ? 0.95 : 0.99) * sorted.length) - 1];
}

/** P(|T| <= t) for Student's t with a whole number of degrees of freedom (Abramowitz and Stegun 26.7.3 and 26.7.4). */
function withinT(t, df) {
  const theta = Math.atan(t / Math.sqrt(df));
  const cosSquared = Math.cos(theta) ** 2;
  const odd = df % 2 === 1;
  let term = odd ? Math.cos(theta) : 1;
  let sum = df === 1 ? 0 : term;
  for (let k = odd ? 3 : 2; k <= df - 2; k += 2) {
    term *= ((k - 1) / k) * cosSquared;
    sum += term;
  }
  return odd ? (2 / Math.PI) * (theta + Math.sin(theta) * sum) : Math.sin(theta) * sum;
}

/** The t for which a two-sided interval holds with this confidence. */
export function tCritical(confidence, df) {
  let low = 0;
  let high = 1;
  while (withinT(high, df) < confidence) high *= 2;
  for (let i = 0; i < 100; i++) {
    const middle = (low + high) / 2;
    if (withinT(middle, df) < confidence) low = middle; else high = middle;
  }
  return (low + high) / 2;
}

/** How much slower B is than A in one block, as a log ratio. Steady drift hits both the same and cancels. */
export function blockLogRatio(runs) {
  const logs = (version) => runs.filter((entry) => entry.version === version).map((entry) => Math.log(entry.value));
  return mean(logs('B')) - mean(logs('A'));
}

const percent = (logRatio) => (Math.exp(logRatio) - 1) * 100;

/** One planned look. A result on both sides of the limit is "cant-tell", never a pass. */
export function examine(ratios, { acceptedSlowdownPercent, confidence, looks }) {
  const center = mean(ratios);
  const spread = Math.sqrt(ratios.reduce((sum, value) => sum + (value - center) ** 2, 0) / (ratios.length - 1));
  // Looking more than once gives chance more than one try, so each look gets its share of the error.
  const half = tCritical(1 - (1 - confidence) / looks, ratios.length - 1) * spread / Math.sqrt(ratios.length);
  const [changePercent, lowerPercent, upperPercent] = [center, center - half, center + half].map(percent);
  let verdict = 'cant-tell';
  if (lowerPercent > acceptedSlowdownPercent) verdict = 'slower';
  else if (upperPercent < 0) verdict = 'faster';
  else if (upperPercent <= acceptedSlowdownPercent) verdict = 'within-limit';
  return { blocks: ratios.length, changePercent, lowerPercent, upperPercent, verdict };
}

// ---------------------------------------------------------------- what is compared, and where

/** The same two builds give the same key whichever way round they are compared. */
const pairKey = ({ a, b }) => (a < b ? `${a},${b}` : `${b},${a}`);

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Digest of every file name and content in a build. Links are recorded, not followed. */
export async function buildDigest(folder) {
  const lines = [];
  const walk = async (relative) => {
    for (const name of (await readdir(path.join(folder, relative))).sort()) {
      const child = relative ? `${relative}/${name}` : name;
      const full = path.join(folder, child);
      const info = await lstat(full);
      if (info.isSymbolicLink()) lines.push(`link ${child} ${await readlink(full)}`);
      else if (info.isDirectory()) await walk(child);
      else lines.push(`file ${child} ${await fileDigest(full)}`);
    }
  };
  if (!(await stat(folder).catch(() => null))?.isDirectory()) throw new Error(`${folder} is not a folder; build both versions first`);
  await walk('');
  if (!lines.length) throw new Error(`${folder} is empty; build both versions first`);
  return sha256(lines.join('\n'));
}

/** The workload command plus the content of every file it names. */
async function workloadDigest(command, base) {
  const parts = [];
  for (const part of command) {
    const file = path.resolve(base, part);
    parts.push([part, (await stat(file).catch(() => null))?.isFile() ? await fileDigest(file) : null]);
  }
  return sha256(JSON.stringify(parts));
}

async function powerMode() {
  const output = (command, args) => run(command, args, { windowsHide: true }).then(({ stdout }) => stdout.trim() || null, () => null);
  if (process.platform === 'win32') return output('powercfg', ['/getactivescheme']);
  if (process.platform === 'darwin') return output('pmset', ['-g', 'custom']);
  return readFile('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor', 'utf8').then((value) => value.trim(), () => null);
}

/** Leaves out the computer's name and the user's. */
export async function machineInfo() {
  const cpus = os.cpus();
  return {
    hardware: { platform: process.platform, release: os.release(), arch: process.arch, cpu: cpus[0]?.model.trim() ?? null, cores: cpus.length, memoryBytes: os.totalmem(), node: process.version },
    powerMode: await powerMode(),
  };
}

/** Share of all processor time in use over `ms`, 0 to 100. */
async function busyPercent(ms) {
  const read = () => os.cpus().reduce((sum, { times }) => {
    const total = times.user + times.nice + times.sys + times.idle + times.irq;
    return { idle: sum.idle + times.idle, total: sum.total + total };
  }, { idle: 0, total: 0 });
  const before = read();
  await new Promise((resolve) => setTimeout(resolve, ms));
  const after = read();
  const total = after.total - before.total;
  return total > 0 ? Math.round(1000 * (1 - (after.idle - before.idle) / total)) / 10 : null;
}

/** Results live in the main checkout, so every worktree sees the comparisons already made. */
async function defaultResultsRoot() {
  const { stdout } = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, windowsHide: true });
  return path.join(path.dirname(stdout.trim()), '.vocs-code', 'benchmarks');
}

// ---------------------------------------------------------------- one run

function stopTree(child) {
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill());
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

/** Starts the workload in a new empty folder and reads the samples it wrote. */
async function runWorkload({ build, plan, base, signal }) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'vocs-abba-'));
  try {
    const state = path.join(temp, 'state');
    const resultFile = path.join(temp, 'result.json');
    await mkdir(state);
    // Files are named relative to the plan, but the workload starts in its own empty folder.
    const [command, ...args] = await Promise.all(plan.workload.map(async (part) => {
      const file = path.resolve(base, part);
      return (await stat(file).catch(() => null))?.isFile() ? file : part;
    }));
    const child = spawn(command === 'node' ? process.execPath : command, args, {
      cwd: state, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, VOCS_BENCHMARK_BUILD: build, VOCS_BENCHMARK_RESULT: resultFile },
    });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-2_000); });
    let timedOut = false;
    const stop = () => stopTree(child);
    const timer = setTimeout(() => { timedOut = true; stop(); }, plan.runTimeoutSeconds * 1000);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const ended = await new Promise((resolve) => {
      child.once('error', (error) => resolve(`could not start (${error.code ?? error.message})`));
      child.once('exit', (code, killed) => resolve(code === 0 ? null : `ended with ${killed ?? `exit code ${code}`}`));
    });
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    child.stderr.destroy();
    if (signal?.aborted) return { problem: 'was interrupted' };
    if (timedOut) return { problem: `took longer than ${plan.runTimeoutSeconds} s` };
    if (ended) return { problem: ended, errors };
    try {
      return { samples: JSON.parse(await readFile(resultFile, 'utf8')).samples };
    } catch {
      return { problem: 'left no readable result file' };
    }
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

function sampleProblem(samples, minimum) {
  if (!Array.isArray(samples)) return 'gave no list of samples';
  if (!samples.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return 'gave a sample that is not a number above zero';
  if (samples.length < minimum) return `gave ${samples.length} samples, and the plan needs ${minimum}`;
  return null;
}

// ---------------------------------------------------------------- earlier results

const readJson = (file) => readFile(file, 'utf8').then((value) => JSON.parse(value), (error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

const folders = (folder) => readdir(folder, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(), (error) => {
  if (error.code === 'ENOENT') return [];
  throw error;
});

/** Complete measured blocks in an attempt, counted from its raw runs so a killed attempt counts too. */
async function completeBlocks(attempt) {
  const lines = await readFile(path.join(attempt, 'runs.jsonl'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const counts = new Map();
  for (const line of lines.split('\n').filter(Boolean)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; /* the line being written when it was killed */ }
    if (row.block !== null && !row.problem) counts.set(row.block, (counts.get(row.block) ?? 0) + 1);
  }
  return [...counts.values()].filter((count) => count === 4).length;
}

async function readAttempts(question) {
  const attempts = [];
  for (const name of await folders(question)) {
    const folder = path.join(question, name);
    const [stored, result] = [await readJson(path.join(folder, 'plan.json')), await readJson(path.join(folder, 'result.json'))];
    attempts.push({ attempt: name, stored, verdict: result?.verdict ?? 'unfinished', reason: result?.reason ?? 'it was stopped before it could write a result', blocks: await completeBlocks(folder) });
  }
  return attempts;
}

const outline = ({ attempt, verdict, reason, blocks, stored }) => ({ attempt, verdict, reason, blocks, ...(stored?.restartReason ? { restartReason: stored.restartReason } : {}) });

/** Other comparisons of the same two builds, so asking again with another metric or workload stays visible. */
async function otherComparisons(resultsRoot, id, builds) {
  const found = [];
  for (const name of (await folders(resultsRoot)).filter((entry) => entry !== id && entry !== 'dry-runs')) {
    for (const { stored, ...entry } of await readAttempts(path.join(resultsRoot, name))) {
      if (stored && pairKey(stored.builds) === builds) found.push({ comparison: name, name: stored.plan.name, metric: `${stored.plan.statistic} ${stored.plan.metric}`, ...entry });
    }
  }
  return found;
}

// ---------------------------------------------------------------- the comparison

const WORDS = {
  faster: 'Faster',
  'within-limit': 'Within the accepted slowdown',
  slower: 'Slower',
  'cant-tell': "Can't tell",
  'not-valid': 'Dry run, not a valid result',
};
const signed = (value) => `${value > 0 ? '+' : ''}${value.toFixed(1)}%`;

export function summarize({ plan, machine, result, raw }) {
  const lines = [`# ${plan.name}: ${WORDS[result.verdict]}`, '', result.reason, ''];
  if (result.verdict === 'not-valid') return `${lines.join('\n')}\n`;
  lines.push(
    `- **Measured:** ${plan.statistic} ${plan.metric} (${plan.unit}), at least ${plan.minSamplesPerRun} samples per run`,
    `- **Accepted slowdown:** ${plan.acceptedSlowdownPercent}%`,
    `- **Confidence:** ${plan.confidence * 100}% over ${raw.looks.length} planned look(s), at ${raw.looks.join(', ')} blocks`,
    `- **Machine:** ${machine.hardware.cpu}, ${machine.hardware.cores} cores, ${machine.hardware.platform} ${machine.hardware.release}, Node ${machine.hardware.node}, power mode ${machine.powerMode ?? 'unknown'}`,
    `- **Busiest moment between blocks:** ${result.busiestPercent ?? 'unknown'}% of the processor (limit at the start ${plan.maxBusyPercent}%)`,
  );
  if (raw.sameBuild) lines.push('- **A and B are the same build,** so this checks the computer and the method, not a change.');
  if (result.looks.length) {
    lines.push('', '| Blocks | B against A | Lower bound | Upper bound | Answer |', '| ---: | ---: | ---: | ---: | --- |');
    for (const look of result.looks) lines.push(`| ${look.blocks} | ${signed(look.changePercent)} | ${signed(look.lowerPercent)} | ${signed(look.upperPercent)} | ${WORDS[look.verdict]} |`);
  }
  if (result.earlierAttempts.length) {
    lines.push('', 'Earlier attempts at this comparison:', '');
    for (const entry of result.earlierAttempts) lines.push(`- ${entry.attempt}: ${WORDS[entry.verdict] ?? 'Unfinished'} after ${entry.blocks} blocks, ${entry.reason}`);
    lines.push(`- Restarted because: ${raw.restartReason}`);
  }
  if (result.otherComparisons.length) {
    lines.push('', 'Other comparisons of the same two builds:', '');
    for (const entry of result.otherComparisons) lines.push(`- ${entry.name} (${entry.metric}), ${entry.attempt}: ${WORDS[entry.verdict] ?? 'Unfinished'}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Runs one comparison and stores it. `measure`, `machine` and `busy` stand in for the real workload
 * and computer in tests; a stored record made that way says so.
 */
export async function compare(input, options) {
  const { resultsRoot, base = process.cwd(), dryRun = false, restart, signal, log = () => {} } = options;
  const { measure = runWorkload, machine: readMachine = machineInfo, busy = busyPercent } = options;
  const parsed = parsePlan(input, base);
  const plan = { ...parsed, a: await realpath(parsed.a).catch(() => parsed.a), b: await realpath(parsed.b).catch(() => parsed.b) };
  await mkdir(resultsRoot, { recursive: true });
  const lock = path.join(resultsRoot, LOCK_FILE);
  await writeFile(lock, `${process.pid}\n`, { flag: 'wx' }).catch((error) => {
    if (error.code === 'EEXIST') throw new Error(`another comparison is running; if it was killed, delete ${lock}`);
    throw error;
  });
  try {
    const machine = await readMachine();
    const describeInputs = async () => ({ a: await buildDigest(plan.a), b: await buildDigest(plan.b), workload: await workloadDigest(plan.workload, base) });
    const builds = await describeInputs();
    const pair = pairKey(builds);
    // Limits, confidence and block counts are left out on purpose: changing them is the same question.
    const id = sha256(JSON.stringify([pair, builds.workload, plan.metric, plan.unit, plan.statistic, machine.hardware])).slice(0, 16);
    const question = path.join(resultsRoot, id);

    const attempts = dryRun ? [] : await readAttempts(question);
    const last = attempts.at(-1);
    if (last) {
      const settings = ({ name: _name, a: _a, b: _b, ...rest }) => JSON.stringify(rest);
      if (last.blocks >= (last.stored?.plan.minBlocks ?? 0) || !['cant-tell', 'unfinished'].includes(last.verdict)) {
        throw new Error(`these builds were already compared: ${WORDS[last.verdict] ?? 'unfinished'}, ${last.reason}. It can't be run again for another answer; see ${path.join(question, last.attempt)}`);
      }
      if (!restart) throw new Error(`the last attempt stopped before its first look: ${last.reason}. Start over with --restart "<reason>"; it stays listed in the new result`);
      if (settings(last.stored.plan) !== settings(plan) || last.stored.builds.a !== builds.a) throw new Error('a restart must use the same plan as the attempt it replaces');
    } else if (restart) throw new Error('there is no earlier attempt to restart');

    const startBusy = await busy(1_000);
    if (!dryRun && startBusy !== null && startBusy > plan.maxBusyPercent) {
      throw new Error(`the computer is ${startBusy}% busy and the plan allows ${plan.maxBusyPercent}%; close other work and try again. Nothing was recorded`);
    }

    const looks = plannedLooks(plan.minBlocks, plan.maxBlocks);
    const folder = dryRun ? path.join(resultsRoot, 'dry-runs', `${id}-${randomBytes(4).toString('hex')}`) : path.join(question, `attempt-${String(attempts.length + 1).padStart(2, '0')}`);
    const raw = {
      schemaVersion: 1, valid: !dryRun, madeUp: measure !== runWorkload, method: METHOD, looks, sameBuild: builds.a === builds.b, builds,
      plan, machine, startBusyPercent: startBusy, startedAt: new Date().toISOString(), ...(restart ? { restartReason: restart } : {}),
    };
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'plan.json'), `${JSON.stringify(raw, null, 2)}\n`, { flag: 'wx' });

    const readings = [startBusy];
    let sequence = 0;
    /** One run, stored whatever happened. A failed run ends the comparison: dropping or repeating it would pick results. */
    const once = async (version, block, busyBefore) => {
      if (signal?.aborted) return { problem: 'was interrupted' };
      const startedAt = new Date().toISOString();
      const outcome = await measure({ version, build: version === 'A' ? plan.a : plan.b, plan, base, signal, block, sequence });
      const problem = outcome.problem ?? sampleProblem(outcome.samples, plan.minSamplesPerRun);
      const value = problem ? null : statisticOf(outcome.samples, plan.statistic);
      const row = { sequence: sequence++, block, version, startedAt, ...(busyBefore === undefined ? {} : { busyBeforePercent: busyBefore }), value, samples: outcome.samples ?? null, problem };
      await appendFile(path.join(folder, 'runs.jsonl'), `${JSON.stringify(row)}\n`);
      if (outcome.errors) log(outcome.errors.trimEnd());
      return row;
    };

    const taken = [];
    const ratios = [];
    let stopped = null;
    const failed = (row, version, where) => { stopped = `a run of ${version} ${where} ${row.problem}`; };

    for (let i = 0; i < plan.warmupRuns * 2 && !stopped; i++) {
      const version = i % 2 === 0 ? 'A' : 'B';
      const row = await once(version, null);
      if (row.problem) failed(row, version, 'during warm-up');
    }
    const lastBlock = dryRun ? DRY_RUN_BLOCKS : plan.maxBlocks;
    for (let block = 0; block < lastBlock && !stopped; block++) {
      const before = await busy(250);
      readings.push(before);
      const rows = [];
      for (const version of blockOrder(block)) {
        const row = await once(version, block, rows.length ? undefined : before);
        if (row.problem) { failed(row, version, `in block ${block + 1}`); break; }
        rows.push(row);
      }
      if (stopped) break;
      ratios.push(blockLogRatio(rows));
      // No timings here: watching them invites stopping at a good moment.
      log(`block ${block + 1} of at most ${lastBlock} done`);
      if (dryRun || !looks.includes(ratios.length)) continue;
      taken.push(examine(ratios, { ...plan, looks: looks.length }));
      if (taken.at(-1).verdict !== 'cant-tell') break;
    }

    if (!stopped && JSON.stringify(await describeInputs().catch(() => null)) !== JSON.stringify(builds)) stopped = 'a build or the workload changed during the comparison';
    if (!stopped && (await readMachine()).powerMode !== machine.powerMode) stopped = 'the power mode changed during the comparison';

    const final = taken.at(-1);
    const range = final && `B is between ${signed(final.lowerPercent)} and ${signed(final.upperPercent)} against A, and the accepted slowdown is ${plan.acceptedSlowdownPercent}%`;
    let verdict = stopped ? 'cant-tell' : final?.verdict;
    let reason = stopped ?? (verdict === 'cant-tell' ? `${range}; still on both sides after the planned maximum of ${plan.maxBlocks} blocks` : range);
    if (dryRun) {
      verdict = 'not-valid';
      reason = stopped ? `The dry run failed: ${stopped}` : 'The plan and workload run. No speed was worked out, and none can be taken from this';
    }
    const known = readings.filter((value) => value !== null);
    const result = {
      schemaVersion: 1, comparison: id, valid: !dryRun, verdict, reason, completed: !stopped, blocks: ratios.length, looks: taken,
      busiestPercent: known.length ? Math.max(...known) : null, finishedAt: new Date().toISOString(),
      earlierAttempts: attempts.map(outline),
      otherComparisons: dryRun ? [] : (await otherComparisons(resultsRoot, id, pair)),
    };
    await writeFile(path.join(folder, 'summary.md'), summarize({ plan, machine, result, raw }));
    await writeFile(path.join(folder, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
    return { folder, result };
  } finally {
    await rm(lock, { force: true });
  }
}

export function exitCode({ verdict }) {
  if (verdict === 'faster' || verdict === 'within-limit') return 0;
  return verdict === 'slower' ? 1 : 3;
}

export async function main(argv, { resultsRoot } = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write('Usage: node scripts/benchmark-abba.mjs --plan <plan.json> [--dry-run] [--restart "<reason>"]\nThe plan and the results are described in docs/ABBA-BENCHMARK.md.\n');
    return 0;
  }
  const file = path.resolve(options.plan);
  const plan = JSON.parse(await readFile(file, 'utf8'));
  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, onSignal);
  try {
    const { folder, result } = await compare(plan, {
      resultsRoot: resultsRoot ?? await defaultResultsRoot(), base: path.dirname(file), dryRun: options.dryRun, restart: options.restart,
      signal: interrupt.signal, log: (line) => process.stderr.write(`[abba] ${line}\n`),
    });
    process.stdout.write(`${WORDS[result.verdict]}: ${result.reason}.\n${folder}\n`);
    return exitCode(result);
  } finally {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, onSignal);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[abba] ${error.message}\n`);
    process.exitCode = 2;
  });
}
