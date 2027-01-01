/**
 * What sits around a session's `transcript.jsonl`: the disposable `.idx.json` side file, the
 * externalized tool outputs in `blobs/`, and the compaction that rewrites the transcript.
 *
 * Nothing here queues or validates. `SessionStore` stays the one writer: it checks the session ID and
 * runs every call that changes a file from inside that session's transcript write queue.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { TranscriptItem } from '../shared/types';
import type { DiagnosticsLogger } from './diagnostics';
import type { Logger } from './log';
import {
  buildTranscriptIndex,
  buildTranscriptIndexFromLines,
  computeLiveTranscriptBytes,
  readIndexedSpans,
  readPersistedTranscriptIndex,
  recordIndexedAppend,
  sameStamp,
  statTranscriptFile,
  transcriptIndexPath,
  writePersistedTranscriptIndex,
  type TranscriptIndexData
} from './transcript-index';
import { exists, removeWrittenFile, writeText } from './util/fs';

const BLOB_HASH_RE = /^[a-f0-9]{64}$/;

/** Tool outputs strictly above 256 KiB UTF-8 are externalized to `sessions/<id>/blobs/<sha256>.txt`. */
export const TOOL_OUTPUT_BLOB_THRESHOLD = 256 * 1024;
/** Target UTF-8 byte ceiling for inline previews kept in `transcript.jsonl` beside `outputBlob`. */
export const TOOL_OUTPUT_PREVIEW_BYTES = 16 * 1024;
/** Compact `transcript.jsonl` when raw file size exceeds 2x live deduplicated bytes... */
export const COMPACT_WASTE_RATIO = 2;
/** ...or when wasted bytes exceed 1 MiB. */
export const COMPACT_WASTE_BYTES = 1024 * 1024;
const SIDECAR_DEBOUNCE_MS = 250;

export interface CompactTranscriptResult {
  compacted: boolean;
  bytesBefore: number;
  bytesAfter: number;
  items: number;
  removedBlobs: number;
}

function isValidBlobHash(hash: unknown): hash is string {
  return typeof hash === 'string' && BLOB_HASH_RE.test(hash);
}

/** Slices the leading prefix of `text` fitting within `maxBytes` UTF-8 bytes without splitting surrogates. */
function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // Avoid ending on an unpaired high surrogate.
  if (lo > 0 && text.charCodeAt(lo - 1) >= 0xd800 && text.charCodeAt(lo - 1) <= 0xdbff) {
    lo--;
  }
  return text.slice(0, lo);
}

/** Slices the trailing suffix of `text` fitting within `maxBytes` UTF-8 bytes without splitting surrogates. */
function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = Math.max(0, text.length - maxBytes);
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) hi = mid;
    else lo = mid + 1;
  }
  // Avoid starting on an unpaired low surrogate.
  if (lo < text.length && text.charCodeAt(lo) >= 0xdc00 && text.charCodeAt(lo) <= 0xdfff) {
    lo++;
  }
  return text.slice(lo);
}

/**
 * Builds a bounded head+tail UTF-8 inline preview for an externalized tool output so both leading
 * context and trailing exit/error summaries remain immediately readable and searchable inline.
 */
export function buildToolOutputPreview(output: string, maxBytes = TOOL_OUTPUT_PREVIEW_BYTES): string {
  const totalBytes = Buffer.byteLength(output, 'utf8');
  if (totalBytes <= maxBytes) return output;
  const marker = `\n… [output externalized: ${totalBytes.toLocaleString('en-US')} bytes; expand to load full output] …\n`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const budget = Math.max(128, maxBytes - markerBytes);
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  return `${sliceUtf8Head(output, headBudget)}${marker}${sliceUtf8Tail(output, tailBudget)}`;
}

/** Whether the file behind `index` exceeds the waste thresholds (`>2x` live byte size or `>1 MiB` wasted). */
export function exceedsCompactionWaste(index: TranscriptIndexData): boolean {
  if (index.orderedIds.length === 0) return false;
    const bytesBefore = index.stamp.size;
    const liveBytes = computeLiveTranscriptBytes(index);
    const wastedBytes = Math.max(0, bytesBefore - liveBytes);
    return (liveBytes > 0 && bytesBefore > liveBytes * COMPACT_WASTE_RATIO) || wastedBytes > COMPACT_WASTE_BYTES;
}

export interface TranscriptStorageDeps {
  sessionDir: (id: string) => string;
  /** Whether the session's rows need the legacy `codex-exec` identity recovery. */
  hasExecHistory: (id: string) => boolean;
  log: Logger;
  diagnostics?: DiagnosticsLogger;
}

export class TranscriptStorage {
  /** Disposable byte-offset indices for paged transcript reads (bounded LRU). */
  private indices = new Map<string, TranscriptIndexData>();
  /** Debounced atomic `.idx.json` sidecar persist timers per session. */
  private sidecarTimers = new Map<string, NodeJS.Timeout>();
  /** In-flight `.idx.json` sidecar persist promises per session. */
  private sidecarWrites = new Map<string, Promise<void>>();

  constructor(private readonly deps: TranscriptStorageDeps) {}

  /** Extends a cached index with a row just appended at `startOffset`, or drops it when it no longer lines up. */
  async recordAppend(id: string, file: string, itemId: string, startOffset: number, line: string): Promise<void> {
    const existing = this.indices.get(id);
    if (!existing) return;
    const nextStamp = await statTranscriptFile(file);
    if (nextStamp && existing.indexedBytes === startOffset) {
      recordIndexedAppend(existing, itemId, startOffset, Buffer.byteLength(line, 'utf8'), nextStamp);
      this.scheduleSidecarWrite(id, file, existing);
    } else {
      await this.invalidateIndex(id);
    }
  }

  /** Cancels a debounced side file write without touching the cached index. */
  cancelIndexWrite(id: string): void {
    const timer = this.sidecarTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.sidecarTimers.delete(id);
    }
  }

  private scheduleSidecarWrite(id: string, transcriptFile: string, index: TranscriptIndexData): void {
    this.cancelIndexWrite(id);
    const timer = setTimeout(() => {
      this.sidecarTimers.delete(id);
      if (this.indices.get(id) !== index) return;
      void this.persistSidecarNow(id, transcriptFile, index);
    }, SIDECAR_DEBOUNCE_MS);
    timer.unref?.();
    this.sidecarTimers.set(id, timer);
  }

  private persistSidecarNow(id: string, transcriptFile: string, index: TranscriptIndexData): Promise<void> {
    const sidecarFile = transcriptIndexPath(transcriptFile);
    const job = writePersistedTranscriptIndex(sidecarFile, index).catch((error) => {
      this.deps.log('debug', `could not persist transcript sidecar for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.sidecarWrites.set(id, job);
    void job.finally(() => {
      if (this.sidecarWrites.get(id) === job) this.sidecarWrites.delete(id);
    });
    return job;
  }

  /** Writes any debounced side file update for `id` now. */
  async flushIndex(id: string): Promise<void> {
    const hadTimer = this.sidecarTimers.has(id);
    this.cancelIndexWrite(id);
    const cached = this.indices.get(id);
    if (hadTimer && cached) {
      const file = path.join(this.deps.sessionDir(id), 'transcript.jsonl');
      await this.persistSidecarNow(id, file, cached);
    }
    await (this.sidecarWrites.get(id) ?? Promise.resolve());
  }

  /** Sessions with a side file write that is debounced or in flight. */
  unflushedIds(): Set<string> {
    return new Set([...this.sidecarTimers.keys(), ...this.sidecarWrites.keys()]);
  }

  /** Drops the cached index and any debounced write, leaving the side file alone. */
  forgetIndex(id: string): void {
    this.cancelIndexWrite(id);
    this.indices.delete(id);
  }

  /** Drops the index and deletes its side file. */
  async invalidateIndex(id: string): Promise<void> {
    this.forgetIndex(id);
    const sidecarFile = transcriptIndexPath(path.join(this.deps.sessionDir(id), 'transcript.jsonl'));
    await removeWrittenFile(sidecarFile).catch((error) => {
      this.deps.log('debug', `transcript sidecar removal skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private cacheIndex(id: string, index: TranscriptIndexData): void {
    this.indices.delete(id);
    if (this.indices.size >= 64) {
      const oldest = this.indices.keys().next().value;
      if (oldest !== undefined) this.indices.delete(oldest);
    }
    this.indices.set(id, index);
  }

  /** Externalizes a tool item's raw output (>256 KiB UTF-8) into `sessions/<id>/blobs/<sha256>.txt`. */
  async externalizeItem(id: string, item: TranscriptItem): Promise<TranscriptItem> {
    if (item.kind !== 'tool' || typeof item.output !== 'string' || item.outputBlob) return item;
    const bytes = Buffer.byteLength(item.output, 'utf8');
    if (bytes <= TOOL_OUTPUT_BLOB_THRESHOLD) return item;
    const hash = createHash('sha256').update(item.output, 'utf8').digest('hex');
    const blobFile = path.join(this.deps.sessionDir(id), 'blobs', `${hash}.txt`);
    if (!(await exists(blobFile))) {
      await writeText(blobFile, item.output);
    }
    const preview = buildToolOutputPreview(item.output, TOOL_OUTPUT_PREVIEW_BYTES);
    const previewBytes = Buffer.byteLength(preview, 'utf8');
    this.deps.diagnostics?.emit({
      level: 'debug',
      subsystem: 'storage',
      event: 'store.blob_externalize',
      sessionId: id,
      ok: true,
      meta: { itemId: item.id, hash: hash.slice(0, 12), bytes, previewBytes }
    });
    return {
      ...item,
      output: preview,
      outputBlob: { hash, bytes, previewBytes }
    };
  }

  async externalizeItems(id: string, items: readonly TranscriptItem[]): Promise<TranscriptItem[]> {
    const out: TranscriptItem[] = [];
    for (const item of items) {
      out.push(await this.externalizeItem(id, item));
    }
    return out;
  }

  /** Reads an externalized tool output blob by validated SHA-256 hash, or returns null when absent. */
  async readBlob(id: string, hash: string): Promise<string | null> {
    if (!isValidBlobHash(hash)) throw new Error('Invalid blob hash');
    const blobFile = path.join(this.deps.sessionDir(id), 'blobs', `${hash}.txt`);
    try {
      return await fs.readFile(blobFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Hydrates externalized tool outputs on a list of transcript items (used for export). */
  async hydrateBlobs(id: string, items: readonly TranscriptItem[]): Promise<TranscriptItem[]> {
    const out: TranscriptItem[] = [];
    for (const item of items) {
      if (item.kind === 'tool' && item.outputBlob && isValidBlobHash(item.outputBlob.hash)) {
        const full = await this.readBlob(id, item.outputBlob.hash).catch((error) => {
          this.deps.log('debug', `tool output blob hydration skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        });
        if (full !== null) {
          out.push({ ...item, output: full });
          continue;
        }
      }
      out.push(item);
    }
    return out;
  }

  /** Removes blob files in `sessions/<id>/blobs/` not referenced by any surviving transcript item. */
  async pruneUnreferencedBlobs(id: string, items: readonly TranscriptItem[]): Promise<number> {
    const blobsDir = path.join(this.deps.sessionDir(id), 'blobs');
    let entries: string[];
    try {
      entries = await fs.readdir(blobsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      return 0;
    }
    const keep = new Set<string>();
    for (const item of items) {
      if (item.kind === 'tool' && item.outputBlob && isValidBlobHash(item.outputBlob.hash)) {
        keep.add(`${item.outputBlob.hash}.txt`);
      }
    }
    let removed = 0;
    for (const name of entries) {
      if (keep.has(name)) continue;
      await fs.rm(path.join(blobsDir, name), { force: true }).catch((error) => {
        this.deps.log('debug', `blob cleanup skipped for ${id}/${name}: ${error instanceof Error ? error.message : String(error)}`);
      });
      removed++;
    }
    if (keep.size === 0) {
      await fs.rmdir(blobsDir).catch((error) => {
        this.deps.log('debug', `empty blobs dir cleanup skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return removed;
  }

  knowsItem(id: string, itemId: string): boolean {
    return this.indices.get(id)?.slotById.has(itemId) ?? false;
  }

  /** Returns a validated disposable byte-offset index for `transcript.jsonl`, or null if absent. */
  async getIndex(id: string): Promise<TranscriptIndexData | null> {
    const file = path.join(this.deps.sessionDir(id), 'transcript.jsonl');
    const stamp = await statTranscriptFile(file);
    if (!stamp) {
      this.indices.delete(id);
      return null;
    }
    const legacyExec = this.deps.hasExecHistory(id);
    const cached = this.indices.get(id);
    if (cached && sameStamp(cached.stamp, stamp) && Boolean(cached.legacyExec) === legacyExec) {
      this.cacheIndex(id, cached);
      return cached;
    }

    const tLoad = performance.now();
    const sidecarFile = transcriptIndexPath(file);
    const persisted = await readPersistedTranscriptIndex(sidecarFile, stamp, legacyExec);
    if (persisted) {
      const loadMs = Math.round(performance.now() - tLoad);
      this.deps.diagnostics?.emit({
        level: 'debug',
        subsystem: 'storage',
        event: 'store.transcript_index',
        sessionId: id,
        durationMs: loadMs,
        ok: true,
        meta: { hit: 'sidecar', items: persisted.orderedIds.length, bytes: persisted.indexedBytes }
      });
      this.cacheIndex(id, persisted);
      return persisted;
    }

    const built = await buildTranscriptIndex(file, this.deps.log, legacyExec);
    if (!built) {
      this.indices.delete(id);
      return null;
    }
    const buildMs = Math.round(performance.now() - tLoad);
    await this.persistSidecarNow(id, file, built);
    this.deps.diagnostics?.emit({
      level: buildMs >= 50 ? 'info' : 'debug',
      subsystem: 'storage',
      event: 'store.transcript_index',
      sessionId: id,
      durationMs: buildMs,
      ok: true,
      meta: { hit: 'rebuild', items: built.orderedIds.length, bytes: built.indexedBytes }
    });
    this.cacheIndex(id, built);
    return built;
  }

  /**
   * Collapses superseded upsert rows when the waste thresholds are exceeded (unless `force` is set):
   * writes the transcript atomically (temp+fsync+rename), then the side file, then removes blobs no
   * surviving row refers to. The caller holds the write queue and has no pending appends.
   */
  async compact(id: string, options: { reason?: 'idle' | 'archive' | 'manual'; force?: boolean }): Promise<CompactTranscriptResult> {
    const file = path.join(this.deps.sessionDir(id), 'transcript.jsonl');
    const stampBefore = await statTranscriptFile(file);
    if (!stampBefore || stampBefore.size === 0) {
      return { compacted: false, bytesBefore: 0, bytesAfter: 0, items: 0, removedBlobs: 0 };
    }
    const t0 = performance.now();
    const legacyExec = this.deps.hasExecHistory(id);
    const sidecarFile = transcriptIndexPath(file);
    let index = this.indices.get(id);
    if (!index || !sameStamp(index.stamp, stampBefore) || Boolean(index.legacyExec) !== legacyExec) {
      index = (await readPersistedTranscriptIndex(sidecarFile, stampBefore, legacyExec))
        ?? (await buildTranscriptIndex(file, this.deps.log, legacyExec))
        ?? undefined;
    }
    if (!index || index.orderedIds.length === 0) {
      return { compacted: false, bytesBefore: stampBefore.size, bytesAfter: stampBefore.size, items: 0, removedBlobs: 0 };
    }

    const bytesBefore = stampBefore.size;
    const liveBytes = computeLiveTranscriptBytes(index);
    const wastedBytes = Math.max(0, bytesBefore - liveBytes);
    const exceedsRatio = liveBytes > 0 && bytesBefore > liveBytes * COMPACT_WASTE_RATIO;
    const exceedsBytes = wastedBytes > COMPACT_WASTE_BYTES;
    if (!options.force && !exceedsRatio && !exceedsBytes) {
      return { compacted: false, bytesBefore, bytesAfter: bytesBefore, items: index.orderedIds.length, removedBlobs: 0 };
    }

    const liveItems = await readIndexedSpans(file, index.spans);
    const compactedItems = await this.externalizeItems(id, liveItems);
    const serialized = compactedItems.map((item) => ({ id: item.id, json: JSON.stringify(item) }));
    const payload = serialized.length ? `${serialized.map((l) => l.json).join('\n')}\n` : '';
    const bytesAfter = Buffer.byteLength(payload, 'utf8');
    if (!options.force && bytesAfter >= bytesBefore) {
      return { compacted: false, bytesBefore, bytesAfter: bytesBefore, items: compactedItems.length, removedBlobs: 0 };
    }

    this.cancelIndexWrite(id);
    await writeText(file, payload);
    const stampAfter = await statTranscriptFile(file);
    if (stampAfter) {
      const nextIndex = buildTranscriptIndexFromLines(serialized, stampAfter, legacyExec);
      this.cacheIndex(id, nextIndex);
      await this.persistSidecarNow(id, file, nextIndex);
    } else {
      await this.invalidateIndex(id);
    }
    const removedBlobs = await this.pruneUnreferencedBlobs(id, compactedItems);
    const durationMs = Math.round(performance.now() - t0);
    this.deps.diagnostics?.emit({
      level: 'info',
      subsystem: 'storage',
      event: 'store.transcript_compact',
      sessionId: id,
      durationMs,
      ok: true,
      meta: {
        bytesBefore,
        bytesAfter,
        savedBytes: Math.max(0, bytesBefore - bytesAfter),
        items: compactedItems.length,
        removedBlobs,
        reason: options.reason ?? 'idle'
      }
    });
    return { compacted: true, bytesBefore, bytesAfter, items: compactedItems.length, removedBlobs };
  }
}
