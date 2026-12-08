/**
 * A module loaded on first use instead of with the main bundle. Static imports of the harness and
 * provider SDKs are resolved, compiled and evaluated before the first line of main runs, which on a
 * cold start costs several hundred milliseconds that only a session ever needs.
 */
export interface LazyModule<T> {
  /** The module, loading it on the first call; every caller shares the one load. */
  (): Promise<T>;
  /** The module if a load has already finished, for synchronous checks such as `instanceof`. */
  loaded(): T | undefined;
}

export function lazyModule<T>(load: () => Promise<T>): LazyModule<T> {
  let pending: Promise<T> | undefined;
  let value: T | undefined;
  const get = (() =>
    (pending ??= load().then(
      (mod) => (value = mod),
      (error: unknown) => {
        // A failed load (a missing optional install) is retried by the next caller.
        pending = undefined;
        throw error;
      }
    ))) as LazyModule<T>;
  get.loaded = () => value;
  return get;
}
