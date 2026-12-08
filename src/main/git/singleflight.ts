/**
 * In-flight deduplication and optional short-TTL freshness caching for Git/GitHub subprocess reads.
 *
 * Multiple consumers requesting the same canonical checkout + query parameters concurrently share
 * one subprocess batch rather than spawning duplicate git/gh processes.
 */

export class SingleFlight<T> {
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly cache = new Map<string, { at: number; value: T }>();

  /** Share one concurrent execution per `key` with no post-completion caching. */
  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const promise = fn().finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * Share one concurrent execution per `key` and reuse successful results for `ttlMs`.
   * Failed or rejected results (when `shouldCache` returns false or `fn` throws) are never cached.
   */
  runCached(
    key: string,
    ttlMs: number,
    fn: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true
  ): Promise<T> {
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < ttlMs) return Promise.resolve(cached.value);
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const promise = fn()
      .then((value) => {
        if (shouldCache(value)) this.cache.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  /** Drop cached entries whose keys start with `prefix` (or all entries if omitted). */
  invalidate(prefix?: string): void {
    if (prefix === undefined) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }
}
