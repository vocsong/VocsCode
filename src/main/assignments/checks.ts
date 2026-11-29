/**
 * Runs the repository's checks on one candidate commit and records the result (docs/ASSIGNMENTS.md).
 *
 * Rules it keeps:
 * - It checks exactly one commit: the worktree must have that commit checked out and nothing
 *   uncommitted (untracked files included) before anything runs, and the commit must still be
 *   checked out with no tracked file modified when the run ends. Otherwise every result is BLOCKED.
 * - Commands come only from the policy, never from a model. They run one at a time in a non-login
 *   shell (cmd.exe /d on Windows, /bin/sh elsewhere: no AutoRun or profile scripts), with a scrubbed
 *   environment: system and path variables only, plus the names the policy lists. No API keys or
 *   tokens from the app's own environment reach them.
 * - Each check gets a log (head and tail of its output) next to a version 1 verification record
 *   (docs/VERIFICATION-RECORDS.md) bound to the commit and the policy digest. All of it stays local.
 *
 * No Electron imports.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { CheckResult, CheckRunSummary } from '../../shared/assignments';
import { killTree } from '../harness/spawn';
import type { Logger } from '../log';
import { currentHead, statusPorcelain } from '../mission-mode/git-ops';
import { writeJson, writeText } from '../util/fs';
import { POLICY_PATH, type CheckPolicy, type PolicyCheck } from './policy';

/** System and path variables a build or test needs to start; nothing that carries a credential. */
const BASE_ENV = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME',
  'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM'
];

const MAX_LOG_CHARS = 256 * 1024;
export const RECORD_NAME = 'record.json';

/** The environment a check runs with: the base names and the policy's own, matched case-insensitively. */
export function checkEnv(source: NodeJS.ProcessEnv, extra: readonly string[]): NodeJS.ProcessEnv {
  const allowed = new Set([...BASE_ENV, ...extra].map((name) => name.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function shellFor(command: string): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform === 'win32') {
    // /d skips the registry AutoRun; /s strips the outer quotes and keeps the command's own.
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
  }
  return { file: '/bin/sh', args: ['-c', command], verbatim: false };
}

/** Keeps a bounded head and tail of a long output. */
class Capture {
  private head = '';
  private tail = '';
  private total = 0;
  push(text: string): void {
    this.total += text.length;
    const room = MAX_LOG_CHARS / 2 - this.head.length;
    if (room > 0) this.head += text.slice(0, room);
    this.tail = (this.tail + text.slice(Math.max(room, 0))).slice(-MAX_LOG_CHARS / 2);
  }
  text(): string {
    if (this.total <= this.head.length + this.tail.length) return this.head + this.tail;
    return `${this.head}\n[${this.total - this.head.length - this.tail.length} characters omitted]\n${this.tail}`;
  }
}

export interface CheckRunOptions {
  runId: string;
  /** The mission's worktree. */
  cwd: string;
  /** The commit to check: the worktree must have exactly this checked out. */
  sha: string;
  policy: CheckPolicy;
  policyDigest: string;
  /** Where this run's logs and record go (created). */
  dir: string;
  /** The record's task id, e.g. `mission:<id>`. */
  task: string;
  log: Logger;
  signal?: AbortSignal;
  /** Test seam: the length of a policy "minute". */
  minuteMs?: number;
  /** Test seam: the environment the scrubbed one is taken from. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface CheckRunOutcome {
  summary: CheckRunSummary;
  /** The run's record file. */
  recordFile: string;
}

const blockedAll = (checks: readonly PolicyCheck[], reason: string): CheckResult[] => checks.map((c) => ({ id: c.id, required: c.required, status: 'BLOCKED', reason }));

/**
 * `pass`: every required check passed (optional ones never gate). `blocked`: a required check could
 * not run or its result was discarded. `fail`: otherwise.
 */
export function runOutcome(results: readonly CheckResult[]): CheckRunSummary['outcome'] {
  const required = results.filter((r) => r.required);
  if (required.some((r) => r.status === 'BLOCKED' || r.status === 'NOT RUN')) return 'blocked';
  return required.every((r) => r.status === 'PASS') ? 'pass' : 'fail';
}

export async function runPolicyChecks(opts: CheckRunOptions): Promise<CheckRunOutcome> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  await fs.mkdir(opts.dir, { recursive: true });

  const before = await verifyCandidate(opts.cwd, opts.sha, 'before');
  let results: CheckResult[];
  if (before) {
    results = blockedAll(opts.policy.checks, before);
  } else {
    results = [];
    const env = checkEnv(opts.env ?? process.env, opts.policy.env);
    for (const check of opts.policy.checks) {
      if (opts.signal?.aborted) {
        results.push({ id: check.id, required: check.required, status: 'NOT RUN', reason: 'the run was stopped' });
        continue;
      }
      results.push(await runOne(check, opts, env));
    }
    const after = await verifyCandidate(opts.cwd, opts.sha, 'after');
    if (after) results = results.map((r) => (r.status === 'NOT RUN' ? r : { ...r, status: 'BLOCKED', reason: after }));
  }

  const summary: CheckRunSummary = { runId: opts.runId, sha: opts.sha, policyDigest: opts.policyDigest, startedAt, finishedAt: now(), outcome: runOutcome(results), results };
  const recordFile = path.join(opts.dir, RECORD_NAME);
  await writeJson(recordFile, verificationRecord(opts, results));
  return { summary, recordFile };
}

/** Null when the worktree has exactly `sha` checked out and nothing that would change what runs. */
async function verifyCandidate(cwd: string, sha: string, when: 'before' | 'after'): Promise<string | null> {
  const head = await currentHead(cwd);
  if (!head.ok) return head.error;
  if (head.sha !== sha) return when === 'before' ? `the worktree is at ${head.sha.slice(0, 9)}, not the candidate ${sha.slice(0, 9)}` : 'the worktree moved to another commit during the run; the results were discarded';
  const status = await statusPorcelain(cwd);
  if (!status.ok) return status.error;
  if (when === 'before' && !status.clean) {
    return `the worktree has uncommitted changes (${status.entries.slice(0, 10).map((e) => e.path).join(', ')})`;
  }
  // A check may leave untracked output behind (a report, a cache); changing a tracked file is not that.
  const modified = status.entries.filter((e) => e.code !== '??');
  if (when === 'after' && modified.length) {
    return `tracked files changed during the run (${modified.slice(0, 10).map((e) => e.path).join(', ')}); the results were discarded`;
  }
  return null;
}

async function runOne(check: PolicyCheck, opts: CheckRunOptions, env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const started = Date.now();
  const limitMs = check.timeoutMinutes * (opts.minuteMs ?? 60_000);
  const sh = shellFor(check.run);
  const capture = new Capture();
  const outcome = await new Promise<{ code: number | null; reason?: string; error?: string }>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(sh.file, sh.args, { cwd: opts.cwd, env, windowsHide: true, windowsVerbatimArguments: sh.verbatim, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    let reason: string | undefined;
    let killing: Promise<void> | undefined;
    const stop = (why: string) => {
      if (killing) return;
      reason = why;
      killing = terminate(child);
    };
    const timer = setTimeout(() => stop(`timed out after ${check.timeoutMinutes} min`), limitMs);
    const onAbort = () => stop('the run was stopped');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8');
      stream?.on('data', (chunk: Buffer) => capture.push(decoder.write(chunk)));
      stream?.on('end', () => capture.push(decoder.end()));
    }
    let settled = false;
    const finish = async (code: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      await killing;
      resolve({ code, ...(reason ? { reason } : {}), ...(error ? { error } : {}) });
    };
    child.on('error', (e) => void finish(null, e.message));
    child.on('close', (code) => void finish(code));
  });
  const durationMs = Date.now() - started;
  const header = `$ ${check.run}\n# cwd: ${opts.cwd}\n# commit: ${opts.sha}\n`;
  const footer = `\n# exit: ${outcome.code ?? 'none'}${outcome.reason ? ` (${outcome.reason})` : ''}${outcome.error ? ` (could not start: ${outcome.error})` : ''}; ${durationMs} ms\n`;
  try {
    await writeText(path.join(opts.dir, `${check.id}.log`), header + capture.text() + footer);
  } catch (e) {
    opts.log('warn', `checks: could not write the ${check.id} log: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (outcome.error) return { id: check.id, required: check.required, status: 'BLOCKED', durationMs, exitCode: null, reason: `could not start: ${outcome.error}` };
  if (outcome.reason === 'the run was stopped') return { id: check.id, required: check.required, status: 'NOT RUN', durationMs, exitCode: outcome.code, reason: outcome.reason };
  return {
    id: check.id,
    required: check.required,
    status: outcome.code === 0 && !outcome.reason ? 'PASS' : 'FAIL',
    durationMs,
    exitCode: outcome.code,
    ...(outcome.reason ? { reason: outcome.reason } : {})
  };
}

async function terminate(child: ChildProcess): Promise<void> {
  if (process.platform === 'win32') return killTree(child);
  if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The material inputs every entry is bound to: the candidate commit and the policy file. */
export function runInputs(sha: string, policyDigest: string): { id: string; sha256: string }[] {
  return [
    { id: 'value:candidate', sha256: sha256(sha) },
    { id: 'value:policy', sha256: sha256(policyDigest) }
  ];
}

function verificationRecord(opts: CheckRunOptions, results: CheckResult[]): unknown {
  const byId = new Map(results.map((r) => [r.id, r]));
  return {
    version: 1,
    task: opts.task,
    decisions: [`Checks from ${POLICY_PATH} (sha256 ${opts.policyDigest.slice(0, 12)}), run by the app on ${opts.sha}.`],
    holds: [],
    next: [],
    entries: opts.policy.checks.map((check) => {
      const r = byId.get(check.id)!;
      return {
        criterion: check.id,
        required: check.required,
        check: check.run,
        inputs: runInputs(opts.sha, opts.policyDigest),
        status: r.status,
        evidenceRefs: r.status === 'PASS' || r.status === 'FAIL' ? [`${check.id}.log`] : []
      };
    })
  };
}

/** One line per check for the Lead and the PR: `typecheck PASS (1m 4s)`. */
export function describeResults(summary: CheckRunSummary): string[] {
  return summary.results.map((r) => {
    const time = r.durationMs !== undefined ? ` (${formatDuration(r.durationMs)})` : '';
    const why = r.reason ? `: ${r.reason}` : r.status === 'FAIL' && r.exitCode !== undefined ? `: exit ${r.exitCode ?? 'none'}` : '';
    return `${r.id}${r.required ? '' : ' (optional)'} ${r.status}${time}${why}`;
  });
}

/** What the Lead is told after a run: a line per check, the end of each failing log, where the logs are. */
export async function checksMessage(summary: CheckRunSummary, dir: string): Promise<string> {
  const verdict = summary.outcome === 'pass' ? 'passed' : summary.outcome === 'fail' ? 'failed' : 'could not be completed';
  const lines = [`The repository checks on ${summary.sha.slice(0, 9)} ${verdict}:`, ...describeResults(summary).map((l) => `- ${l}`)];
  for (const r of summary.results.filter((x) => x.status === 'FAIL').slice(0, 3)) {
    const tail = await logTail(path.join(dir, `${r.id}.log`));
    if (tail) lines.push('', `End of the ${r.id} output:`, '```', tail, '```');
  }
  lines.push('', `Logs: ${dir}`);
  return lines.join('\n');
}

async function logTail(file: string): Promise<string> {
  try {
    const text = await fs.readFile(file, 'utf8');
    return text.trimEnd().split('\n').slice(-40).join('\n').slice(-3_000);
  } catch {
    return '';
  }
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
