import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sanitizePersistedContextUsage } from '../shared/compaction';
import type { TranscriptPage } from '../shared/transcript-page';
import type { SessionMeta, TranscriptItem } from '../shared/types';
import type { DiagnosticsLogger } from './diagnostics';
import type { Logger } from './log';
import { cleanSessionTempDir } from './session-env';
import { appendLine, ensureDir, exists, readJson, readJsonl, removeWrittenFile, rmrf, writeJson, writeText } from './util/fs';
import {
  buildTranscriptIndex,
  buildTranscriptIndexFromLines,
  computeLiveTranscriptBytes,
  finalizeTranscriptPage,
  legacyExecReader,
  readIndexedSpans,
  readPersistedTranscriptIndex,
  readPrefixIds,
  recordIndexedAppend,
  resolvePageBounds,
  sameStamp,
  statTranscriptFile,
  transcriptIndexPath,
  writePersistedTranscriptIndex,
  type ByteSpan,
  type TranscriptIndexData
} from './transcript-index';

type PendingTranscriptItem = { item: TranscriptItem; afterPersist?: () => void };

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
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

export interface PruneArchivedPiLogsResult {
  removedFiles: number;
  savedBytes: number;
}

function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID_RE.test(id);
}

function assertValidSessionId(id: string): void {
  if (!isValidSessionId(id)) throw new Error('Invalid session ID');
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

/**
 * Persistence for session metadata and transcripts.
 * Layout under userData:
 *   sessions.json                      -> SessionMeta[]
 *   sessions/<id>/transcript.jsonl     -> TranscriptItem upserts (last write wins per id)
 *   sessions/<id>/native-history.json  -> native harness message history
 */
export class SessionStore {
  private readonly root: string;
  private readonly indexFile: string;
  private sessions: SessionMeta[] = [];
  /** O(1) session lookup kept in sync with `sessions`. */
  private sessionsById = new Map<string, SessionMeta>();
  /** Per-row serialized JSON cache so updating 1 of 500 sessions only stringifies that row. */
  private rowJsonCache = new Map<string, string>();
  private writeQueue: Promise<void> = Promise.resolve();
  /** One shared generation waiting to start, in addition to any in-flight snapshot. */
  private pendingIndexWrite: Promise<void> | null = null;
  /** Per-session transcript write chain: reads and rewrites wait for in-flight appends to land first. */
  private transcriptWrites = new Map<string, Promise<void>>();
  /** Disposable byte-offset indices for paged transcript reads (bounded LRU). */
  private transcriptIndices = new Map<string, TranscriptIndexData>();
  /** Debounced atomic `.idx.json` sidecar persist timers per session. */
  private sidecarTimers = new Map<string, NodeJS.Timeout>();
  /** In-flight `.idx.json` sidecar persist promises per session. */
  private sidecarWrites = new Map<string, Promise<void>>();
  /** First positions not yet written, including the failed prefix of an earlier append. */
  private pendingTranscript = new Map<string, Map<string, PendingTranscriptItem>>();
  private damagedTranscriptTail = new Map<string, Error>();
  private imports = new Map<string, 'queued' | 'running'>();
  /** Imports and removals own a directory until publication or cleanup has completely finished. */
  private sessionLifecycles = new Map<string, Promise<void>>();
  /** Optional observers; set after construction to avoid a dependency cycle. */
  hooks: {
    /** Sample eligibility before queuing the write; run the returned observer only on success. */
    prepareAppend?: (sessionId: string, item: TranscriptItem) => (() => void) | undefined;
    onAppend?: (sessionId: string, item: TranscriptItem) => void;
    onRewrite?: (sessionId: string, replacement?: readonly TranscriptItem[]) => void;
    onRemove?: (sessionId: string) => void;
  } = {};
  private readonly log: Logger;
  private readonly diagnostics?: DiagnosticsLogger;

  constructor(userData: string, log: Logger = () => undefined, diagnostics?: DiagnosticsLogger) {
    this.root = path.join(userData, 'sessions');
    this.indexFile = path.join(userData, 'sessions.json');
    this.log = log;
    this.diagnostics = diagnostics;
  }

  async load(): Promise<SessionMeta[]> {
    const t0 = performance.now();
    await ensureDir(this.root);
    const loaded = await readJson<SessionMeta[]>(this.indexFile, [], { log: this.log });
    // A valid-JSON but wrong-shaped file must not abort boot; fall back to an empty index.
    if (!Array.isArray(loaded)) this.log('warn', `${this.indexFile} is not a session list; starting with no sessions`);
    this.sessions = Array.isArray(loaded)
      ? loaded.filter((s): s is SessionMeta => !!s && typeof s === 'object' && isValidSessionId(s.id))
      : [];
    this.rebuildSessionMap();
    const dropped = Array.isArray(loaded) ? loaded.length - this.sessions.length : 0;
    if (dropped) this.log('warn', `${this.indexFile}: dropped ${dropped} malformed session entr${dropped === 1 ? 'y' : 'ies'}`);
    // Any session that was running when the app closed is now idle.
    let reset = 0;
    let sanitizedContext = 0;
    for (const s of this.sessions) {
      if (s.status === 'running' || s.status === 'awaiting' || s.status === 'starting') {
        s.status = 'idle';
        reset++;
      }
      s.queued = 0;
      delete s.ongoing;
      delete s.pullRequest;
      // A previous process's tier observation is never evidence for a resumed request.
      if (s.fastModeStatus || s.config?.fastMode === true) s.fastModeStatus = { state: s.config?.fastMode === true ? 'requested' : 'off' };
      if (sanitizePersistedContextUsage(s.config?.harness, s.usage)) sanitizedContext++;
    }
    if (sanitizedContext) await this.flushIndex();
    this.diagnostics?.emit({
      level: 'info',
      subsystem: 'storage',
      event: 'store.load',
      durationMs: Math.round(performance.now() - t0),
      ok: true,
      meta: { sessions: this.sessions.length, reset, sanitizedContext, dropped }
    });
    this.log('info', `loaded ${this.sessions.length} session(s)${reset ? `; ${reset} were still running at the last shutdown and are now idle` : ''}${sanitizedContext ? `; cleared inflated context count on ${sanitizedContext} claude session(s)` : ''}`);
    return this.sessions;
  }

  private rebuildSessionMap(): void {
    this.sessionsById.clear();
    this.rowJsonCache.clear();
    for (const s of this.sessions) this.sessionsById.set(s.id, s);
  }

  /** Invalidate a cached serialized row when a caller mutates a live SessionMeta before upserting. */
  markDirty(id: string): void {
    this.rowJsonCache.delete(id);
  }

  list(): SessionMeta[] {
    return this.sessions;
  }

  get(id: string): SessionMeta | undefined {
    return this.sessionsById.get(id);
  }

  sessionDir(id: string): string {
    assertValidSessionId(id);
    return path.join(this.root, id);
  }

  async upsert(meta: SessionMeta): Promise<void> {
    assertValidSessionId(meta.id);
    if (this.sessionsById.has(meta.id)) {
      const idx = this.sessions.findIndex((s) => s.id === meta.id);
      if (idx >= 0) this.sessions[idx] = meta;
      else this.sessions.unshift(meta);
    } else {
      this.sessions.unshift(meta);
    }
    this.sessionsById.set(meta.id, meta);
    this.rowJsonCache.delete(meta.id);
    await this.flushIndex();
  }

  /** Publish a staged patch only after the index commits. The caller reserves the affected fields. */
  async commitSessionPatch(current: SessionMeta, patch: Partial<SessionMeta>): Promise<void> {
    if (patch.id && patch.id !== current.id) throw new Error('Cannot change session identity');
    const run = this.writeQueue.then(async () => {
      if (this.get(current.id) !== current) throw new Error('Session changed before the update could be saved');
      const snapshot = this.sessions.map((meta) => (meta === current ? { ...meta, ...patch } : meta));
      await this.writeIndexSnapshot(snapshot);
      Object.assign(current, patch);
      this.rowJsonCache.delete(current.id);
    });
    this.writeQueue = run.then(() => undefined, () => undefined);
    await run;
  }

  /** Publish an imported session only after its complete transcript and continuation context exist. */
  async importSession(meta: SessionMeta, items: TranscriptItem[], context: string): Promise<void> {
    assertValidSessionId(meta.id);
    if (this.imports.has(meta.id)) throw new Error('Session already exists');
    this.imports.set(meta.id, 'queued');
    try {
      await this.queueSessionLifecycle(meta.id, async () => {
        this.imports.set(meta.id, 'running');
        // A preceding removal may still own this ID; check existence only after it finishes.
        if (this.get(meta.id)) throw new Error('Session already exists');
        const dir = this.sessionDir(meta.id);
        await this.queueTranscriptWrite(meta.id, async () => {
          try {
            const prepared = await this.externalizeTranscriptItems(meta.id, items);
            await writeText(path.join(dir, 'transcript.jsonl'), prepared.map((item) => JSON.stringify(item)).join('\n') + '\n');
            await writeText(path.join(dir, 'fork-context.md'), context);
            // Do not expose the new metadata to concurrent snapshots until its index write succeeds.
            const publish = this.writeQueue.then(async () => {
              await this.writeIndexSnapshot([meta, ...this.sessions]);
              this.sessions.unshift(meta);
              this.sessionsById.set(meta.id, meta);
              this.rowJsonCache.delete(meta.id);
            });
            this.writeQueue = publish.then(() => undefined, () => undefined);
            await publish;
          } catch (error) {
            await rmrf(dir).catch(() => undefined);
            throw error;
          }
          await this.clearTranscriptWriteState(meta.id, true);
          this.hooks.onRewrite?.(meta.id);
        });
      });
    } finally {
      this.imports.delete(meta.id);
    }
  }

  /**
   * Writes the index back after something outside the store changed a meta it already holds —
   * the load-time usage repair corrects `usage` in place on the live list.
   */
  async persist(): Promise<void> {
    this.rowJsonCache.clear();
    await this.flushIndex();
  }

  /**
   * Rewrites the cost of transcript turn rows, leaving every other row byte-for-byte as it was.
   * `reprice` returns the corrected cost for a turn, or undefined to keep the recorded one; an id
   * written by more than one upsert gets the same answer each time, so copies stay consistent.
   * Returns how many rows changed.
   */
  async repriceTurns(id: string, reprice: (turn: Extract<TranscriptItem, { kind: 'turn' }>) => number | undefined): Promise<number> {
    assertValidSessionId(id);
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    return this.queueTranscriptWrite(id, async () => {
      this.assertTranscriptTail(id);
      if (!(await exists(file))) return 0;
      const lines = (await fs.readFile(file, 'utf8')).split('\n');
      let changed = 0;
      const rewritten = lines.map((line) => {
        if (!line) return line;
        let item: TranscriptItem;
        try {
          item = JSON.parse(line) as TranscriptItem;
        } catch {
          return line;
        }
        if (!item || item.kind !== 'turn') return line;
        const cost = reprice(item);
        if (cost === undefined || cost === item.costUsd) return line;
        changed++;
        return JSON.stringify({ ...item, costUsd: cost });
      });
      if (!changed) return 0;
      // Not routed through `hooks.onRewrite`: only a figure the search index never reads has
      // changed, so re-reading a transcript that can run to tens of megabytes would buy nothing.
      // Atomic, because a transcript interrupted mid-write is a session's history lost.
      await writeText(file, rewritten.join('\n'));
      await this.invalidateTranscriptSidecar(id);
      return changed;
    });
  }

  async remove(id: string): Promise<void> {
    assertValidSessionId(id);
    await this.queueSessionLifecycle(id, async () => {
      const position = this.sessions.findIndex((s) => s.id === id);
      const original = this.sessions[position];
      this.sessions = this.sessions.filter((s) => s.id !== id);
      this.sessionsById.delete(id);
      this.rowJsonCache.delete(id);
      try {
        await this.flushIndex();
      } catch (error) {
        // Only a queued import takes over the ID and directory. A queued remove still needs
        // the original entry so it can restore it too if its own index write fails.
        if (original && this.imports.get(id) !== 'queued' && !this.get(id)) {
          this.sessions.splice(position, 0, original);
          this.sessionsById.set(original.id, original);
          this.rowJsonCache.delete(original.id);
        }
        throw error;
      }
      await this.queueTranscriptWrite(id, async () => {
        this.cancelSidecarWrite(id);
        await cleanSessionTempDir(this.sessionDir(id)).catch((error: unknown) => {
          this.log('warn', `[${id}] session temp cleanup failed during delete: ${error instanceof Error ? error.message : String(error)}`);
        });
        await rmrf(this.sessionDir(id));
        await this.clearTranscriptWriteState(id, false);
        this.hooks.onRemove?.(id);
      });
    });
  }

  private queueSessionLifecycle(id: string, run: () => Promise<void>): Promise<void> {
    const previous = this.sessionLifecycles.get(id);
    // Start an uncontended operation synchronously to preserve ordinary upsert/remove batching.
    const next = previous ? previous.then(run) : run();
    const settled = next.catch(() => undefined);
    this.sessionLifecycles.set(id, settled);
    void settled.then(() => {
      if (this.sessionLifecycles.get(id) === settled) this.sessionLifecycles.delete(id);
    });
    return next;
  }

  /** Strip ephemeral live fields and build compact JSON reusing cached strings for unchanged rows. */
  private async writeIndexSnapshot(list: readonly SessionMeta[]): Promise<void> {
    const t0 = performance.now();
    const parts: string[] = [];
    for (const s of list) {
      const committed = this.sessionsById.get(s.id) === s;
      let row = committed ? this.rowJsonCache.get(s.id) : undefined;
      if (row === undefined) {
        if (s.ongoing === undefined && s.pullRequest === undefined) {
          row = JSON.stringify(s);
        } else {
          const { ongoing: _ongoing, pullRequest: _pullRequest, ...rest } = s;
          row = JSON.stringify(rest);
        }
        if (committed) this.rowJsonCache.set(s.id, row);
      }
      parts.push(row);
    }
    const serialized = `[${parts.join(',')}]`;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    try {
      await writeJson(this.indexFile, list, { serialized });
      const durationMs = Math.round(performance.now() - t0);
      this.diagnostics?.emit({
        level: durationMs >= 25 ? 'info' : 'debug',
        subsystem: 'storage',
        event: 'store.flush_index',
        durationMs,
        ok: true,
        meta: { sessions: list.length, bytes }
      });
    } catch (error) {
      const durationMs = Math.round(performance.now() - t0);
      this.diagnostics?.emit({
        level: 'warn',
        subsystem: 'storage',
        event: 'store.flush_index',
        durationMs,
        ok: false,
        meta: {
          sessions: list.length,
          bytes,
          error: error instanceof Error ? error.message : String(error)
        }
      });
      throw error;
    }
  }

  private flushIndex(): Promise<void> {
    // Synchronous bursts and updates during a write share the next snapshot's promise.
    if (this.pendingIndexWrite) return this.pendingIndexWrite;
    const run = this.writeQueue.then(() => {
      this.pendingIndexWrite = null;
      return this.writeIndexSnapshot(this.sessions);
    });
    this.pendingIndexWrite = run;
    // Reject this generation's callers visibly, without blocking queued or future generations.
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  /** Register a streaming row's first position without writing a checkpoint or promising durability. */
  async reserveTranscriptPosition(id: string, item: TranscriptItem): Promise<void> {
    assertValidSessionId(id);
    const entry = this.captureTranscriptItem(id, item);
    await this.queueTranscriptWrite(id, async () => {
      const pending = this.pendingItems(id);
      if (!pending.has(entry.item.id)) pending.set(entry.item.id, entry);
    });
  }

  async appendTranscript(id: string, item: TranscriptItem): Promise<void> {
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    const entry = this.captureTranscriptItem(id, item);
    await this.queueTranscriptWrite(id, async () => {
      this.pendingItems(id).set(entry.item.id, entry);
      await this.appendPendingPrefix(id, file, entry.item.id);
    });
  }

  private hasExecHistory(id: string): boolean {
    const meta = this.get(id);
    return meta?.config?.harness === 'codex-exec' || meta?.legacyExecHistory === true;
  }

  private captureTranscriptItem(id: string, item: TranscriptItem): PendingTranscriptItem {
    const snapshot = structuredClone(item);
    return { item: snapshot, afterPersist: this.hooks.prepareAppend?.(id, snapshot) };
  }

  private pendingItems(id: string): Map<string, PendingTranscriptItem> {
    let pending = this.pendingTranscript.get(id);
    if (!pending) this.pendingTranscript.set(id, pending = new Map());
    return pending;
  }

  private async appendPendingPrefix(id: string, file: string, through: string): Promise<void> {
    this.assertTranscriptTail(id);
    const pending = this.pendingItems(id);
    for (const [key, entry] of pending) {
      const persisted = await this.externalizeToolItem(id, entry.item);
      entry.item = persisted;
      await this.appendTranscriptRow(id, file, persisted.id, JSON.stringify(persisted));
      pending.delete(key);
      if (!pending.size) this.pendingTranscript.delete(id);
      this.observeTranscriptAppend(id, entry);
      if (key === through) break;
    }
  }

  private observeTranscriptAppend(id: string, { item, afterPersist }: PendingTranscriptItem): void {
    this.hooks.onAppend?.(id, item);
    afterPersist?.();
  }

  private async appendTranscriptRow(id: string, file: string, itemId: string, line: string): Promise<void> {
    const tail = await fs.stat(file).then(s => s.size, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    try {
      await appendLine(file, line);
    } catch (error) {
      await this.invalidateTranscriptSidecar(id);
      // appendFile can reject after writing part of the row. Restore just this write's tail
      // under the same queue so the next append cannot concatenate a retry onto broken JSON.
      try {
        await fs.truncate(file, tail ?? 0);
      } catch (restore: unknown) {
        if (tail !== null || (restore as NodeJS.ErrnoException).code !== 'ENOENT') {
          const damaged = new Error('Transcript append tail could not be restored', { cause: restore });
          this.damagedTranscriptTail.set(id, damaged);
          throw damaged;
        }
      }
      throw error;
    }
    const existing = this.transcriptIndices.get(id);
    if (existing) {
      const startOffset = tail ?? 0;
      const nextStamp = await statTranscriptFile(file);
      if (nextStamp && existing.indexedBytes === startOffset) {
        recordIndexedAppend(existing, itemId, startOffset, Buffer.byteLength(line, 'utf8'), nextStamp);
        this.scheduleSidecarWrite(id, file, existing);
      } else {
        await this.invalidateTranscriptSidecar(id);
      }
    }
  }

  private assertTranscriptTail(id: string): void {
    const failure = this.damagedTranscriptTail.get(id);
    if (failure) throw failure;
  }

  private cancelSidecarWrite(id: string): void {
    const timer = this.sidecarTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.sidecarTimers.delete(id);
    }
  }

  private scheduleSidecarWrite(id: string, transcriptFile: string, index: TranscriptIndexData): void {
    this.cancelSidecarWrite(id);
    const timer = setTimeout(() => {
      this.sidecarTimers.delete(id);
      if (this.transcriptIndices.get(id) !== index) return;
      void this.persistSidecarNow(id, transcriptFile, index);
    }, SIDECAR_DEBOUNCE_MS);
    timer.unref?.();
    this.sidecarTimers.set(id, timer);
  }

  private persistSidecarNow(id: string, transcriptFile: string, index: TranscriptIndexData): Promise<void> {
    const sidecarFile = transcriptIndexPath(transcriptFile);
    const job = writePersistedTranscriptIndex(sidecarFile, index).catch((error) => {
      this.log('debug', `could not persist transcript sidecar for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.sidecarWrites.set(id, job);
    void job.finally(() => {
      if (this.sidecarWrites.get(id) === job) this.sidecarWrites.delete(id);
    });
    return job;
  }

  /** Flushes any debounced `.idx.json` sidecar update for `id` immediately. */
  async flushTranscriptIndex(id: string): Promise<void> {
    assertValidSessionId(id);
    await (this.transcriptWrites.get(id) ?? Promise.resolve());
    const hadTimer = this.sidecarTimers.has(id);
    this.cancelSidecarWrite(id);
    const cached = this.transcriptIndices.get(id);
    if (hadTimer && cached) {
      const file = path.join(this.sessionDir(id), 'transcript.jsonl');
      await this.persistSidecarNow(id, file, cached);
    }
    await (this.sidecarWrites.get(id) ?? Promise.resolve());
  }

  /** Flushes all debounced `.idx.json` sidecars across sessions. */
  async flushTranscriptIndices(): Promise<void> {
    const ids = new Set([...this.sidecarTimers.keys(), ...this.sidecarWrites.keys()]);
    await Promise.all([...ids].map((id) => this.flushTranscriptIndex(id).catch((error) => {
      this.log('debug', `transcript sidecar flush skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    })));
  }

  private async invalidateTranscriptSidecar(id: string): Promise<void> {
    this.cancelSidecarWrite(id);
    this.transcriptIndices.delete(id);
    const sidecarFile = transcriptIndexPath(path.join(this.sessionDir(id), 'transcript.jsonl'));
    await removeWrittenFile(sidecarFile).catch((error) => {
      this.log('debug', `transcript sidecar removal skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async clearTranscriptWriteState(id: string, removeSidecar = true): Promise<void> {
    this.pendingTranscript.delete(id);
    this.damagedTranscriptTail.delete(id);
    if (removeSidecar) {
      await this.invalidateTranscriptSidecar(id);
    } else {
      this.cancelSidecarWrite(id);
      this.transcriptIndices.delete(id);
    }
  }

  private cacheTranscriptIndex(id: string, index: TranscriptIndexData): void {
    this.transcriptIndices.delete(id);
    if (this.transcriptIndices.size >= 64) {
      const oldest = this.transcriptIndices.keys().next().value;
      if (oldest !== undefined) this.transcriptIndices.delete(oldest);
    }
    this.transcriptIndices.set(id, index);
  }

  /** Externalizes a tool item's raw output (>256 KiB UTF-8) into `sessions/<id>/blobs/<sha256>.txt`. */
  private async externalizeToolItem(id: string, item: TranscriptItem): Promise<TranscriptItem> {
    if (item.kind !== 'tool' || typeof item.output !== 'string' || item.outputBlob) return item;
    const bytes = Buffer.byteLength(item.output, 'utf8');
    if (bytes <= TOOL_OUTPUT_BLOB_THRESHOLD) return item;
    const hash = createHash('sha256').update(item.output, 'utf8').digest('hex');
    const blobFile = path.join(this.sessionDir(id), 'blobs', `${hash}.txt`);
    if (!(await exists(blobFile))) {
      await writeText(blobFile, item.output);
    }
    const preview = buildToolOutputPreview(item.output, TOOL_OUTPUT_PREVIEW_BYTES);
    const previewBytes = Buffer.byteLength(preview, 'utf8');
    this.diagnostics?.emit({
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

  private async externalizeTranscriptItems(id: string, items: readonly TranscriptItem[]): Promise<TranscriptItem[]> {
    const out: TranscriptItem[] = [];
    for (const item of items) {
      out.push(await this.externalizeToolItem(id, item));
    }
    return out;
  }

  /** Reads an externalized tool output blob by validated SHA-256 hash, or returns null when absent. */
  async readToolOutputBlob(id: string, hash: string): Promise<string | null> {
    assertValidSessionId(id);
    if (!isValidBlobHash(hash)) throw new Error('Invalid blob hash');
    const blobFile = path.join(this.sessionDir(id), 'blobs', `${hash}.txt`);
    try {
      return await fs.readFile(blobFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Hydrates externalized tool outputs on a list of transcript items (used for export). */
  async hydrateTranscriptToolBlobs(id: string, items: readonly TranscriptItem[]): Promise<TranscriptItem[]> {
    assertValidSessionId(id);
    const out: TranscriptItem[] = [];
    for (const item of items) {
      if (item.kind === 'tool' && item.outputBlob && isValidBlobHash(item.outputBlob.hash)) {
        const full = await this.readToolOutputBlob(id, item.outputBlob.hash).catch((error) => {
          this.log('debug', `tool output blob hydration skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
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
  private async pruneUnreferencedBlobs(id: string, items: readonly TranscriptItem[]): Promise<number> {
    const blobsDir = path.join(this.sessionDir(id), 'blobs');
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
        this.log('debug', `blob cleanup skipped for ${id}/${name}: ${error instanceof Error ? error.message : String(error)}`);
      });
      removed++;
    }
    if (keep.size === 0) {
      await fs.rmdir(blobsDir).catch((error) => {
        this.log('debug', `empty blobs dir cleanup skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return removed;
  }

  /** Capture the existing JSONL prefix before any later appends, without reading the history. */
  transcriptPrefixBytes(id: string): Promise<number> {
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    return this.queueTranscriptWrite(id, async () => {
      try {
        return (await fs.stat(file)).size;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log?.('warn', `could not stat ${file}: ${String(e)}`);
        return 0;
      }
    });
  }

  /** Returns a validated disposable byte-offset index for `transcript.jsonl`, or null if absent. */
  async getTranscriptIndex(id: string): Promise<TranscriptIndexData | null> {
    assertValidSessionId(id);
    await (this.transcriptWrites.get(id) ?? Promise.resolve());
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    const stamp = await statTranscriptFile(file);
    if (!stamp) {
      this.transcriptIndices.delete(id);
      return null;
    }
    const legacyExec = this.hasExecHistory(id);
    const cached = this.transcriptIndices.get(id);
    if (cached && sameStamp(cached.stamp, stamp) && Boolean(cached.legacyExec) === legacyExec) {
      this.cacheTranscriptIndex(id, cached);
      return cached;
    }

    const tLoad = performance.now();
    const sidecarFile = transcriptIndexPath(file);
    const persisted = await readPersistedTranscriptIndex(sidecarFile, stamp, legacyExec);
    if (persisted) {
      const loadMs = Math.round(performance.now() - tLoad);
      this.diagnostics?.emit({
        level: 'debug',
        subsystem: 'storage',
        event: 'store.transcript_index',
        sessionId: id,
        durationMs: loadMs,
        ok: true,
        meta: { hit: 'sidecar', items: persisted.orderedIds.length, bytes: persisted.indexedBytes }
      });
      this.cacheTranscriptIndex(id, persisted);
      return persisted;
    }

    const built = await buildTranscriptIndex(file, this.log, legacyExec);
    if (!built) {
      this.transcriptIndices.delete(id);
      return null;
    }
    const buildMs = Math.round(performance.now() - tLoad);
    await this.persistSidecarNow(id, file, built);
    this.diagnostics?.emit({
      level: buildMs >= 50 ? 'info' : 'debug',
      subsystem: 'storage',
      event: 'store.transcript_index',
      sessionId: id,
      durationMs: buildMs,
      ok: true,
      meta: { hit: 'rebuild', items: built.orderedIds.length, bytes: built.indexedBytes }
    });
    this.cacheTranscriptIndex(id, built);
    return built;
  }

  /**
   * Cheap read-only check for whether `transcript.jsonl` currently exceeds the compaction waste
   * thresholds (`>2x` live byte size or `>1 MiB` wasted bytes), reusing the `.idx.json` sidecar.
   */
  async needsTranscriptCompaction(id: string): Promise<boolean> {
    assertValidSessionId(id);
    if (this.pendingTranscript.get(id)?.size || this.damagedTranscriptTail.has(id)) return false;
    const index = await this.getTranscriptIndex(id);
    if (!index || index.orderedIds.length === 0) return false;
    const bytesBefore = index.stamp.size;
    const liveBytes = computeLiveTranscriptBytes(index);
    const wastedBytes = Math.max(0, bytesBefore - liveBytes);
    return (liveBytes > 0 && bytesBefore > liveBytes * COMPACT_WASTE_RATIO) || wastedBytes > COMPACT_WASTE_BYTES;
  }

  /**
   * Lazily collapses superseded streaming upsert rows in `transcript.jsonl` when file waste
   * exceeds `>2x` live byte size OR `>1 MiB` wasted bytes (unless `force` is set).
   *
   * Serialized under `queueTranscriptWrite(id, ...)`, written atomically via temp+fsync+rename,
   * refreshes the `.idx.json` sidecar, and cleans up unreferenced blobs. Never rewrites while
   * pending streaming appends are buffered.
   */
  async compactTranscript(
    id: string,
    options: { reason?: 'idle' | 'archive' | 'manual'; force?: boolean } = {}
  ): Promise<CompactTranscriptResult> {
    assertValidSessionId(id);
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    return this.queueTranscriptWrite(id, async () => {
      this.assertTranscriptTail(id);
      if (this.pendingTranscript.get(id)?.size) {
        return { compacted: false, bytesBefore: 0, bytesAfter: 0, items: 0, removedBlobs: 0 };
      }
      const stampBefore = await statTranscriptFile(file);
      if (!stampBefore || stampBefore.size === 0) {
        return { compacted: false, bytesBefore: 0, bytesAfter: 0, items: 0, removedBlobs: 0 };
      }
      const t0 = performance.now();
      const legacyExec = this.hasExecHistory(id);
      const sidecarFile = transcriptIndexPath(file);
      let index = this.transcriptIndices.get(id);
      if (!index || !sameStamp(index.stamp, stampBefore) || Boolean(index.legacyExec) !== legacyExec) {
        index = (await readPersistedTranscriptIndex(sidecarFile, stampBefore, legacyExec))
          ?? (await buildTranscriptIndex(file, this.log, legacyExec))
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
      const compactedItems = await this.externalizeTranscriptItems(id, liveItems);
      const serialized = compactedItems.map((item) => ({ id: item.id, json: JSON.stringify(item) }));
      const payload = serialized.length ? `${serialized.map((l) => l.json).join('\n')}\n` : '';
      const bytesAfter = Buffer.byteLength(payload, 'utf8');
      if (!options.force && bytesAfter >= bytesBefore) {
        return { compacted: false, bytesBefore, bytesAfter: bytesBefore, items: compactedItems.length, removedBlobs: 0 };
      }

      this.cancelSidecarWrite(id);
      await writeText(file, payload);
      const stampAfter = await statTranscriptFile(file);
      if (stampAfter) {
        const nextIndex = buildTranscriptIndexFromLines(serialized, stampAfter, legacyExec);
        this.cacheTranscriptIndex(id, nextIndex);
        await this.persistSidecarNow(id, file, nextIndex);
      } else {
        await this.invalidateTranscriptSidecar(id);
      }
      const removedBlobs = await this.pruneUnreferencedBlobs(id, compactedItems);
      const durationMs = Math.round(performance.now() - t0);
      this.diagnostics?.emit({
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
    });
  }

  /**
   * Safely prunes stale native Pi session logs inside `sessions/<id>/pi/` for an archived session
   * without removing `activePiSessionFile` (preserving resume state if the user unarchives) or
   * `subagents/` run logs.
   */
  async pruneArchivedPiLogs(id: string, activePiSessionFile?: string): Promise<PruneArchivedPiLogsResult> {
    assertValidSessionId(id);
    const piDir = path.join(this.sessionDir(id), 'pi');
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(piDir, { withFileTypes: true });
    } catch {
      return { removedFiles: 0, savedBytes: 0 };
    }
    const keepResolved = activePiSessionFile ? path.resolve(activePiSessionFile) : null;
    let removedFiles = 0;
    let savedBytes = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(piDir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        if (keepResolved && path.resolve(fullPath) === keepResolved) continue;
        try {
          const st = await fs.lstat(fullPath);
          await fs.rm(fullPath, { force: true });
          removedFiles++;
          savedBytes += st.size;
        } catch {
          continue;
        }
      } else if (entry.isDirectory() && entry.name.startsWith('prompt-')) {
        await rmrf(fullPath).catch((error) => {
          this.log('debug', `archived pi prompt dir cleanup skipped for ${id}/${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
        });
        removedFiles++;
      }
    }
    if (removedFiles > 0) {
      this.diagnostics?.emit({
        level: 'info',
        subsystem: 'storage',
        event: 'store.pi_logs_pruned',
        sessionId: id,
        ok: true,
        meta: { removedFiles, savedBytes }
      });
    }
    return { removedFiles, savedBytes };
  }

  /** Reads only the requested logical page using the disposable byte-offset index. */
  async readTranscriptPage(id: string, request: { start?: unknown; end?: unknown; limit?: unknown }): Promise<TranscriptPage> {
    const index = await this.getTranscriptIndex(id);
    if (!index || index.orderedIds.length === 0) return { items: [], start: 0, total: 0 };
    const { start, end, total } = resolvePageBounds(index.orderedIds.length, request);
    if (start >= end) return { items: [], start, total };
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    const rawItems = await readIndexedSpans(file, index.spans.slice(start, end));
    return finalizeTranscriptPage(rawItems, start, total);
  }

  /** Reads only the specified byte spans from a session's transcript file. */
  async readTranscriptSpans(id: string, spans: readonly ByteSpan[]): Promise<TranscriptItem[]> {
    assertValidSessionId(id);
    if (spans.length === 0) return [];
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    return readIndexedSpans(file, spans);
  }

  /** Resolves the logical IDs present before `prefixBytes` in `transcript.jsonl`. */
  async readTranscriptPrefixIds(id: string, index: TranscriptIndexData, prefixBytes: number): Promise<Set<string>> {
    assertValidSessionId(id);
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    return readPrefixIds(file, index, prefixBytes);
  }

  async readTranscript(id: string, history?: { prefixBytes: Promise<number>; ids: Set<string> }): Promise<TranscriptItem[]> {
    // A renderer can request the transcript right after a pushed event promised it an item;
    // without this wait the snapshot read can race the pending append and drop that item.
    await (this.transcriptWrites.get(id) ?? Promise.resolve());
    let prefixRows = 0;
    const prefix = history && { bytes: await history.prefixBytes, onRow: () => { prefixRows++; } };
    const rows = await readJsonl<TranscriptItem>(path.join(this.sessionDir(id), 'transcript.jsonl'), { log: this.log }, prefix);
    // Collapse upserts: keep insertion order of first occurrence, latest content.
    const order: string[] = [];
    const byId = new Map<string, TranscriptItem>();
    const recover = this.hasExecHistory(id) ? legacyExecReader() : undefined;
    for (const r of rows) {
      const identity = recover?.(r);
      if (identity) Object.assign(r, identity);
      if (history && prefixRows-- > 0) history.ids.add(r.id);
      if (!byId.has(r.id)) order.push(r.id);
      byId.set(r.id, r);
    }
    return order.map((i) => byId.get(i) as TranscriptItem);
  }

  /** A damaged or unbounded history is viewable, but is not reliable evidence for housekeeping. */
  async readHousekeepTranscript(id: string): Promise<TranscriptItem[]> {
    await (this.transcriptWrites.get(id) ?? Promise.resolve());
    const maxBytes = 64 * 1024 * 1024;
    const file = await fs.open(path.join(this.sessionDir(id), 'transcript.jsonl'), 'r');
    try {
      const initial = await file.stat();
      if (!initial.isFile() || initial.size > maxBytes) throw new Error('Transcript is unavailable or too large to review.');
      const bytes = Buffer.alloc(initial.size);
      let offset = 0;
      while (offset < initial.size) {
        const { bytesRead } = await file.read(bytes, offset, initial.size - offset, offset);
        if (!bytesRead) throw new Error('Transcript changed while reading.');
        offset += bytesRead;
      }
      const current = await file.stat();
      if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs) throw new Error('Transcript changed while reading.');
      const byId = new Map<string, TranscriptItem>();
      const recover = this.hasExecHistory(id) ? legacyExecReader() : undefined;
      for (const line of new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n')) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as TranscriptItem;
        if (!row || typeof row.id !== 'string' || !Number.isFinite(row.ts) || typeof row.kind !== 'string') throw new Error('Transcript is incomplete or damaged.');
        const identity = recover?.(row);
        if (identity) Object.assign(row, identity);
        byId.set(row.id, row);
      }
      return [...byId.values()];
    } finally {
      await file.close();
    }
  }

  /** Rewrites the transcript file from a compacted item list (used after clear). */
  async rewriteTranscript(id: string, items: TranscriptItem[]): Promise<void> {
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    // Behind the append chain: a pending append flushing after the rewrite would resurrect a cleared item.
    // Atomic (temp file, fsync, rename): a crash or failed write mid-rewrite keeps the old transcript.
    const snapshot = structuredClone(items);
    await this.queueTranscriptWrite(id, async () => {
      const replacement = await this.externalizeTranscriptItems(id, snapshot);
      await writeText(file, replacement.map((i) => JSON.stringify(i)).join('\n') + (replacement.length ? '\n' : ''));
      await this.pruneUnreferencedBlobs(id, replacement);
      await this.clearTranscriptWriteState(id, true);
      this.hooks.onRewrite?.(id, replacement);
    });
  }

  /** Controller barrier: an atomic, fsynced whole-file snapshot behind ordinary appenders.
   * Reads fail closed (unlike UI transcript reads); callers retain earlier append failures too.
   * This is not a transaction with sessions.json or the controller's separate receipt journal. */
  async commitTranscript(id: string, items: TranscriptItem[]): Promise<void> {
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    const snapshot = structuredClone(items);
    await this.queueTranscriptWrite(id, async () => {
      this.assertTranscriptTail(id);
      const previous = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const pending = this.pendingTranscript.get(id);
      const prefix = [...(pending?.values() ?? [])].map(({ item }) => item);
      const prepared = await this.externalizeTranscriptItems(id, [...prefix, ...snapshot]);
      const suffix = prepared.map((item) => JSON.stringify(item)).join('\n');
      await writeText(file, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + (suffix ? suffix + '\n' : ''));
      this.pendingTranscript.delete(id);
      await this.invalidateTranscriptSidecar(id);
      for (const entry of pending?.values() ?? []) this.observeTranscriptAppend(id, entry);
      this.hooks.onRewrite?.(id);
    });
  }

  transcriptWritePending(id: string): boolean {
    return this.transcriptWrites.has(id);
  }

  /**
   * File-level revision stamp for `transcript.jsonl` (`size:mtimeMs:ctimeMs`), or `null` when
   * absent/unreadable. Waits for in-flight transcript writes so callers never observe a torn append.
   */
  async transcriptStamp(id: string): Promise<string | null> {
    assertValidSessionId(id);
    await (this.transcriptWrites.get(id) ?? Promise.resolve());
    try {
      const st = await fs.stat(path.join(this.sessionDir(id), 'transcript.jsonl'));
      if (!st.isFile()) return null;
      return `${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}`;
    } catch {
      return null;
    }
  }

  /** Chains a transcript write behind the session's pending ones; the chain never rejects. */
  private queueTranscriptWrite<T>(id: string, run: () => Promise<T>): Promise<T> {
    const next = (this.transcriptWrites.get(id) ?? Promise.resolve()).then(run, run);
    const settled = next.then(() => undefined, () => undefined);
    this.transcriptWrites.set(id, settled);
    void settled.then(() => {
      if (this.transcriptWrites.get(id) === settled) this.transcriptWrites.delete(id);
    });
    return next;
  }

  async readNativeHistory<T>(id: string): Promise<T | null> {
    const file = path.join(this.sessionDir(id), 'native-history.json');
    if (!(await exists(file))) return null;
    return readJson<T | null>(file, null, { log: this.log });
  }

  async writeNativeHistory(id: string, history: unknown): Promise<void> {
    await writeJson(path.join(this.sessionDir(id), 'native-history.json'), history);
  }

  async clearNativeHistory(id: string): Promise<void> {
    await removeWrittenFile(path.join(this.sessionDir(id), 'native-history.json'));
  }

  async readBlob(id: string, name: string): Promise<string | null> {
    const file = path.join(this.sessionDir(id), name);
    if (!(await exists(file))) return null;
    return fs.readFile(file, 'utf8');
  }

  async writeBlob(id: string, name: string, content: string): Promise<string> {
    const file = path.join(this.sessionDir(id), name);
    await writeText(file, content);
    return file;
  }

  async deleteBlob(id: string, name: string): Promise<void> {
    await removeWrittenFile(path.join(this.sessionDir(id), name));
  }
}
