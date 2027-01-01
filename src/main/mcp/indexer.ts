/**
 * Passive GitNexus indexing.
 *
 * Lifecycle hooks enqueue work and return immediately. Runs are serialized because GitNexus writes
 * one global registry, while duplicate hooks for the same checkout are coalesced. An analysis can
 * load every core and take gigabytes, so passive ones run at low priority, after a quiet period, and
 * once per commit. They refresh the project's own checkout only: a session's tools are pinned to that
 * index (`VOCS_GITNEXUS_PRIMARY`), also when it works in a worktree. The analysis is
 * also forbidden from editing AGENTS.md / CLAUDE.md, so freshness cannot rewrite the instructions
 * that govern a live session.
 */
import path from 'node:path';
import { runCapture, type CaptureResult } from '../runtime';

const QUIET_MS = 60_000;
/** Steady activity may put a run off no longer than this. */
const MAX_QUIET_MS = 10 * 60_000;
const MANUAL_TIMEOUT_MS = 120_000;
/** A full index of a large repository takes over two minutes at low priority, and a killed one is wasted. */
const PASSIVE_TIMEOUT_MS = 10 * 60_000;
/** How much of a failed run's output is logged; the error is at its end. */
const LOGGED_OUTPUT = 600;

export type GitnexusIndexReason = 'session-start' | 'commit' | 'pull-request' | 'merge' | 'manual';

export interface GitnexusIndexRequest {
  cwd: string;
  /** Settings are keyed by the main checkout even when cwd is a session worktree. */
  projectRoot: string;
  reason: GitnexusIndexReason;
}

export interface GitnexusIndexResult {
  ok: boolean;
  output?: string;
  error?: string;
  /** Internal/passive result: no process was needed. */
  skipped?: boolean;
}

interface QuietWait {
  reasons: Set<GitnexusIndexReason>;
  since: number;
  timer: NodeJS.Timeout;
}

interface PendingRun {
  request: GitnexusIndexRequest;
  reasons: Set<GitnexusIndexReason>;
  waiters: Array<(result: GitnexusIndexResult) => void>;
}

export interface GitnexusIndexerOptions {
  /** Resolved `gitnexus`/`gitnexus.cmd`, or npx when no install exists. */
  command?: string | null;
  /** Empty for gitnexus; `['-y', 'gitnexus@latest']` for npx. */
  baseArgs?: string[];
  /** Lazy command resolver so startup never performs synchronous PATH scans before indexing runs. */
  resolve?: () => { command: string | null; baseArgs: string[] };
  /** Passive work respects the app-wide and per-project built-in switches. */
  enabled?: (projectRoot: string) => boolean;
  /**
   * The index a checkout has and the commit it was made from; null without one. Passive hooks refresh
   * existing indexes only: the first index remains an explicit user action.
   */
  indexed?: (checkout: string) => Promise<{ commit?: string } | null>;
  /** The commit a checkout is on; null when it is gone or has none. */
  head: (checkout: string) => Promise<string | null>;
  run?: (command: string, args: string[], opts: { cwd: string; timeoutMs: number; lowPriority: boolean; signal?: AbortSignal }) => Promise<CaptureResult>;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  quietMs?: number;
}

function keyFor(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export class GitnexusIndexer {
  private readonly pending = new Map<string, PendingRun>();
  private readonly quiet = new Map<string, QuietWait>();
  /** The commit each checkout was last analyzed at, whatever came of it. */
  private readonly attempted = new Map<string, string>();
  private draining = false;
  /** Stops the passive run that is going on, if one is. */
  private passiveRun: AbortController | null = null;

  constructor(private readonly opts: GitnexusIndexerOptions) {}

  /** Queue a best-effort refresh without delaying the lifecycle event that requested it. */
  schedule(request: GitnexusIndexRequest): void {
    const cwd = path.resolve(request.projectRoot || request.cwd);
    const key = keyFor(cwd);
    const waiting = this.quiet.get(key);
    clearTimeout(waiting?.timer);
    const reasons = (waiting?.reasons ?? new Set<GitnexusIndexReason>()).add(request.reason);
    const since = waiting?.since ?? Date.now();
    const delay = Math.max(0, Math.min(this.opts.quietMs ?? QUIET_MS, since + MAX_QUIET_MS - Date.now()));
    const timer = setTimeout(() => {
      this.quiet.delete(key);
      for (const reason of reasons) void this.enqueue({ ...request, cwd, reason });
    }, delay);
    timer.unref?.();
    this.quiet.set(key, { reasons, since, timer });
  }

  /** Run through the same serialized queue, but report the outcome to the manual Re-index action. */
  index(request: GitnexusIndexRequest): Promise<GitnexusIndexResult> {
    return this.enqueue(request);
  }

  private enqueue(request: GitnexusIndexRequest): Promise<GitnexusIndexResult> {
    const cwd = path.resolve(request.cwd);
    const key = keyFor(cwd);
    return new Promise((resolve) => {
      const existing = this.pending.get(key);
      if (existing) {
        existing.reasons.add(request.reason);
        existing.waiters.push(resolve);
      } else {
        this.pending.set(key, { request: { ...request, cwd }, reasons: new Set([request.reason]), waiters: [resolve] });
      }
      // Somebody is waiting for this one; a passive run can start over later.
      if (request.reason === 'manual') this.passiveRun?.abort();
      if (!this.draining) {
        this.draining = true;
        queueMicrotask(() => void this.drain());
      }
    });
  }

  private async drain(): Promise<void> {
    while (this.pending.size) {
      const jobs = [...this.pending];
      // Somebody is waiting for a manual one.
      const [key, job] = jobs.find(([, { reasons }]) => reasons.has('manual')) ?? (jobs[0] as [string, PendingRun]);
      this.pending.delete(key);
      const result = await this.execute(job.request, [...job.reasons]);
      this.passiveRun = null;
      for (const resolve of job.waiters) resolve(result);
    }
    this.draining = false;
    // A hook can enqueue between the empty check and clearing the flag.
    if (this.pending.size) {
      this.draining = true;
      queueMicrotask(() => void this.drain());
    }
  }

  /** Why a passive run has nothing to do; undefined when it does. */
  private async passiveSkip(request: GitnexusIndexRequest, head: string | null): Promise<string | undefined> {
    if (this.opts.enabled && !this.opts.enabled(request.projectRoot)) return 'built-in disabled';
    if (!head) return 'the checkout is gone or has no commit';
    if (this.attempted.get(keyFor(request.cwd)) === head) return 'this commit was analyzed before';
    if (!this.opts.indexed) return undefined;
    const index = await this.opts.indexed(request.cwd);
    if (!index) return 'no index yet';
    return index.commit === head ? 'the index is up to date' : undefined;
  }

  /** Starts a passive run over later, because somebody asked for a manual one. */
  private putOff(request: GitnexusIndexRequest, reasons: GitnexusIndexReason[]): GitnexusIndexResult {
    this.opts.log?.('debug', `gitnexus index put off (${reasons.join(', ')}) in ${request.cwd}: a manual one was asked for`);
    this.attempted.delete(keyFor(request.cwd));
    for (const reason of reasons) this.schedule({ ...request, reason });
    return { ok: true, skipped: true };
  }

  private async execute(request: GitnexusIndexRequest, reasons: GitnexusIndexReason[]): Promise<GitnexusIndexResult> {
    const label = reasons.join(', ');
    const passive = !reasons.includes('manual');
    const stop = passive ? new AbortController() : null;
    this.passiveRun = stop;
    const head = await this.opts.head(request.cwd);
    const skip = passive ? await this.passiveSkip(request, head) : undefined;
    if (skip) {
      this.opts.log?.('debug', `gitnexus index skipped (${label}) in ${request.cwd}: ${skip}`);
      return { ok: true, skipped: true };
    }
    if (stop?.signal.aborted) return this.putOff(request, reasons);
    const resolved = this.opts.resolve?.();
    const command = resolved ? resolved.command : (this.opts.command ?? null);
    const baseArgs = resolved ? resolved.baseArgs : (this.opts.baseArgs ?? []);
    if (!command) return { ok: false, error: 'GitNexus is not available. Install gitnexus or npx, then try again.' };
    if (head) this.attempted.set(keyFor(request.cwd), head);
    this.opts.log?.('debug', `gitnexus index started (${label}) in ${request.cwd}`);
    const startedAt = performance.now();
    const took = () => `after ${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
    let result: CaptureResult;
    try {
      result = await (this.opts.run ?? runCapture)(
        command,
        [...baseArgs, 'analyze', '--skip-agents-md'],
        { cwd: request.cwd, timeoutMs: passive ? PASSIVE_TIMEOUT_MS : MANUAL_TIMEOUT_MS, lowPriority: passive, ...(stop ? { signal: stop.signal } : {}) }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.opts.log?.('warn', `gitnexus index failed (${label}) ${took()} in ${request.cwd}: ${message}`);
      return { ok: false, error: message };
    }
    if (stop?.signal.aborted && result.code !== 0) return this.putOff(request, reasons);
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    if (result.code !== 0) {
      const error = output || `GitNexus indexing failed${result.timedOut ? ' (timed out)' : ''}.`;
      this.opts.log?.('warn', `gitnexus index ${result.timedOut ? 'timed out' : 'failed'} (${label}) ${took()} in ${request.cwd}: ${error.slice(-LOGGED_OUTPUT)}`);
      return { ok: false, error };
    }
    this.opts.log?.('info', `gitnexus index updated (${label}) ${took()} in ${request.cwd}`);
    return { ok: true, output };
  }
}
