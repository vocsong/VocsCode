/**
 * Runtime diagnostics for an unresponsive window.
 *
 * Electron runs the main process on Chromium's UI thread, so a stalled event loop here is exactly a
 * window that stops dispatching input: clicks, typing and dropdowns all go dead until it unblocks.
 * The watchdog below turns that into a log line instead of a guess. The renderer reports its own
 * stalls through `app:diag` (see src/renderer/src/diag.ts), so the log says which side froze.
 */
import type { DiagnosticsLogger } from './diagnostics';
import { incidents } from './incidents';
import type { LagRecorder } from './lag-record';
import type { Logger } from './log';

/** How often the watchdog checks in. */
const TICK_MS = 250;
/** Delay beyond the tick that counts as a stall rather than ordinary scheduling noise. */
const STALL_MS = 1000;

export interface Watchdog {
  stop(): void;
}

export function watchEventLoop(log: Logger, tickMs = TICK_MS, stallMs = STALL_MS, diagnostics?: DiagnosticsLogger, recorder?: Pick<LagRecorder, 'record' | 'sleptDuring'>): Watchdog {
  let last = Date.now();
  let cpu = process.cpuUsage();
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - tickMs;
    const next = process.cpuUsage();
    const cpuMs = Math.round((next.user + next.system - cpu.user - cpu.system) / 1000);
    const stalled = lag >= stallMs && !recorder?.sleptDuring(now - last);
    incidents.tick(stalled ? lag : 0, cpuMs);
    cpu = next;
    last = now;
    if (stalled) {
      log('warn', `main event loop stalled ${lag}ms — the window accepted no input for that long`);
      diagnostics?.emit({
        level: 'warn',
        subsystem: 'boot',
        event: 'event_loop.stall',
        durationMs: lag,
        ok: false,
        meta: { cpuMs, tickMs, stallMs }
      });
      recorder?.record('event_loop.stall', lag);
    }
  }, tickMs);
  timer.unref(); // never keep the app alive for the watchdog
  return { stop: () => clearInterval(timer) };
}

/** Runs `fn`, logging a warning when it takes longer than `thresholdMs`. Errors still propagate. */
export async function timed<T>(log: Logger, label: string, thresholdMs: number, fn: () => Promise<T> | T): Promise<T> {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    const ms = Date.now() - t0;
    if (ms >= thresholdMs) log('warn', `slow ${label}: ${ms}ms`);
  }
}
