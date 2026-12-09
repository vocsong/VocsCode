#!/usr/bin/env node
/**
 * Offline context benchmark (Context Engineering Engine, slice CE3, CTX-M2).
 *
 *   node scripts/benchmark-context.mjs [--out <dir>] [--task <id>]... [--repeat <n>] [--resume] [--dry-run] [--tasks-module <file>]
 *
 * Runs each fixture task in tests/fixtures/context-benchmarks/tasks.mjs through the real Pi SDK
 * worker (VOCS_CODE_PI_SDK_PACKAGE_DIR, Pi 1.8.0) with the read-only context observer on and a
 * scripted model on a loopback provider. Nothing leaves the machine: there is no live mode, and
 * paid model runs need a budget the owner has not set (spec CA07). The outcome tests the harness
 * path and the context it assembles, not model quality.
 *
 * Writes, under --out (default: a new temp directory):
 *   runs.jsonl          one record per run (the H10.5 shape; vstack owns the shared schema, CA06)
 *   traces/<run>.jsonl  the observer's records for that run, each passed through the allowlist parser
 *   manifest.json       provenance and a behaviour digest per run, rebuilt from runs.jsonl every time
 *   summary.md          a table for people
 *
 * --resume continues an output folder only when it was written by the same code (commit plus any
 * uncommitted changes), environment and tool set, and every kept run's trace still checks out;
 * otherwise it stops. A run that could not start, ended on an error or abort, used an SDK other
 * than the pin, or left incomplete observer data is recorded as `invalid`, `fail`, `aborted`,
 * `unsupported` or `timeout`, never dropped, and the command exits non-zero unless every run
 * passed. Ctrl+C or SIGTERM stops the worker, removes the run's temp folder and records the run as `aborted`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, lstatSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseContextTrace } from '../resources/pi/context-trace.ts';

export const RECORD_SCHEMA = 1;
const root = fileURLToPath(new URL('../', import.meta.url));
const MARKER = 'VCODE_PI_CONTEXT::';
const APPROVAL = 'VCODE_APPROVAL::';
const NONCE = 'context-benchmark';
const PROVIDER = 'ctx-bench';
const MODEL = 'scripted';
const SDK_VERSION = '1.8.0';
/** The SDK worker always loads the approvals extension too; it is part of the tool set. */
const EXTENSIONS = ['approvals', 'tools', 'fast-mode', 'subagents', 'context'];
const LOADED = EXTENSIONS.filter((name) => name !== 'approvals');
/** Names Pi 1.8.0 loads as project instructions from the working folder and every ancestor. */
const INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
/** Fields that change between runs that behaved the same: timing and run identity. */
const VOLATILE = new Set(['runId', 'repeatIndex', 'startedAt', 'finishedAt', 'wallMs', 'latencyMs', 'timestamp', 'traceRefs',
  // Provenance: recorded beside the digest, so identical behaviour on another commit or machine still matches.
  'baseCommit', 'toolSetRef', 'environmentRef']);

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
/** Stable JSON: keys sorted, so a digest does not depend on insertion order. */
export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const strip = (value) => {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !VOLATILE.has(key)).map(([key, inner]) => [key, strip(inner)]));
  }
  return value;
};
/** Digest of what a run did, without its timing or identity (repeat index included): identical runs share it. */
export function behaviourDigest(record, traces) {
  return sha256(stable({ record: strip(record), traces: strip(traces) }));
}

/** Numeric metrics for one run (H10.5: numbers or null). Unknown stays null. */
export function runMetrics(traces) {
  const inferences = traces.filter((trace) => trace.kind === 'inference');
  const sum = (key) => inferences.length && inferences.every((trace) => typeof trace[key] === 'number')
    ? inferences.reduce((total, trace) => total + trace[key], 0) : null;
  const peak = inferences.length && inferences.every((trace) => typeof trace.inputTokens === 'number')
    ? Math.max(...inferences.map((trace) => trace.inputTokens + (trace.cacheReadTokens ?? 0) + (trace.cacheWriteTokens ?? 0))) : null;
  return {
    inferences: inferences.length,
    completedInferences: inferences.filter((trace) => trace.status === 'completed').length,
    inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cacheReadTokens: sum('cacheReadTokens'),
    peakPromptTokens: peak, contextBytes: sum('inputBytes'),
    observerErrors: inferences.reduce((total, trace) => total + trace.observerErrors, 0),
    compactions: traces.filter((trace) => trace.kind === 'compaction').length,
  };
}

/** Attributed context bytes by category, summed over the run's model calls. */
export function categoryBytes(traces) {
  const totals = {};
  for (const trace of traces) if (trace.kind === 'inference') for (const entry of trace.categories) totals[entry.category] = (totals[entry.category] ?? 0) + entry.bytes;
  return totals;
}

/** The same totals as flat metrics (`bytes.<category>`), so the record keeps H10.5's numbers-only `metrics`. */
export function categoryMetrics(traces) {
  return Object.fromEntries(Object.entries(categoryBytes(traces)).map(([category, bytes]) => [`bytes.${category}`, bytes]));
}

/** Markdown table: one row per task, outcome counts across repeats and medians. */
export function summarize(records) {
  const byTask = new Map();
  for (const record of records) byTask.set(record.taskId, [...(byTask.get(record.taskId) ?? []), record]);
  const lines = ['| Task | Version | Runs | Pass | Fail or other | Model calls | Prompt tokens |', '| --- | --- | ---: | ---: | ---: | ---: | ---: |'];
  const median = (values) => {
    const known = values.filter((value) => typeof value === 'number').sort((a, b) => a - b);
    return known.length ? String(known[Math.floor((known.length - 1) / 2)]) : 'unknown';
  };
  for (const [task, runs] of [...byTask].sort(([a], [b]) => a.localeCompare(b))) {
    const pass = runs.filter((run) => run.outcome === 'pass').length;
    lines.push(`| ${task} | ${runs[0].taskVersion} | ${runs.length} | ${pass} | ${runs.length - pass} | ${median(runs.map((run) => run.metrics.inferences))} | ${median(runs.map((run) => run.metrics.inputTokens))} |`);
  }
  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const options = { out: undefined, tasks: [], repeat: 1, resume: false, dryRun: false, tasksModule: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--out') options.out = value();
    else if (arg === '--task') options.tasks.push(value());
    else if (arg === '--repeat') {
      options.repeat = Number(value());
      if (!Number.isSafeInteger(options.repeat) || options.repeat < 1 || options.repeat > 20) throw new Error('--repeat must be 1 to 20');
    } else if (arg === '--resume') options.resume = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--tasks-module') options.tasksModule = value();
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

/**
 * `file` with every existing part resolved through links and junctions, so a link inside the
 * project that points outside it is judged by where it leads. A part that exists but cannot be
 * resolved (a dangling link) throws, which denies the request.
 */
function resolveReal(file) {
  const rest = [];
  let head = file;
  for (;;) {
    let exists = true;
    try { lstatSync(head); } catch { exists = false; }
    if (exists) return path.join(realpathSync.native(head), ...rest);
    const parent = path.dirname(head);
    if (parent === head) return file;
    rest.unshift(path.basename(head));
    head = parent;
  }
}

/** Path spellings Pi rewrites before using them (`@` prefix, `~`, `file:` URLs, Unicode spaces, MSYS drives). */
const REWRITTEN_PATH = /^[@~]|^file:|[  -   　]/;
/** Tool names a denial may name; anything else is "a tool", so a denial never carries free text. */
const KNOWN_TOOLS = new Set(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);

/**
 * Fixture approvals: allow a `write` or `edit` whose path resolves inside the disposable project,
 * following links and junctions, and deny everything else. A path in a spelling Pi rewrites is
 * denied outright; when `resolveTool` (Pi's own resolver) is given, its answer must be inside too.
 * Returns the decision and, for a denial, a fixed reason.
 */
export function approvalDecision(title, project, { resolveTool } = {}) {
  try {
    const request = JSON.parse(String(title).slice(APPROVAL.length));
    const tool = KNOWN_TOOLS.has(request?.tool) ? request.tool : 'a tool';
    const raw = request?.input?.path;
    if ((request?.tool === 'write' || request?.tool === 'edit') && typeof raw === 'string' &&
      (raw !== raw.trim() || REWRITTEN_PATH.test(raw) || (process.platform === 'win32' && raw.startsWith('/')))) {
      return { allow: false, reason: `denied ${tool} to a path spelling Pi rewrites` };
    }
    const root = resolveReal(path.resolve(project));
    const within = (candidate) => {
      const relative = path.relative(root, resolveReal(candidate));
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    const inside = typeof raw === 'string' && within(path.resolve(project, raw)) && (!resolveTool || within(resolveTool(raw, project)));
    if ((request.tool === 'write' || request.tool === 'edit') && inside) return { allow: true };
    return { allow: false, reason: `denied ${tool} outside the fixture project` };
  } catch {
    return { allow: false, reason: 'denied an unreadable approval request' };
  }
}

/** Instruction files above `dir` that Pi would load into a fixture's context. */
export async function inheritedInstructions(dir) {
  // A case-insensitive file system answers to both `AGENTS.md` and `AGENTS.MD` for one file, so
  // each hit is keyed by its real on-disk path.
  const found = new Set();
  let current = path.dirname(await realpath(dir));
  for (;;) {
    for (const name of INSTRUCTION_FILES) {
      const file = path.join(current, name);
      if (existsSync(file)) found.add(realpathSync.native(file));
    }
    const parent = path.dirname(current);
    if (parent === current) return [...found];
    current = parent;
  }
}

/** The scripted model: request N of a run gets `steps[N]`, as an OpenAI-compatible stream. */
async function scriptedProvider(steps) {
  let request = 0;
  const server = createServer();
  server.on('request', async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw);
    const step = steps[request++] ?? { text: 'done' };
    const promptTokens = Math.ceil(Buffer.byteLength(raw, 'utf8') / 4);
    const frame = (delta, finish = null) => res.write(`data: ${JSON.stringify({
      id: 'bench', object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 } } : {}),
    })}\n\n`);
    const result = [...body.messages].reverse().find((message) => message.role === 'tool');
    const resultText = typeof result?.content === 'string' ? result.content : (result?.content ?? []).map((part) => part.text ?? '').join('');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // A step that depends on the previous tool's output stops the script when that output is missing.
    if (step.requireToolResult && !step.requireToolResult.test(resultText)) {
      frame({ content: 'PRECONDITION_FAILED' });
      frame({}, 'stop');
    } else if (step.tool) {
      frame({ tool_calls: [{ index: 0, id: `call_${request}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] });
      frame({}, 'tool_calls');
    } else {
      frame({ content: step.echoToolResult ? step.echoToolResult.exec(resultText)?.[1] ?? 'NOT_FOUND' : step.text ?? '' });
      frame({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  return { server, url: `http://127.0.0.1:${server.address().port}/v1`, requests: () => request };
}

/**
 * End the worker and wait for it; escalate if it ignores a polite stop. Resolves to whether it
 * exited on its own with code 0: a crash, a non-zero exit or a forced stop is not clean.
 */
export async function stopWorker(child, closed) {
  const clean = () => child.exitCode === 0;
  if (child.exitCode !== null || child.signalCode !== null) return clean();
  child.stdin.end();
  const within = (ms) => Promise.race([closed.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);
  if (await within(5_000)) return clean();
  child.kill();
  if (await within(3_000)) return false;
  child.kill('SIGKILL');
  await within(3_000);
  return false;
}

/**
 * Cleanup for runs in flight, so an interrupted benchmark (Ctrl+C, SIGTERM) still stops its worker
 * and removes its temp folder instead of leaving them behind.
 */
const inFlight = new Set();
function cleanUpAndExit(code) {
  for (const interrupt of inFlight) {
    try { interrupt(); } catch { /* best effort on the way out */ }
  }
  process.exit(code);
}

/** A failure the runner describes itself, in fixed words, so a record never carries foreign text. */
class RunError extends Error {}
const describe = (error) => error instanceof RunError ? error.message
  : typeof error?.code === 'string' && /^[A-Z0-9_]{2,32}$/.test(error.code) ? `an unexpected ${error.code} error` : 'an unexpected error';

async function runOnce(task, repeatIndex, { sdk, out, runsFile, provenance, resolveTool }) {
  const runId = `${task.id}-r${repeatIndex}-${randomBytes(3).toString('hex')}`;
  const traceRef = `traces/${runId}.jsonl`;
  const startedAt = Date.now();
  const traces = [];
  const limitations = ['Scripted offline model: the outcome tests the harness path and its context, not model quality.'];
  let outcome = 'invalid';
  let gradeDetail = null;
  let work;
  let provider;
  let child;
  let closed;
  const record = () => ({
    schemaVersion: RECORD_SCHEMA, experimentId: 'ctx-m2-baseline', runId, taskId: task.id, taskVersion: String(task.version),
    repeatIndex, variable: 'context-profile', variantId: 'A-native', profileVersion: 'native', baseCommit: provenance.baseCommit,
    harness: 'pi', runtime: 'sdk', harnessVersion: provenance.environment.piSdk, provider: PROVIDER, modelId: MODEL,
    budgetRef: 'offline-no-spend', toolSetRef: provenance.toolSetRef, environmentRef: provenance.environmentRef, traceRefs: [traceRef],
    outcome, grade: gradeDetail,
    metrics: recordMetrics(traces, { providerRequests: provider?.requests() ?? 0, wallMs: Date.now() - startedAt }),
    startedAt: new Date(startedAt).toISOString(), limitations,
  });
  const traceText = () => traces.map((trace) => JSON.stringify(trace)).join('\n') + (traces.length ? '\n' : '');
  // On Ctrl+C or SIGTERM: stop the worker, remove the temp folder, and still record the run as aborted.
  const interrupt = () => {
    child?.kill('SIGKILL');
    if (work) rmSync(work, { recursive: true, force: true, maxRetries: 3 });
    outcome = 'aborted';
    limitations.push('Interrupted by a signal: the worker was stopped and the temp folder removed.');
    writeFileSync(path.join(out, traceRef), traceText());
    appendFileSync(runsFile, JSON.stringify(record()) + '\n');
  };
  inFlight.add(interrupt);
  try {
    if (!resolveTool) {
      outcome = 'unsupported';
      throw new RunError(`the SDK at VOCS_CODE_PI_SDK_PACKAGE_DIR is not Pi ${SDK_VERSION}`);
    }
    // Named before it exists, so an interruption at any point knows which folder to remove. The
    // name's length is fixed: Pi puts the workspace path in its prompt, so it is part of the measure.
    work = path.join(tmpdir(), `vocs-ctx-bench-${randomBytes(3).toString('hex')}`);
    await mkdir(work);
    const cwd = path.join(work, 'project');
    const profile = path.join(work, 'profile');
    const home = path.join(work, 'home');
    for (const dir of [cwd, profile, home]) await mkdir(dir, { recursive: true });
    const inherited = await inheritedInstructions(cwd);
    if (inherited.length) throw new RunError(`the temp folder inherits ${inherited.length} instruction file(s) from its ancestors; point TEMP at a clean folder`);
    for (const [file, content] of Object.entries(task.files)) {
      await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
      await writeFile(path.join(cwd, file), content);
    }
    provider = await scriptedProvider(task.steps);
    await writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { [PROVIDER]: {
      baseUrl: provider.url, api: 'openai-completions', models: [{ id: MODEL, name: 'Scripted', input: ['text'], contextWindow: 65_536 }],
    } } }));
    await writeFile(path.join(profile, 'auth.json'), JSON.stringify({ [PROVIDER]: { type: 'api_key', key: 'offline-benchmark-not-a-credential' } }));
    await writeFile(path.join(profile, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    const request = { mode: 'session', sessionDir: path.join(work, 'sessions'), model: { provider: PROVIDER, model: MODEL },
      extensionPaths: LOADED.map((name) => path.join(root, 'resources', 'pi', `vocs-code-${name}.ts`)) };
    child = spawn(process.execPath, [path.join(root, 'resources', 'pi', 'sdk-worker.mjs'), sdk, JSON.stringify(request)], {
      cwd, stdio: 'pipe', windowsHide: true,
      // Nothing inherited: no provider keys, proxies, profiles or Node preloads from this shell.
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMPDIR: work, TMP: work, TEMP: work,
        PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0', VOCS_CODE_PI_NONCE: NONCE, VOCS_CODE_PERMISSION_MODE: 'ask',
        VOCS_CODE_FAST_MODE: '0', VOCS_CODE_CONTEXT_TRACE: 'metadata' },
    });
    const spawned = child;
    closed = new Promise((resolve) => spawned.once('close', resolve));
    let failure;
    spawned.once('error', (error) => { failure = `the worker could not run (${describe(error)})`; });
    spawned.stdin.on('error', () => { failure ??= 'the worker closed its input early'; });
    const frames = [];
    let buffer = '';
    spawned.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try { frames.push(JSON.parse(line)); } catch { /* Pi writes only JSON frames on stdout */ }
      }
    });
    spawned.stderr.resume(); // Diagnostics are never copied into results: they can hold fixture content.
    /** @type {string | undefined} */
    let denied;
    const wait = async (match, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      for (let seen = 0; Date.now() < deadline;) {
        for (; seen < frames.length; seen++) {
          const frame = frames[seen];
          if (frame.type === 'extension_ui_request' && frame.method === 'select' && String(frame.title ?? '').startsWith(APPROVAL)) {
            const decision = approvalDecision(frame.title, cwd, { resolveTool });
            if (!decision.allow) denied ??= decision.reason;
            spawned.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, value: decision.allow ? 'Allow once' : 'Deny' }) + '\n');
          }
          if (match(frame)) return frame;
        }
        if (failure) throw new RunError(failure);
        if (spawned.exitCode !== null) throw new RunError('the worker exited before the turn finished');
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw Object.assign(new RunError('timed out'), { timeout: true });
    };
    const reply = async (id, type, fields = {}) => {
      spawned.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n');
      const response = await wait((frame) => frame.type === 'response' && frame.id === id);
      if (response.success !== true) throw new RunError(`Pi refused ${type}`);
    };
    await reply('state', 'get_state');
    await reply('prompt', 'prompt', { message: task.prompt });
    await wait((frame) => frame.type === 'agent_settled', 60_000);
    for (const frame of frames) {
      if (frame.type === 'extension_ui_request' && frame.method === 'notify' && String(frame.message).startsWith(MARKER)) {
        try {
          const payload = JSON.parse(String(frame.message).slice(MARKER.length));
          const record = payload?.nonce === NONCE ? parseContextTrace(payload.record) : null;
          if (record) traces.push(record);
          else limitations.push('Dropped an observer record that failed validation.');
        } catch {
          limitations.push('Dropped an unreadable observer notice.');
        }
      }
    }
    const assistant = frames.filter((frame) => frame.type === 'message_end' && frame.message?.role === 'assistant');
    const last = assistant.at(-1)?.message;
    const text = (last?.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('');
    const grade = await task.grade(cwd, text);
    // The record names the task's fixed criterion, never text the grader produced from the run.
    gradeDetail = recordedCriterion(task);
    const errors = frames.filter((frame) => frame.type === 'extension_error').length;
    const exitedCleanly = await stopWorker(spawned, closed);
    const usageMissing = traces.filter((trace) => trace.kind === 'inference' && trace.warnings.includes('usage-missing')).length;
    // Every way a run can be unsound is its own outcome, never a pass.
    if (denied) { outcome = 'invalid'; limitations.push(`The benchmark ${denied}.`); }
    else if (errors) { outcome = 'invalid'; limitations.push(`${errors} Pi extension error(s) during the run.`); }
    else if (last?.stopReason === 'aborted') { outcome = 'aborted'; limitations.push('The turn was aborted.'); }
    else if (!last || last.stopReason === 'error') { outcome = 'fail'; limitations.push('The turn ended on an error.'); }
    else if (traceProblem(traces, provider.requests())) { outcome = 'invalid'; limitations.push(traceProblem(traces, provider.requests())); }
    else if (usageMissing) { outcome = 'invalid'; limitations.push(`Missing data: ${usageMissing} model call(s) reported no usage.`); }
    else if (!exitedCleanly) { outcome = 'invalid'; limitations.push('The worker did not exit cleanly.'); }
    else outcome = grade?.pass === true ? 'pass' : 'fail';
  } catch (error) {
    if (outcome !== 'unsupported') outcome = error?.timeout ? 'timeout' : 'invalid';
    limitations.push(`Run ended early: ${describe(error)}.`);
  } finally {
    let workerStopped = true;
    if (child && closed) {
      await stopWorker(child, closed).catch(() => {});
      workerStopped = child.exitCode !== null || child.signalCode !== null;
    }
    if (provider) {
      provider.server.closeAllConnections();
      await new Promise((resolve) => provider.server.close(() => resolve()));
    }
    let folderRemoved = true;
    if (work) folderRemoved = await rm(work, { recursive: true, force: true, maxRetries: 5 }).then(() => true, () => false);
    outcome = afterCleanup(outcome, { workerStopped, folderRemoved }, limitations);
  }
  await writeFile(path.join(out, traceRef), traceText());
  const result = record();
  inFlight.delete(interrupt);
  return result;
}

/**
 * The grade text a record may carry: the task's own `criterion`, when it is plain words. Anything
 * that could be a path, a value or other fixture content (slashes, colons, quotes, long text) is
 * replaced by a generic label, so a task module cannot route run data into results.
 */
export function recordedCriterion(task) {
  const criterion = task?.criterion;
  return typeof criterion === 'string' && /^[A-Za-z][A-Za-z0-9 .,()_-]{0,119}$/.test(criterion) ? criterion : 'custom criterion';
}

/** A run's metrics: what its traces show, plus the provider's request count and the wall time. */
export function recordMetrics(traces, { providerRequests, wallMs }) {
  return { ...runMetrics(traces), ...categoryMetrics(traces), providerRequests, wallMs };
}

/**
 * The outcome once cleanup has run. A worker still alive after SIGKILL, or a disposable folder
 * left behind, means the run did not clean up safely (H10.5): it is `invalid`, whatever it was.
 */
export function afterCleanup(outcome, { workerStopped, folderRemoved }, limitations) {
  if (!workerStopped) limitations.push('The worker could not be stopped.');
  if (!folderRemoved) limitations.push('Could not remove the run\'s temp folder.');
  return workerStopped && folderRemoved ? outcome : 'invalid';
}

/**
 * Why a run's trace records cannot stand for its model calls, or null when they can: one record
 * per provider request, in the observer's own unbroken sequence from 1, so a lost, repeated or
 * reordered record is caught even when the count happens to match.
 */
export function traceProblem(traces, providerRequests) {
  if (traces.some((trace, index) => trace.sequence !== index + 1)) return 'Observer records are missing, repeated or out of order.';
  if (traces.filter((trace) => trace.kind === 'inference').length !== providerRequests) return 'Observer records do not match the provider requests.';
  return null;
}

/** Every file under `dir`, relative and sorted, with its digest. */
async function hashTree(dir, base = dir) {
  const files = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await hashTree(full, base));
    else if (entry.isFile()) files.push({ file: path.relative(base, full).split(path.sep).join('/'), sha256: sha256(await readFile(full)) });
  }
  return files;
}

async function provenanceFor(out, sdk) {
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  // The benchmark's own output is never part of the code under test, even when --out is inside the checkout.
  const relativeOut = path.relative(root, out);
  const scope = relativeOut && !relativeOut.startsWith('..') && !path.isAbsolute(relativeOut)
    ? ['--', '.', `:(exclude)${relativeOut.split(path.sep).join('/')}`] : [];
  const head = git('rev-parse', 'HEAD');
  const status = git('status', '--porcelain', ...scope);
  const dirty = status.status === 0 ? status.stdout.trim().length > 0 : null;
  // Uncommitted changes are part of the code that ran: they are folded into the commit reference,
  // so resume never mixes runs from different working trees that share a commit.
  let baseCommit = head.status === 0 ? head.stdout.trim() : 'unknown';
  if (dirty) {
    const diff = git('diff', 'HEAD', '--binary', ...scope);
    const untracked = git('ls-files', '--others', '--exclude-standard', '-z', ...scope);
    const extra = [];
    for (const file of (untracked.stdout ?? '').split('\0').filter(Boolean).sort()) {
      extra.push(`${file}:${sha256(await readFile(path.join(root, file)).catch(() => ''))}`);
    }
    baseCommit += `+dirty.${sha256(`${diff.stdout ?? ''}\0${extra.join('\n')}`).slice(0, 16)}`;
  }
  // The SDK under test, by version and content: its built tools carry the built-in tool
  // descriptions, so a changed install changes the tool registry even at the same version.
  const sdkReal = await realpath(sdk).catch(() => sdk);
  const sdkVersion = await readFile(path.join(sdk, 'package.json'), 'utf8').then((text) => JSON.parse(text).version, () => null);
  const sdkFiles = existsSync(path.join(sdk, 'dist')) ? await hashTree(path.join(sdk, 'dist'), sdk) : [];
  // Both lengths reach the context: Pi puts the workspace path and its own documentation paths in its system prompt.
  const environment = { node: process.version, platform: process.platform, arch: process.arch,
    piSdk: typeof sdkVersion === 'string' ? sdkVersion : 'unknown',
    tempRootBytes: Buffer.byteLength(await realpath(tmpdir()), 'utf8'), sdkPathBytes: Buffer.byteLength(sdkReal, 'utf8') };
  // The whole Pi resource tree (extensions, the worker and every module they import) and the SDK's built code.
  const tools = [...await hashTree(path.join(root, 'resources', 'pi'), root),
    { file: 'pi-sdk/dist', sha256: sha256(stable(sdkFiles)) }];
  return {
    baseCommit, worktreeDirty: dirty,
    environment, environmentRef: `sha256:${sha256(stable(environment))}`,
    tools, toolSetRef: `sha256:${sha256(stable(tools))}`,
    route: { provider: PROVIDER, model: MODEL, api: 'openai-completions', endpoint: 'loopback', spend: 'none' },
  };
}

/**
 * A stored run's trace records, re-read through the allowlist parser, or why they cannot be
 * trusted: a missing or unreadable file, a line the parser rejects, or (for a pass) records that
 * no longer stand one-for-one for the run's provider requests.
 */
export async function storedTraces(out, record) {
  const file = path.join(out, record.traceRefs?.[0] ?? '');
  if (!record.traceRefs?.[0] || !existsSync(file)) return { problem: 'its trace file is missing' };
  const traces = [];
  for (const line of (await readFile(file, 'utf8')).split('\n').filter(Boolean)) {
    let parsed = null;
    try { parsed = parseContextTrace(JSON.parse(line)); } catch { /* reported below */ }
    if (!parsed) return { problem: 'its trace file holds a line that is not a valid record' };
    traces.push(parsed);
  }
  // The row's metrics were computed from this trace; recomputing them catches an edited or swapped trace.
  const recomputed = recordMetrics(traces, { providerRequests: record.metrics?.providerRequests, wallMs: record.metrics?.wallMs });
  const mismatch = (record.outcome === 'pass' && traceProblem(traces, record.metrics?.providerRequests)) || stable(recomputed) !== stable(record.metrics);
  return mismatch ? { problem: 'its trace no longer matches its record' } : { traces };
}

/** Rebuild the manifest from what is on disk, so an interrupted run still leaves a consistent folder. */
async function writeManifest(out, provenance, catalog, records) {
  const runs = [];
  for (const record of records) {
    const { traces } = await storedTraces(out, record);
    runs.push({ runId: record.runId, taskId: record.taskId, taskVersion: record.taskVersion, repeatIndex: record.repeatIndex,
      outcome: traces ? record.outcome : 'invalid', behaviourDigest: traces ? behaviourDigest(record, traces) : null });
  }
  // Every task with a run in the folder, not only those selected this time.
  const ids = new Set(records.map((record) => record.taskId));
  const manifest = { schemaVersion: RECORD_SCHEMA, experimentId: 'ctx-m2-baseline', ...provenance,
    tasks: catalog.filter((task) => ids.has(task.id)).map((task) => ({ id: task.id, version: task.version, category: task.category })), runs };
  await writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

/** Pi's own path resolver from the SDK under test, or undefined when the SDK is not the pinned version. */
async function piResolver(sdk) {
  try {
    const pkg = JSON.parse(await readFile(path.join(sdk, 'package.json'), 'utf8'));
    if (pkg.version !== SDK_VERSION) return undefined;
    const { resolveToCwd } = await import(pathToFileURL(path.join(sdk, 'dist', 'core', 'tools', 'path-utils.js')).href);
    return typeof resolveToCwd === 'function' ? resolveToCwd : undefined;
  } catch {
    return undefined;
  }
}

/** Trace files this runner names; anything else in traces/ is not its own and is never removed. */
const TRACE_FILE = /^[a-z0-9-]+-r\d+-[0-9a-f]{6}\.jsonl$/;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  // Another task module replaces the fixed tasks, for tests that must drive a run the shipped tasks never would.
  const tasksModule = options.tasksModule ? path.resolve(options.tasksModule) : path.join(root, 'tests', 'fixtures', 'context-benchmarks', 'tasks.mjs');
  const { TASKS } = await import(pathToFileURL(tasksModule).href);
  const unknown = options.tasks.filter((id) => !TASKS.some((task) => task.id === id));
  if (unknown.length) throw new Error(`unknown task ${unknown.join(', ')}`);
  const tasks = options.tasks.length ? TASKS.filter((task) => options.tasks.includes(task.id)) : TASKS;
  const planned = tasks.flatMap((task) => Array.from({ length: options.repeat }, (_, index) => ({ task: task.id, version: task.version, repeatIndex: index })));
  if (options.dryRun) {
    process.stdout.write(`${JSON.stringify({ dryRun: true, runs: planned, note: 'Nothing was run or written.' }, null, 2)}\n`);
    return;
  }
  const sdk = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
  if (!sdk || !path.isAbsolute(sdk)) throw new Error('Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the absolute Pi 1.8.0 SDK package directory.');
  const out = path.resolve(options.out ?? await mkdtemp(path.join(tmpdir(), 'vocs-context-benchmark-')));
  // A fresh run writes only into an empty folder, so it never mixes with, or overwrites, anything else.
  if (!options.resume && (await readdir(out).catch(() => [])).length) throw new Error(`${out} is not empty; pass --resume or choose an empty folder`);
  await mkdir(path.join(out, 'traces'), { recursive: true });
  const runsFile = path.join(out, 'runs.jsonl');
  const provenance = await provenanceFor(out, sdk);
  // Only a missing ledger means "no runs yet". Any other read failure stops here, before the
  // orphan sweep below could mistake kept traces for leftovers and delete them.
  const ledger = await readFile(runsFile, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return '';
    throw new Error(`could not read ${runsFile} (${describe(error)}); nothing was changed`);
  });
  const existing = ledger.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const traceFiles = await readdir(path.join(out, 'traces'));
  if ((existing.length || traceFiles.length) && !options.resume) throw new Error(`${out} already holds runs; pass --resume or choose an empty folder`);
  // Resume only what the same code, environment and tool set produced; never mix provenance.
  const foreign = existing.filter((record) => record.baseCommit !== provenance.baseCommit || record.environmentRef !== provenance.environmentRef ||
    record.toolSetRef !== provenance.toolSetRef);
  if (foreign.length) throw new Error(`${foreign.length} existing run(s) in ${out} came from another commit, environment or tool set; use a new folder`);
  // A kept run is only as good as its trace: re-check every one before trusting it.
  for (const record of existing) {
    const { problem } = await storedTraces(out, record);
    if (problem) throw new Error(`run ${record.runId} in ${out} cannot be resumed: ${problem}; use a new folder`);
  }
  // A trace written just before an interruption, with no run row, belongs to a run that will be redone.
  const referenced = new Set(existing.flatMap((record) => record.traceRefs ?? []).map((ref) => path.basename(ref)));
  for (const file of traceFiles.filter((name) => !referenced.has(name))) {
    if (!TRACE_FILE.test(file)) throw new Error(`${out} holds traces/${file}, which this benchmark did not write; use a new folder`);
    await rm(path.join(out, 'traces', file));
    process.stderr.write(`[context-benchmark] removed traces/${file} from an interrupted run\n`);
  }
  const resolveTool = await piResolver(sdk);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => cleanUpAndExit(130));
  const done = new Set(existing.map((record) => `${record.taskId}#${record.taskVersion}#${record.repeatIndex}`));
  for (const plan of planned) {
    if (done.has(`${plan.task}#${plan.version}#${plan.repeatIndex}`)) continue;
    const task = tasks.find((entry) => entry.id === plan.task);
    const record = await runOnce(task, plan.repeatIndex, { sdk, out, runsFile, provenance, resolveTool });
    await appendFile(runsFile, JSON.stringify(record) + '\n');
    process.stderr.write(`[context-benchmark] ${record.taskId} #${record.repeatIndex}: ${record.outcome}\n`);
  }
  const records = (await readFile(runsFile, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const manifest = await writeManifest(out, provenance, TASKS, records);
  await writeFile(path.join(out, 'summary.md'), summarize(records));
  const passed = manifest.runs.filter((run) => run.outcome === 'pass').length;
  process.stdout.write(`${JSON.stringify({ out, runs: manifest.runs.length, passed })}\n`);
  if (passed !== manifest.runs.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`[context-benchmark] ${error.message}\n`); process.exitCode = 2; });
}
