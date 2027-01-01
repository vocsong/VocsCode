/**
 * Renderer-side stall and error reporting. A frozen window is either a blocked main process or a
 * blocked renderer; main watches its own event loop (src/main/diag.ts) and these three numbers
 * cover the other side — a long task that hogged the thread, an input event that took too long to
 * be handled, and plain timer drift for stalls no observer attributes. Exceptions the renderer
 * catches are reported through the same path, because a blank window leaves no other trace.
 * Everything lands in the main log.
 */
import { invoke } from './api';
import { correlateResize, takeResizeMatches } from './resize-observer';

/** Thresholds: well past a dropped frame, so ordinary rendering never reports. */
const MIN_LONGTASK_MS = 500;
const MIN_INPUT_DELAY_MS = 400;
const TICK_MS = 250;
const MIN_LOOP_LAG_MS = 1000;

/** Entering, leaving and moving over elements is one thing the user did, reported once per element. */
const POINTER_EVENT = /^(?:pointer|mouse|drag)/;

/** PerformanceObserver options and entries the DOM lib does not type yet. */
interface EventTimingInit extends PerformanceObserverInit {
  durationThreshold?: number;
}
interface LongTaskEntry extends PerformanceEntry {
  attribution?: { containerType?: string; containerName?: string; containerSrc?: string }[];
}

/** A component erroring on every render must not turn into a log flood. */
const MAX_ERROR_REPORTS_PER_MINUTE = 20;

let started = false;
let errorReports = 0;
let errorWindowStart = 0;

/** An exception the renderer caught (React error boundary, global handler) goes to the main log. Never throws. */
export function reportRendererError(message: string, stack?: string, source?: string): void {
  const now = Date.now();
  if (now - errorWindowStart > 60_000) {
    errorWindowStart = now;
    errorReports = 0;
  }
  if (++errorReports > MAX_ERROR_REPORTS_PER_MINUTE) return;
  try {
    void invoke('app:rendererError', { message: message.slice(0, 2000), stack: stack?.slice(0, 8000), source }).catch(() => undefined);
  } catch {
    /* no bridge (tests, a torn-down window) */
  }
}

export function startDiagnostics(): void {
  if (started) return;
  started = true;

  const report = (kind: 'longtask' | 'input-delay' | 'loop-lag' | 'resize-loop', ms: number, detail?: string, count?: number): void => {
    const observers = kind === 'resize-loop' ? takeResizeMatches() : undefined;
    void invoke('app:diag', { kind, ms: Math.round(ms), detail, count, observers }).catch(() => undefined);
  };

  // Nobody waits for a window they can't see, and its work is throttled there. What began before it
  // came back spans that time.
  let shownAt = 0;
  const outOfSight = (e: PerformanceEntry): boolean => document.hidden || e.startTime < shownAt;

  observe(() => {
    const o = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as LongTaskEntry[]) {
        if (e.duration < MIN_LONGTASK_MS || outOfSight(e)) continue;
        report('longtask', e.duration, e.attribution?.map((a) => a.containerName || a.containerType).filter(Boolean).join(',') || undefined);
      }
    });
    o.observe({ entryTypes: ['longtask'] });
  });

  observe(() => {
    const o = new PerformanceObserver((list) => {
      let pointer: PerformanceEntry | undefined;
      let pointers = 0;
      for (const e of list.getEntries()) {
        if (e.duration < MIN_INPUT_DELAY_MS || outOfSight(e)) continue;
        if (!POINTER_EVENT.test(e.name)) {
          report('input-delay', e.duration, e.name);
          continue;
        }
        pointers++;
        if (!pointer || e.duration > pointer.duration) pointer = e;
      }
      if (pointer) report('input-delay', pointer.duration, pointer.name, pointers);
    });
    o.observe({ type: 'event', durationThreshold: MIN_INPUT_DELAY_MS, buffered: true } as EventTimingInit);
  });

  // Exceptions outside a React render pass (event handlers, timers, unawaited promises) never
  // reach an error boundary; without these the window can go half-dead with nothing in the log.
  let resizeCount = 0;
  let first = 0;
  let lastResize = 0;
  window.addEventListener('error', (event) => {
    if (event.message === 'ResizeObserver loop limit exceeded' || event.message === 'ResizeObserver loop completed with undelivered notifications.') {
      event.preventDefault(); // Don't also forward Chromium's default console error for each occurrence.
      correlateResize();
      lastResize = Date.now();
      if (!resizeCount++) {
        first = lastResize;
        window.setTimeout(() => {
          const count = resizeCount;
          resizeCount = 0;
          report('resize-loop', lastResize - first, undefined, count);
        }, 5000);
      }
      return;
    }
    reportRendererError(
      event.message || String(event.error ?? 'unknown error'),
      event.error instanceof Error ? event.error.stack : undefined,
      event.filename ? `${event.filename}:${event.lineno}` : undefined
    );
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    reportRendererError(
      reason instanceof Error ? reason.message : `unhandled rejection: ${String(reason)}`,
      reason instanceof Error ? reason.stack : undefined
    );
  });

  // A stall that starts before any observer is on the stack (a synchronous dialog, a GC pause) shows
  // up only as timer drift.
  let last = performance.now();
  // Chromium deliberately throttles timers in a hidden window (they fire about once a minute), so
  // its drift measures the throttle, not a freeze — reporting it buried the log under thousands of
  // false stalls. Re-base the clock on the way back so the first visible tick cannot report the
  // whole hidden period as lag either.
  document.addEventListener('visibilitychange', () => {
    last = performance.now();
    if (!document.hidden) shownAt = last;
  });
  window.setInterval(() => {
    const now = performance.now();
    const lag = now - last - TICK_MS;
    last = now;
    if (document.hidden) return;
    if (lag >= MIN_LOOP_LAG_MS) report('loop-lag', lag);
  }, TICK_MS);
}

/** An entry type this Chromium does not support must not break the others. */
function observe(fn: () => void): void {
  try {
    fn();
  } catch {
    /* unsupported here */
  }
}
