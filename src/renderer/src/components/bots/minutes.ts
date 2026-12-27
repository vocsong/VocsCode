import { useSyncExternalStore } from 'react';

const REDRAW_MS = 10_000;
const everyFewSeconds = (tell: () => void): () => void => {
  const timer = setInterval(tell, REDRAW_MS);
  return () => clearInterval(timer);
};
const never = (): (() => void) => () => undefined;
/** Draws again as minutes pass, for words such as "25m". Each counts from its own start, so the clock's minute is no guide. `on`: there are such words. */
export const useMinutes = (on = true): number => useSyncExternalStore(on ? everyFewSeconds : never, () => on ? Math.floor(Date.now() / REDRAW_MS) : 0);
