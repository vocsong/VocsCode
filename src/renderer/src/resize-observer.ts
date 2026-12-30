import type { ResizeSite } from '../../shared/resize-sites';

const recent = new Map<ResizeSite, number>();
let matches: Partial<Record<ResizeSite | 'unknown', number>> = {};

/** Keep the native observer and callback semantics, recording only the last completion per site. */
export function resizeObserver(site: ResizeSite, callback: ResizeObserverCallback): ResizeObserver {
  return new ResizeObserver(function (this: ResizeObserver, entries, observer) {
    try {
      callback.call(this, entries, observer);
    } finally {
      recent.set(site, performance.now());
    }
  });
}

/** Chromium reports a loop after delivery, not on the callback stack. Correlation only. */
export function correlateResize(): void {
  const now = performance.now();
  let found = false;
  for (const [site, end] of recent) {
    if (now - end > 50) {
      recent.delete(site);
      continue;
    }
    found = true;
    matches[site] = (matches[site] ?? 0) + 1;
  }
  if (!found) matches.unknown = (matches.unknown ?? 0) + 1;
}

export function takeResizeMatches() {
  const batch = matches;
  matches = {};
  return batch;
}
