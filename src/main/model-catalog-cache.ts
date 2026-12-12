/**
 * Disk-backed cache of each harness's discovered model catalog (`harness:models`). Discovery
 * spawns the harness CLI or calls a vendor API, so opening the New Session dialog re-ran it on
 * every harness click. A successful catalog is served immediately for `MODEL_CATALOG_TTL_MS`
 * (7 days) and survives a restart; once older than `MODEL_CATALOG_REVALIDATE_MS` (6 hours), a
 * caller that passes `onRevalidated` gets the cached list immediately while a single deduplicated
 * background refresh updates disk and notifies open sessions. The user's "Recheck models" passes
 * `refresh` and bypasses the cache synchronously.
 *
 * An entry only answers a request with the same fingerprint: the settings and runtime the
 * discovery read. A changed endpoint, binary or override therefore misses instead of serving
 * the old catalog. Keys never reach the fingerprint; callers `clear()` when a secret changes.
 * Failed or empty discoveries are never stored, so a sign-in problem is retried on next open.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessId, ModelInfo } from '../shared/types';
import { writeJson } from './util/fs';

export const MODEL_CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MODEL_CATALOG_REVALIDATE_MS = 6 * 60 * 60 * 1000;
const FILE = 'model-catalog-cache.json';
const VERSION = 1;

interface Entry {
  at: number;
  fingerprint: string;
  models: ModelInfo[];
}
interface CacheFile {
  version: number;
  entries: Partial<Record<HarnessId, Entry>>;
}

export type ModelDiscovery = { models: ModelInfo[]; error?: string };

export interface ModelCatalogGetOptions {
  refresh?: boolean;
  /**
   * When set, a cached entry older than `revalidateMs` (but still within `ttlMs`) is returned
   * immediately and refreshed once in the background; this callback receives the clean result.
   */
  onRevalidated?: (result: ModelDiscovery) => void;
}

export class ModelCatalogCache {
  private entries: Partial<Record<HarnessId, Entry>> | undefined;
  private loading: Promise<void> | undefined;
  private readonly inflight = new Map<string, Promise<ModelDiscovery>>();
  private readonly revalidating = new Map<string, Promise<void>>();
  /** Per-harness write sequence: a slower background revalidation must not overwrite a newer Recheck. */
  private readonly entrySeq = new Map<HarnessId, number>();
  /** Bumped by clear(): a discovery that started before it must not write its result back. */
  private generation = 0;

  private bumpEntrySeq(harness: HarnessId): void {
    this.entrySeq.set(harness, (this.entrySeq.get(harness) ?? 0) + 1);
  }

  constructor(
    private readonly dir: string | undefined,
    private readonly opts: { now?: () => number; ttlMs?: number; revalidateMs?: number; log?: (level: 'warn', message: string) => void } = {}
  ) {}

  private get file(): string | undefined {
    return this.dir ? path.join(this.dir, FILE) : undefined;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private async load(): Promise<Partial<Record<HarnessId, Entry>>> {
    if (this.entries) return this.entries;
    this.loading ??= (async () => {
      let entries: Partial<Record<HarnessId, Entry>> = {};
      const file = this.file;
      if (file) {
        try {
          const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as CacheFile;
          if (parsed?.version === VERSION && parsed.entries && typeof parsed.entries === 'object') entries = parsed.entries;
        } catch {
          // Missing or unreadable: start empty, discovery fills it again.
        }
      }
      this.entries ??= entries;
    })();
    await this.loading;
    return this.entries!;
  }

  private async persist(): Promise<void> {
    const file = this.file;
    if (!file || !this.entries) return;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await writeJson(file, { version: VERSION, entries: this.entries } satisfies CacheFile);
    } catch (e) {
      this.opts.log?.('warn', `model catalog cache: could not save (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  /**
   * The cached catalog when it is fresh and was discovered under `fingerprint`; otherwise runs
   * `discover` once (concurrent callers share it) and stores a clean, non-empty result.
   * With `onRevalidated`, entries older than `revalidateMs` return immediately and refresh once
   * in the background.
   */
  async get(harness: HarnessId, fingerprintSource: string, discover: () => Promise<ModelDiscovery>, opts: ModelCatalogGetOptions = {}): Promise<ModelDiscovery> {
    const fingerprint = createHash('sha256').update(fingerprintSource).digest('hex');
    const entries = await this.load();
    const hit = entries[harness];
    const ttl = this.opts.ttlMs ?? MODEL_CATALOG_TTL_MS;
    const revalidateMs = this.opts.revalidateMs ?? MODEL_CATALOG_REVALIDATE_MS;
    const age = hit ? this.now() - hit.at : -1;
    if (!opts.refresh && hit && hit.fingerprint === fingerprint && Array.isArray(hit.models) && age >= 0 && age < ttl) {
      if (opts.onRevalidated && age >= revalidateMs) {
        this.revalidateInBackground(harness, fingerprint, entries, discover, opts.onRevalidated);
      }
      return { models: hit.models };
    }
    const key = `${this.generation}\0${harness}\0${fingerprint}\0${opts.refresh ? 'refresh' : ''}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const generation = this.generation;
    const start = this.revision(harness);
    const run = (async () => {
      const result = await discover();
      if (generation !== this.generation) return result;
      const superseded = start !== this.revision(harness) && entries[harness]?.fingerprint === fingerprint;
      if (!result.error && result.models.length && (opts.refresh || !superseded)) {
        this.bumpEntrySeq(harness);
        entries[harness] = { at: this.now(), fingerprint, models: result.models };
        await this.persist();
      }
      return result;
    })();
    this.inflight.set(key, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(key);
    }
  }

  /** Read-only snapshot of a cached harness catalog (within TTL), without running discovery. */
  async peek(harness: HarnessId): Promise<ModelInfo[] | undefined> {
    return (await this.peekState(harness))?.models;
  }

  /** Read-only snapshot with staleness flag (`age >= revalidateMs`), without running discovery. */
  async peekState(harness: HarnessId): Promise<{ models: ModelInfo[]; stale: boolean } | undefined> {
    const entries = await this.load();
    const hit = entries[harness];
    const ttl = this.opts.ttlMs ?? MODEL_CATALOG_TTL_MS;
    const revalidateMs = this.opts.revalidateMs ?? MODEL_CATALOG_REVALIDATE_MS;
    if (!hit || !Array.isArray(hit.models) || !hit.models.length) return undefined;
    const age = this.now() - hit.at;
    if (age < 0 || age >= ttl) return undefined;
    return { models: hit.models, stale: age >= revalidateMs };
  }

  /** Sibling probes must not join or publish work from before an install or a newer write. */
  revision(harness: HarnessId): string {
    return `${this.generation}:${this.entrySeq.get(harness) ?? 0}`;
  }

  async store(harness: HarnessId, fingerprintSource: string, models: ModelInfo[], expected = this.revision(harness)): Promise<boolean> {
    if (!models.length) return false;
    const entries = await this.load();
    if (expected !== this.revision(harness)) return false;
    const fingerprint = createHash('sha256').update(fingerprintSource).digest('hex');
    this.bumpEntrySeq(harness);
    entries[harness] = { at: this.now(), fingerprint, models };
    const written = this.revision(harness);
    await this.persist();
    return written === this.revision(harness);
  }

  private revalidateInBackground(
    harness: HarnessId,
    fingerprint: string,
    entries: Partial<Record<HarnessId, Entry>>,
    discover: () => Promise<ModelDiscovery>,
    onRevalidated: (result: ModelDiscovery) => void
  ): void {
    const bgKey = `${this.generation}\0${harness}\0${fingerprint}`;
    if (this.revalidating.has(bgKey)) return;
    const generation = this.generation;
    const startSeq = this.entrySeq.get(harness) ?? 0;
    const task = (async () => {
      try {
        const result = await discover();
        if (!result.error && result.models.length && generation === this.generation && (this.entrySeq.get(harness) ?? 0) === startSeq) {
          this.bumpEntrySeq(harness);
          entries[harness] = { at: this.now(), fingerprint, models: result.models };
          await this.persist();
          try {
            onRevalidated(result);
          } catch (cbErr) {
            this.opts.log?.('warn', `model catalog revalidation callback failed for ${harness}: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`);
          }
        }
      } catch (e) {
        this.opts.log?.('warn', `model catalog background refresh failed for ${harness}: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    this.revalidating.set(bgKey, task);
    void task.finally(() => {
      if (this.revalidating.get(bgKey) === task) this.revalidating.delete(bgKey);
    });
  }

  /** Forgets one harness, or every harness: after a sign-in, an install or a key change. */
  async clear(harness?: HarnessId): Promise<void> {
    const entries = await this.load();
    this.generation++;
    const ids = harness ? [harness] : (Object.keys(entries) as HarnessId[]);
    const removed = ids.filter((id) => entries[id]);
    for (const id of ids) this.bumpEntrySeq(id);
    for (const id of removed) delete entries[id];
    // Nothing cached means nothing to rewrite: a key change must not create the file.
    if (removed.length) await this.persist();
  }
}
