import path from 'node:path';
import { sanitizePersistedContextUsage } from '../shared/compaction';
import type { SessionMeta, TranscriptItem } from '../shared/types';
import type { Logger } from './log';
import { appendLine, ensureDir, exists, readJson, readJsonl, removeWrittenFile, rmrf, writeJson, writeText } from './util/fs';
import { promises as fs } from 'node:fs';

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
const IMPORT_CONTEXT_FILE = 'fork-context.md';

function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID_RE.test(id);
}

function assertValidSessionId(id: string): void {
  if (!isValidSessionId(id)) throw new Error('Invalid session ID');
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
  private byId = new Map<string, { session: SessionMeta; order: number }>();
  private nextOrder = 0;
  // Hide a staged delete from mutations, but keep its row and order in desktop reads until commit.
  private pendingDeletes = new Map<string, { committed: boolean }>();
  private importTakeovers = new Set<string>();
  private deferredTakeoverUpserts = new Map<string, Promise<void>>();
  private writeQueue: Promise<void> = Promise.resolve();
  /** One shared generation waiting to start, in addition to any in-flight snapshot. */
  private pendingIndexWrite: Promise<void> | null = null;
  /** Per-session transcript write chain: reads and rewrites wait for in-flight appends to land first. */
  private transcriptWrites = new Map<string, Promise<void>>();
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

  constructor(userData: string, log: Logger = () => undefined) {
    this.root = path.join(userData, 'sessions');
    this.indexFile = path.join(userData, 'sessions.json');
    this.log = log;
  }

  async load(): Promise<SessionMeta[]> {
    await ensureDir(this.root);
    const loaded = await readJson<SessionMeta[]>(this.indexFile, [], { log: this.log });
    // A valid-JSON but wrong-shaped file must not abort boot; fall back to an empty index.
    if (!Array.isArray(loaded)) this.log('warn', `${this.indexFile} is not a session list; starting with no sessions`);
    this.sessions = Array.isArray(loaded)
      ? loaded.filter((s): s is SessionMeta => !!s && typeof s === 'object' && isValidSessionId(s.id))
      : [];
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
    this.byId.clear();
    this.nextOrder = this.sessions.length;
    this.sessions.forEach((session, i) => {
      if (!this.byId.has(session.id)) this.byId.set(session.id, { session, order: this.sessions.length - i });
    });
    if (sanitizedContext) await this.flushIndex();
    this.log('info', `loaded ${this.sessions.length} session(s)${reset ? `; ${reset} were still running at the last shutdown and are now idle` : ''}${sanitizedContext ? `; cleared inflated context count on ${sanitizedContext} claude session(s)` : ''}`);
    return this.sessions;
  }

  list(): SessionMeta[] {
    return this.pendingDeletes.size || this.importTakeovers.size
      ? this.sessions.filter(({ id }) => !this.hiddenFromMutations(id))
      : this.sessions;
  }

  get(id: string): SessionMeta | undefined {
    return this.hiddenFromMutations(id) ? undefined : this.byId.get(id)?.session;
  }

  private hiddenFromMutations(id: string): boolean {
    return this.pendingDeletes.has(id) || this.importTakeovers.has(id);
  }

  indexSessions(): readonly SessionMeta[] {
    return this.sessions;
  }

  indexRow(id: string): { session: SessionMeta; order: number } | undefined {
    return this.byId.get(id);
  }

  private insert(meta: SessionMeta): void {
    this.sessions.unshift(meta);
    this.byId.set(meta.id, { session: meta, order: ++this.nextOrder });
  }

  sessionDir(id: string): string {
    assertValidSessionId(id);
    return path.join(this.root, id);
  }

  async upsert(meta: SessionMeta): Promise<void> {
    assertValidSessionId(meta.id);
    const { id } = meta;
    if ((this.imports.get(id) === 'running' && this.importTakeovers.has(id)) || this.deferredTakeoverUpserts.has(id)) {
      // Wait out the swap or rollback, without letting subsequent upserts overtake deferred ones.
      const write = this.queueSessionLifecycle(id, () => this.upsertIndex(meta));
      this.deferredTakeoverUpserts.set(id, write);
      try {
        await write;
      } finally {
        if (this.deferredTakeoverUpserts.get(id) === write) this.deferredTakeoverUpserts.delete(id);
      }
      return;
    }
    return this.upsertIndex(meta);
  }

  private async upsertIndex(meta: SessionMeta): Promise<void> {
    const idx = this.sessions.findIndex((s) => s.id === meta.id);
    if (idx >= 0 && !this.hiddenFromMutations(meta.id)) {
      const existing = this.byId.get(meta.id);
      if (!existing) throw new Error(`Missing session index row for ${meta.id}`);
      this.sessions[idx] = meta;
      this.byId.set(meta.id, { session: meta, order: existing.order });
    } else {
      // A later upsert wins, including when both calls share one index write.
      this.pendingDeletes.delete(meta.id);
      this.importTakeovers.delete(meta.id);
      if (idx >= 0) this.sessions.splice(idx, 1);
      this.insert(meta);
    }
    await this.flushIndex();
  }

  /** Publish a staged patch only after the index commits. The caller reserves the affected fields. */
  async commitSessionPatch(current: SessionMeta, patch: Partial<SessionMeta>): Promise<void> {
    const run = this.writeQueue.then(async () => {
      if (this.get(current.id) !== current) throw new Error('Session changed before the update could be saved');
      const snapshot = this.sessions.map((meta) => (meta === current ? { ...meta, ...patch } : meta));
      await writeJson(this.indexFile, this.persistedSnapshot(snapshot));
      Object.assign(current, patch);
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
        const files = [
          ['transcript.jsonl', items.map((item) => JSON.stringify(item)).join('\n') + '\n'],
          [IMPORT_CONTEXT_FILE, context],
        ] as const;
        if (this.importTakeovers.has(meta.id)) {
          try {
            await this.queueTranscriptWrite(meta.id, () => this.replaceCommittedImport(meta, dir, files));
          } finally {
            this.importTakeovers.delete(meta.id);
          }
        } else {
          try {
            for (const [name, text] of files) await writeText(path.join(dir, name), text);
            await this.publishImport(meta, false);
          } catch (error) {
            await rmrf(dir).catch(() => undefined);
            throw error;
          }
        }
        this.hooks.onRewrite?.(meta.id);
      });
    } finally {
      this.imports.delete(meta.id);
    }
  }

  private publishImport(meta: SessionMeta, takeover: boolean): Promise<void> {
    // Do not expose the new metadata to concurrent snapshots until its index write succeeds.
    const publish = this.writeQueue.then(async () => {
      const rest = takeover ? this.sessions.filter(({ id }) => id !== meta.id) : this.sessions;
      await writeJson(this.indexFile, this.persistedSnapshot([meta, ...rest]));
      if (takeover) this.sessions = this.sessions.filter(({ id }) => id !== meta.id);
      this.insert(meta);
    });
    this.writeQueue = publish.catch(() => undefined);
    return publish;
  }

  /** The old directory still belongs to the committed row. Stage and undo only these two files.
   * This handles returned I/O errors in-process, not a crash spanning file swaps and index commit. */
  private async replaceCommittedImport(meta: SessionMeta, dir: string, files: readonly (readonly [string, string])[]): Promise<void> {
    const scratch = await fs.mkdtemp(path.join(this.root, '.import-'));
    const installed: { target: string; backup: string | undefined }[] = [];
    let retainBackup = false;
    try {
      for (const [name, text] of files) await writeText(path.join(scratch, name), text);
      const swaps = [];
      for (const [name] of files) {
        const target = path.join(dir, name);
        const staged = path.join(scratch, name);
        const saved = path.join(scratch, `${name}.original`);
        const backup = await fs.copyFile(target, saved).then(() => saved, (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        if (backup && process.platform !== 'win32') await fs.chmod(staged, (await fs.stat(backup)).mode & 0o7777);
        swaps.push({ target, staged, backup });
      }
      await ensureDir(dir);
      for (const { target, staged, backup } of swaps) {
        await fs.rename(staged, target);
        installed.push({ target, backup });
      }
      await this.publishImport(meta, true);
    } catch (error) {
      for (const { target, backup } of installed.reverse()) {
        try {
          if (backup) await fs.rename(backup, target);
          else await fs.rm(target, { force: true });
        } catch (rollbackError) {
          retainBackup = true;
          this.log('error', `cannot restore ${target} after failed import; retained staging at ${scratch}: ${String(rollbackError)}`);
        }
      }
      throw error;
    } finally {
      if (!retainBackup) await rmrf(scratch).catch((error) => {
        this.log('warn', `cannot clean private import staging ${scratch}: ${String(error)}`);
      });
    }
  }

  /**
   * Writes the index back after something outside the store changed a meta it already holds —
   * the load-time usage repair corrects `usage` in place on the live list.
   */
  async persist(): Promise<void> {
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
      return changed;
    });
  }

  async remove(id: string, onCommit?: () => void): Promise<void> {
    assertValidSessionId(id);
    await this.queueSessionLifecycle(id, async () => {
      const attempt = { committed: false };
      const staged = this.byId.has(id);
      if (staged) this.pendingDeletes.set(id, attempt);
      await this.flushIndex();
      if (staged && !attempt.committed) return; // A later upsert owns the row and directory.
      if (attempt.committed) onCommit?.();
      await (this.transcriptWrites.get(id) ?? Promise.resolve()).catch(() => undefined);
      this.transcriptWrites.delete(id);
      await rmrf(this.sessionDir(id));
      this.hooks.onRemove?.(id);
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

  /** Strip ephemeral live fields before persisting `sessions.json`. */
  private persistedSnapshot(list: readonly SessionMeta[]): SessionMeta[] {
    return list.map((s) => {
      const { ongoing: _ongoing, pullRequest: _pullRequest, ...rest } = s;
      return structuredClone(rest);
    });
  }

  private flushIndex(): Promise<void> {
    // Synchronous bursts and updates during a write share the next snapshot's promise.
    if (this.pendingIndexWrite) return this.pendingIndexWrite;
    const run = this.writeQueue.then(async () => {
      this.pendingIndexWrite = null;
      const deletes = new Map(this.pendingDeletes);
      const list = deletes.size ? this.sessions.filter(({ id }) => !deletes.has(id)) : this.sessions;
      try {
        // writeJson serializes after asynchronous filesystem work; detach nested mutable meta now.
        await writeJson(this.indexFile, this.persistedSnapshot(list));
      } catch (error) {
        for (const [id, attempt] of deletes) {
          if (this.pendingDeletes.get(id) !== attempt) continue;
          this.pendingDeletes.delete(id);
          // The queued import may replace the directory, but the old index row still owns its
          // place in desktop reads and subsequent writes until the replacement commits.
          if (this.imports.get(id) === 'queued') this.importTakeovers.add(id);
        }
        throw error;
      }
      const committed = new Set<string>();
      for (const [id, attempt] of deletes) {
        if (this.pendingDeletes.get(id) !== attempt) continue;
        this.pendingDeletes.delete(id);
        this.importTakeovers.delete(id);
        this.byId.delete(id);
        attempt.committed = true;
        committed.add(id);
      }
      if (committed.size) this.sessions = this.sessions.filter(({ id }) => !committed.has(id));
    });
    this.pendingIndexWrite = run;
    // Reject this generation's callers visibly, without blocking queued or future generations.
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  async appendTranscript(id: string, item: TranscriptItem): Promise<void> {
    const afterPersist = this.hooks.prepareAppend?.(id, item);
    const run = this.queueTranscriptWrite(id, () => appendLine(path.join(this.sessionDir(id), 'transcript.jsonl'), JSON.stringify(item)));
    await run;
    this.hooks.onAppend?.(id, item);
    afterPersist?.();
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

  async readTranscript(id: string, history?: { prefixBytes: Promise<number>; ids: Set<string> }): Promise<TranscriptItem[]> {
    // A renderer can request the transcript right after a pushed event promised it an item;
    // without this wait the snapshot read can race the pending append and drop that item.
    await (this.transcriptWrites.get(id) ?? Promise.resolve());
    const prefix = history && { bytes: await history.prefixBytes, onRow: (item: TranscriptItem) => history.ids.add(item.id) };
    const rows = await readJsonl<TranscriptItem>(path.join(this.sessionDir(id), 'transcript.jsonl'), { log: this.log }, prefix);
    // Collapse upserts: keep insertion order of first occurrence, latest content.
    const order: string[] = [];
    const byId = new Map<string, TranscriptItem>();
    for (const r of rows) {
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
      for (const line of new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n')) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as TranscriptItem;
        if (!row || typeof row.id !== 'string' || !Number.isFinite(row.ts) || typeof row.kind !== 'string') throw new Error('Transcript is incomplete or damaged.');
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
    await this.queueTranscriptWrite(id, () => writeText(file, items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : '')));
    this.hooks.onRewrite?.(id, items);
  }

  /** Controller barrier: an atomic, fsynced whole-file snapshot behind ordinary appenders.
   * Reads fail closed (unlike UI transcript reads); callers retain earlier append failures too.
   * This is not a transaction with sessions.json or the controller's separate receipt journal. */
  async commitTranscript(id: string, items: TranscriptItem[]): Promise<void> {
    const file = path.join(this.sessionDir(id), 'transcript.jsonl');
    const suffix = items.map((item) => JSON.stringify(item)).join('\n');
    await this.queueTranscriptWrite(id, async () => {
      const previous = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      await writeText(file, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + (suffix ? suffix + '\n' : ''));
    });
    this.hooks.onRewrite?.(id);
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
    if (name === IMPORT_CONTEXT_FILE && this.importTakeovers.has(id)) await this.transcriptWrites.get(id);
    if (!(await exists(file))) return null;
    return fs.readFile(file, 'utf8');
  }

  async writeBlob(id: string, name: string, content: string): Promise<string> {
    const file = path.join(this.sessionDir(id), name);
    if (name === IMPORT_CONTEXT_FILE) await this.queueTranscriptWrite(id, () => writeText(file, content));
    else await writeText(file, content);
    return file;
  }

  async deleteBlob(id: string, name: string): Promise<void> {
    const file = path.join(this.sessionDir(id), name);
    if (name === IMPORT_CONTEXT_FILE) await this.queueTranscriptWrite(id, () => removeWrittenFile(file));
    else await removeWrittenFile(file);
  }
}
