/**
 * Main-process supervisor for the single shared Node `worker_threads` SQLite worker.
 *
 * Responsibilities:
 *   - Spawns `out/main/sqlite-worker.js` in built/packaged Electron (and runs `src/main/sqlite/worker.ts`
 *     via Node 22 native type-stripping + `registerHooks` when invoked directly from TypeScript in Vitest).
 *   - Schedules requests across three priority lanes (`interactive` > `write` > `background`) with
 *     single-request worker dispatch so heavy background FTS backfill never starves interactive queries
 *     or memory writes.
 *   - Automatically restarts the worker on unexpected crash/exit up to `maxRestarts` (default 3) with
 *     exponential backoff, marking the host degraded once the restart budget is exhausted.
 *   - Provides a drained shutdown barrier (`close(deadlineMs?)`) that drops queued background work,
 *     drains in-flight/queued foreground requests within the deadline, checkpoints/closes DB handles,
 *     and terminates the worker cleanly.
 *   - Emits structured `subsystem: 'sqlite'` diagnostics events (init, slow query >= 50ms, crash/restart,
 *     shutdown drain) via `DiagnosticsLogger`.
 *
 * No Electron imports.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { DiagnosticsLogger } from '../diagnostics';
import { describeError, type Logger } from '../log';
import {
  SqliteWorkerError,
  isWorkerReadyMessage,
  isWorkerResponseMessage,
  type SqliteErrorCode,
  type SqliteOp,
  type SqliteOpMap,
  type SqlitePriority,
  type SqliteRequest,
  type SqliteResponse,
  type SqliteWorkerData
} from './protocol';

const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_RESTART_BACKOFF_MS = 150;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_DEADLINE_MS = 4_000;
const SLOW_QUERY_MS = 50;
const WARN_QUERY_MS = 1_000;

/**
 * Bootstrapper used only when running directly from unbuilt `.ts` source (Vitest / plain Node).
 * Registers a tiny extensionless-`.ts` resolve hook via Node 22's built-in `module.registerHooks`
 * and imports `src/main/sqlite/worker.ts` using native type stripping. Zero runtime dependencies.
 */
const TS_WORKER_BOOTSTRAP = `
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workerData } from 'node:worker_threads';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL && context.parentURL.startsWith('file:')) {
      const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      if (existsSync(base + '.ts')) return nextResolve(pathToFileURL(base + '.ts').href, context);
      if (existsSync(path.join(base, 'index.ts'))) return nextResolve(pathToFileURL(path.join(base, 'index.ts')).href, context);
    }
    return nextResolve(specifier, context);
  }
});

await import(workerData.entryUrl);
`;

export type SqliteHostState = 'idle' | 'starting' | 'ready' | 'restarting' | 'degraded' | 'closing' | 'closed';

export interface SqliteWorkerHostOptions {
  log?: Logger;
  diagnostics?: Pick<DiagnosticsLogger, 'emit'>;
  /** Override the worker script path (primarily for tests and benchmarks). */
  workerPath?: string;
  /** Override worker creation (primarily for tests). */
  createWorker?: (workerData: SqliteWorkerData) => Worker;
  /** Maximum automatic restarts after unexpected worker crashes. Defaults to 3. */
  maxRestarts?: number;
  /** Initial exponential backoff delay in ms (doubles each retry). Defaults to 150ms. */
  restartBackoffBaseMs?: number;
  /** Per-request timeout in ms before terminating a hung worker. Defaults to 30000ms. */
  requestTimeoutMs?: number;
  /** Force `node:sqlite` unavailable inside the worker (for deterministic tests). */
  simulateUnavailable?: boolean;
}

interface PendingTask {
  id: number;
  op: SqliteOp;
  priority: SqlitePriority;
  params: SqliteOpMap[SqliteOp]['params'];
  enqueuedAt: number;
  startedAt: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface ResolvedWorkerTarget {
  mode: 'file' | 'ts-eval';
  target: string;
}

function resolveDefaultWorkerTarget(): ResolvedWorkerTarget {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const builtSibling = path.join(here, 'sqlite-worker.js');
  if (existsSync(builtSibling)) {
    return { mode: 'file', target: builtSibling };
  }
  const tsSibling = path.join(here, 'worker.ts');
  if (existsSync(tsSibling)) {
    return { mode: 'ts-eval', target: pathToFileURL(tsSibling).href };
  }
  // Fallback: out/main/sqlite-worker.js relative to repo root if host was bundled elsewhere.
  const outBuilt = path.resolve(here, '..', '..', '..', 'out', 'main', 'sqlite-worker.js');
  if (existsSync(outBuilt)) {
    return { mode: 'file', target: outBuilt };
  }
  return { mode: 'file', target: builtSibling };
}

export class SqliteWorkerHost {
  private readonly log: Logger;
  private readonly diagnostics?: Pick<DiagnosticsLogger, 'emit'>;
  private readonly workerPath?: string;
  private readonly createWorker?: (workerData: SqliteWorkerData) => Worker;
  private readonly maxRestarts: number;
  private readonly restartBackoffBaseMs: number;
  private readonly requestTimeoutMs: number;
  private readonly simulateUnavailable: boolean;

  private hostState: SqliteHostState = 'idle';
  private worker: Worker | null = null;
  private workerStartMs = 0;
  private sqliteAvailable: boolean | null = null;
  private restartCount = 0;
  private nextRequestId = 1;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRequest: PendingTask | null = null;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private closePromise: Promise<void> | null = null;
  private drainWaiters: Array<() => void> = [];
  private readyWaiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];

  private readonly queues: Record<SqlitePriority, PendingTask[]> = {
    interactive: [],
    write: [],
    background: []
  };

  constructor(options: SqliteWorkerHostOptions = {}) {
    this.log = options.log ?? (() => undefined);
    this.diagnostics = options.diagnostics;
    this.workerPath = options.workerPath;
    this.createWorker = options.createWorker;
    this.maxRestarts = Math.max(0, Math.floor(options.maxRestarts ?? DEFAULT_MAX_RESTARTS));
    this.restartBackoffBaseMs = Math.max(1, Math.floor(options.restartBackoffBaseMs ?? DEFAULT_RESTART_BACKOFF_MS));
    this.requestTimeoutMs = Math.max(50, Math.floor(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    this.simulateUnavailable = options.simulateUnavailable === true;
  }

  get state(): SqliteHostState {
    return this.hostState;
  }

  get degraded(): boolean {
    return this.hostState === 'degraded';
  }

  get restarts(): number {
    return this.restartCount;
  }

  get isSqliteAvailable(): boolean {
    return this.sqliteAvailable === true && this.hostState !== 'degraded' && this.hostState !== 'closed';
  }

  /** Spawns the worker if idle and resolves once the worker reports ready. */
  async ensureStarted(): Promise<void> {
    if (this.hostState === 'ready') return;
    if (this.hostState === 'degraded') {
      throw new SqliteWorkerError('WORKER_CRASHED', 'SQLite worker is degraded after exhausting restart attempts.');
    }
    if (this.hostState === 'closing' || this.hostState === 'closed') {
      throw new SqliteWorkerError('SHUTDOWN', 'SQLite worker is shut down.');
    }
    if (this.hostState === 'idle') {
      this.spawnWorker();
    }
    if ((this.hostState as SqliteHostState) === 'degraded') {
      throw new SqliteWorkerError('WORKER_CRASHED', 'SQLite worker is degraded after exhausting restart attempts.');
    }
    await new Promise<void>((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject });
    });
  }

  /** Enqueues a typed RPC operation on the specified priority lane (`interactive` > `write` > `background`). */
  call<K extends SqliteOp>(
    op: K,
    params: SqliteOpMap[K]['params'],
    priority: SqlitePriority = 'interactive'
  ): Promise<SqliteOpMap[K]['result']> {
    if (this.hostState === 'closing' || this.hostState === 'closed') {
      return Promise.reject(new SqliteWorkerError('SHUTDOWN', `SQLite worker rejected ${op}: shutting down.`));
    }
    if (this.hostState === 'degraded') {
      return Promise.reject(new SqliteWorkerError('WORKER_CRASHED', `SQLite worker rejected ${op}: worker is degraded.`));
    }

    if (this.hostState === 'idle') {
      this.spawnWorker();
    }

    return new Promise<SqliteOpMap[K]['result']>((resolve, reject) => {
      const task: PendingTask = {
        id: this.nextRequestId++,
        op,
        priority,
        params,
        enqueuedAt: performance.now(),
        startedAt: 0,
        resolve: resolve as (value: unknown) => void,
        reject
      };
      this.queues[priority].push(task);
      this.pump();
    });
  }

  /**
   * Drained shutdown barrier:
   * 1. Immediately stops accepting new work and rejects queued `background` tasks with `SHUTDOWN`.
   * 2. Drains the active request and any already-queued `interactive`/`write` tasks within `deadlineMs`.
   * 3. Sends `close` to the worker so it checkpoints WAL and closes every DB handle cleanly.
   * 4. Terminates the worker thread and emits `sqlite.shutdown` diagnostics.
   */
  close(deadlineMs = DEFAULT_CLOSE_DEADLINE_MS): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.runClose(Math.max(50, Math.floor(deadlineMs)));
    return this.closePromise;
  }

  private async runClose(deadlineMs: number): Promise<void> {
    const t0 = performance.now();
    const deadline = Date.now() + deadlineMs;
    if (this.hostState === 'closed') return;

    const wasNeverStarted = this.hostState === 'idle' && !this.worker;
    this.hostState = 'closing';

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    // Drop all queued background tasks immediately so backfill never delays quit.
    const droppedBackground = this.queues.background.length;
    this.rejectQueue('background', new SqliteWorkerError('SHUTDOWN', 'SQLite worker is shutting down.'));

    if (wasNeverStarted) {
      this.rejectReadyWaiters(new SqliteWorkerError('SHUTDOWN', 'SQLite worker is shutting down.'));
      this.hostState = 'closed';
      return;
    }

    let drained = 0;
    let timedOut = false;

    const hasForegroundWork = (): boolean =>
      this.activeRequest !== null || this.queues.interactive.length > 0 || this.queues.write.length > 0;

    // If the worker was mid-restart (no live worker), foreground tasks cannot drain; fail them cleanly.
    if (!this.worker) {
      this.rejectQueue('interactive', new SqliteWorkerError('SHUTDOWN', 'SQLite worker is shutting down.'));
      this.rejectQueue('write', new SqliteWorkerError('SHUTDOWN', 'SQLite worker is shutting down.'));
      this.rejectReadyWaiters(new SqliteWorkerError('SHUTDOWN', 'SQLite worker is shutting down.'));
      this.hostState = 'closed';
      this.diagnostics?.emit({
        level: 'info',
        subsystem: 'sqlite',
        event: 'sqlite.shutdown',
        durationMs: Math.round(performance.now() - t0),
        ok: true,
        meta: { droppedBackground, drained, timedOut: false }
      });
      return;
    }

    // Keep draining already-queued foreground work until empty or deadline expires.
    const initialForeground =
      (this.activeRequest ? 1 : 0) + this.queues.interactive.length + this.queues.write.length;
    if (hasForegroundWork()) {
      const remaining = Math.max(0, deadline - Date.now());
      if (remaining > 0) {
        const drainedInTime = await this.waitForDrain(remaining);
        if (!drainedInTime) timedOut = true;
      } else {
        timedOut = true;
      }
    }
    const stillPending =
      (this.activeRequest ? 1 : 0) + this.queues.interactive.length + this.queues.write.length;
    drained = Math.max(0, initialForeground - stillPending);

    // Send final `close` RPC to checkpoint WAL and close DB handles if time remains and worker is alive.
    if (!timedOut && this.worker && this.activeRequest === null) {
      const closeRemaining = Math.max(100, deadline - Date.now());
      try {
        await this.sendCloseRpc(closeRemaining);
      } catch {
        timedOut = true;
      }
    }

    // Fail any remaining requests that could not finish before the deadline.
    const shutdownErr = new SqliteWorkerError('SHUTDOWN', 'SQLite worker shut down before request completed.');
    this.failActiveRequest(shutdownErr);
    this.rejectQueue('interactive', shutdownErr);
    this.rejectQueue('write', shutdownErr);
    this.rejectReadyWaiters(shutdownErr);

    const w = this.worker;
    this.worker = null;
    this.hostState = 'closed';
    if (w) {
      try {
        await w.terminate();
      } catch (error) {
        this.log('debug', `sqlite worker terminate during close: ${describeError(error)}`);
      }
    }

    const durationMs = Math.round(performance.now() - t0);
    this.diagnostics?.emit({
      level: timedOut ? 'warn' : 'info',
      subsystem: 'sqlite',
      event: 'sqlite.shutdown',
      durationMs,
      ok: !timedOut,
      meta: { droppedBackground, drained, timedOut }
    });
  }

  private waitForDrain(timeoutMs: number): Promise<boolean> {
    if (this.activeRequest === null && this.queues.interactive.length === 0 && this.queues.write.length === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);
      this.drainWaiters.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private notifyDrainWaitersIfEmpty(): void {
    if (this.activeRequest !== null || this.queues.interactive.length > 0 || this.queues.write.length > 0) {
      return;
    }
    const waiters = this.drainWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  private sendCloseRpc(timeoutMs: number): Promise<void> {
    const w = this.worker;
    if (!w) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const id = this.nextRequestId++;
      const task: PendingTask = {
        id,
        op: 'close',
        priority: 'write',
        params: {},
        enqueuedAt: performance.now(),
        startedAt: performance.now(),
        resolve: () => resolve(),
        reject
      };
      this.activeRequest = task;
      this.activeTimer = setTimeout(() => {
        if (this.activeRequest === task) {
          this.activeRequest = null;
          this.activeTimer = null;
          reject(new SqliteWorkerError('WORKER_TIMEOUT', 'SQLite worker close timed out.'));
        }
      }, timeoutMs);
      const req: SqliteRequest<'close'> = { id, op: 'close', priority: 'write', params: {} };
      try {
        w.postMessage(req);
      } catch (error) {
        if (this.activeTimer) {
          clearTimeout(this.activeTimer);
          this.activeTimer = null;
        }
        this.activeRequest = null;
        reject(error instanceof Error ? error : new Error(describeError(error)));
      }
    });
  }

  private spawnWorker(): void {
    this.hostState = 'starting';
    this.workerStartMs = performance.now();
    const data: SqliteWorkerData = {
      ...(this.simulateUnavailable ? { simulateUnavailable: true } : {})
    };

    let w: Worker;
    try {
      if (this.createWorker) {
        w = this.createWorker(data);
      } else if (this.workerPath) {
        if (this.workerPath.endsWith('.ts')) {
          w = new Worker(TS_WORKER_BOOTSTRAP, {
            eval: true,
            workerData: { ...data, entryUrl: pathToFileURL(this.workerPath).href }
          });
        } else {
          w = new Worker(this.workerPath, { workerData: data });
        }
      } else {
        const resolved = resolveDefaultWorkerTarget();
        if (resolved.mode === 'ts-eval') {
          w = new Worker(TS_WORKER_BOOTSTRAP, {
            eval: true,
            workerData: { ...data, entryUrl: resolved.target }
          });
        } else {
          w = new Worker(resolved.target, { workerData: data });
        }
      }
    } catch (error) {
      this.handleWorkerCrash(null, error);
      return;
    }

    this.worker = w;
    w.on('message', (message: unknown) => this.onWorkerMessage(w, message));
    w.on('error', (error: Error) => this.onWorkerError(w, error));
    w.on('exit', (exitCode: number) => this.onWorkerExit(w, exitCode));
  }

  private onWorkerMessage(source: Worker, message: unknown): void {
    if (this.worker !== source) return;
    if (isWorkerReadyMessage(message)) {
      this.sqliteAvailable = message.sqliteAvailable;
      if (this.hostState === 'starting') {
        this.hostState = 'ready';
      }
      const startupMs = Math.round(performance.now() - this.workerStartMs);
      this.diagnostics?.emit({
        level: 'info',
        subsystem: 'sqlite',
        event: 'sqlite.worker_ready',
        durationMs: startupMs,
        ok: true,
        meta: { sqliteAvailable: message.sqliteAvailable, restartCount: this.restartCount }
      });
      const waiters = this.readyWaiters.splice(0);
      for (const waiter of waiters) waiter.resolve();
      this.pump();
      return;
    }

    if (isWorkerResponseMessage(message)) {
      this.onWorkerResponse(message);
    }
  }

  private onWorkerResponse(res: SqliteResponse): void {
    const task = this.activeRequest;
    if (!task || task.id !== res.id) return;
    this.activeRequest = null;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }

    const totalMs = Math.max(0, Math.round(performance.now() - task.enqueuedAt));
    const queueWaitMs = Math.max(0, Math.round(task.startedAt - task.enqueuedAt));
    const workerMs = Math.max(0, Math.round(res.durationMs));

    if (res.ok) {
      this.emitOpTelemetry(task, totalMs, queueWaitMs, workerMs, true);
      task.resolve(res.result);
    } else {
      const err = new SqliteWorkerError(res.code, res.message);
      this.emitOpTelemetry(task, totalMs, queueWaitMs, workerMs, false, res.code);
      task.reject(err);
    }

    if (this.hostState === 'closing') {
      if (this.queues.interactive.length > 0 || this.queues.write.length > 0) {
        this.pump();
      } else {
        this.notifyDrainWaitersIfEmpty();
      }
    } else {
      this.pump();
    }
  }

  private emitOpTelemetry(
    task: PendingTask,
    totalMs: number,
    queueWaitMs: number,
    workerMs: number,
    ok: boolean,
    errorCode?: SqliteErrorCode
  ): void {
    if (!this.diagnostics) return;
    if (task.op === 'search.open' || task.op === 'memory.open' || task.op === 'analytics.open') {
      this.diagnostics.emit({
        level: ok ? 'info' : 'warn',
        subsystem: 'sqlite',
        event: 'sqlite.init',
        durationMs: totalMs,
        ok,
        meta: {
          store: task.op === 'search.open' ? 'search' : task.op === 'memory.open' ? 'memory' : 'analytics',
          workerMs,
          queueWaitMs,
          ...(errorCode ? { code: errorCode } : {})
        }
      });
      return;
    }
    if (!ok && errorCode && errorCode !== 'SQLITE_ERROR') {
      this.diagnostics.emit({
        level: 'warn',
        subsystem: 'sqlite',
        event: 'sqlite.op_error',
        durationMs: totalMs,
        ok: false,
        meta: { op: task.op, priority: task.priority, code: errorCode, workerMs, queueWaitMs }
      });
      return;
    }
    if (totalMs >= SLOW_QUERY_MS || workerMs >= SLOW_QUERY_MS) {
      this.diagnostics.emit({
        level: totalMs >= WARN_QUERY_MS ? 'warn' : 'info',
        subsystem: 'sqlite',
        event: 'sqlite.slow_query',
        durationMs: totalMs,
        ok,
        meta: { op: task.op, priority: task.priority, workerMs, queueWaitMs }
      });
      return;
    }
    this.diagnostics.emit({
      level: 'debug',
      subsystem: 'sqlite',
      event: 'sqlite.op',
      durationMs: totalMs,
      ok,
      meta: { op: task.op, priority: task.priority, workerMs, queueWaitMs }
    });
  }

  private onWorkerError(source: Worker, error: Error): void {
    if (this.worker !== source) return;
    this.handleWorkerCrash(null, error);
  }

  private onWorkerExit(source: Worker, exitCode: number): void {
    if (this.worker !== source) return;
    if (this.hostState === 'closing' || this.hostState === 'closed') {
      this.worker = null;
      this.notifyDrainWaitersIfEmpty();
      return;
    }
    this.handleWorkerCrash(exitCode, null);
  }

  private handleWorkerCrash(exitCode: number | null, error: unknown): void {
    const crashedWorker = this.worker;
    this.worker = null;
    if (crashedWorker) {
      crashedWorker.removeAllListeners();
    }

    const detail = error ? describeError(error) : `exit code ${exitCode ?? 'unknown'}`;
    const crashErr = new SqliteWorkerError('WORKER_CRASHED', `SQLite worker crashed (${detail}).`);

    // Always fail the currently in-flight request immediately (fail-closed; never silently retry ambiguous writes).
    this.failActiveRequest(crashErr);

    if (this.hostState === 'closing' || this.hostState === 'closed') {
      this.rejectQueue('interactive', crashErr);
      this.rejectQueue('write', crashErr);
      this.rejectQueue('background', crashErr);
      this.rejectReadyWaiters(crashErr);
      this.notifyDrainWaitersIfEmpty();
      return;
    }

    const canRestart = this.restartCount < this.maxRestarts;
    const nextRestart = canRestart ? this.restartCount + 1 : this.restartCount;
    const backoffMs = canRestart ? this.restartBackoffBaseMs * 2 ** (nextRestart - 1) : 0;

    this.log(
      'error',
      `sqlite worker crashed (${detail}); ${canRestart ? `restarting (${nextRestart}/${this.maxRestarts}) in ${backoffMs}ms` : `restart budget (${this.maxRestarts}) exhausted; marking degraded`}`
    );
    this.diagnostics?.emit({
      level: 'error',
      subsystem: 'sqlite',
      event: 'sqlite.worker_crash',
      ok: false,
      meta: {
        ...(exitCode !== null ? { exitCode } : {}),
        ...(error ? { error: describeError(error) } : {}),
        restartCount: nextRestart,
        maxRestarts: this.maxRestarts,
        willRestart: canRestart,
        backoffMs
      }
    });

    if (!canRestart) {
      this.hostState = 'degraded';
      this.diagnostics?.emit({
        level: 'error',
        subsystem: 'sqlite',
        event: 'sqlite.worker_degraded',
        ok: false,
        meta: { restartCount: this.restartCount, maxRestarts: this.maxRestarts }
      });
      this.rejectQueue('interactive', crashErr);
      this.rejectQueue('write', crashErr);
      this.rejectQueue('background', crashErr);
      this.rejectReadyWaiters(crashErr);
      return;
    }

    this.restartCount = nextRestart;
    this.hostState = 'restarting';
    this.diagnostics?.emit({
      level: 'warn',
      subsystem: 'sqlite',
      event: 'sqlite.worker_restart',
      meta: { restartCount: this.restartCount, maxRestarts: this.maxRestarts, backoffMs }
    });

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.hostState !== 'restarting') return;
      this.spawnWorker();
    }, backoffMs);
  }

  private pump(): void {
    if (this.activeRequest !== null) return;
    if (!this.worker) return;
    if (this.hostState !== 'ready' && this.hostState !== 'closing') return;

    const next = this.dequeueNext();
    if (!next) {
      if (this.hostState === 'closing') this.notifyDrainWaitersIfEmpty();
      return;
    }

    next.startedAt = performance.now();
    this.activeRequest = next;
    this.activeTimer = setTimeout(() => {
      if (this.activeRequest !== next) return;
      const timeoutErr = new SqliteWorkerError('WORKER_TIMEOUT', `SQLite worker timed out on ${next.op} after ${this.requestTimeoutMs}ms.`);
      this.failActiveRequest(timeoutErr);
      const hung = this.worker;
      if (hung) {
        this.handleWorkerCrash(null, timeoutErr);
        void hung.terminate().catch((error) => {
          this.log('debug', `sqlite worker terminate after timeout: ${describeError(error)}`);
        });
      }
    }, this.requestTimeoutMs);

    const request: SqliteRequest = {
      id: next.id,
      op: next.op,
      priority: next.priority,
      params: next.params
    } as SqliteRequest;

    try {
      this.worker.postMessage(request);
    } catch (error) {
      this.failActiveRequest(new SqliteWorkerError('WORKER_CRASHED', `Failed to send ${next.op} to SQLite worker: ${describeError(error)}`));
      this.handleWorkerCrash(null, error);
    }
  }

  private dequeueNext(): PendingTask | undefined {
    if (this.queues.interactive.length > 0) return this.queues.interactive.shift();
    if (this.queues.write.length > 0) return this.queues.write.shift();
    if (this.hostState !== 'closing' && this.queues.background.length > 0) {
      return this.queues.background.shift();
    }
    return undefined;
  }

  private failActiveRequest(error: Error): void {
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    const task = this.activeRequest;
    this.activeRequest = null;
    if (task) {
      task.reject(error);
    }
  }

  private rejectQueue(priority: SqlitePriority, error: Error): void {
    const items = this.queues[priority].splice(0);
    for (const item of items) {
      item.reject(error);
    }
  }

  private rejectReadyWaiters(error: Error): void {
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }
}
