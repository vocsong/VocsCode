/**
 * Structured NDJSON diagnostics sink and redacted support-bundle builder.
 *
 * Lives beside `logs/main.log` (human-readable) and `logs/incidents.jsonl` (60s numeric rollups)
 * with zero SQLite dependency: writes are queued asynchronously with bounded memory backpressure,
 * rotated in fixed-size files, and scrubbed through `redactSecrets` before hitting disk.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeError, redactSecrets, type LogLevel } from './log';
import { writeJson } from './util/fs';

export type DiagnosticLevel = LogLevel;

export type DiagnosticSubsystem =
  | 'boot'
  | 'ipc'
  | 'sqlite'
  | 'storage'
  | 'session'
  | 'worktree'
  | 'harness'
  | 'renderer';

export type DiagnosticMetaValue = string | number | boolean | null;
export type DiagnosticMeta = Record<string, DiagnosticMetaValue>;

export interface DiagnosticEvent {
  ts: string;
  run: string;
  level: DiagnosticLevel;
  subsystem: DiagnosticSubsystem;
  event: string;
  sessionId?: string;
  turnId?: string;
  jobId?: string;
  traceId?: string;
  durationMs?: number;
  ok?: boolean;
  meta?: DiagnosticMeta;
}

export type DiagnosticEventInput = Omit<DiagnosticEvent, 'ts' | 'run'> & { ts?: string };

export interface DiagnosticsLoggerOptions {
  /** Emit `debug` events when true; dropped otherwise. Defaults to false. */
  debug?: boolean;
  /** Maximum bytes per file before rotation. Defaults to 4 MB. */
  maxBytes?: number;
  /** Total files to keep including the active file (`.1` .. `.(maxFiles-1)`). Defaults to 4. */
  maxFiles?: number;
  /** Maximum queued lines in memory before dropping new events and logging a drop counter. Defaults to 512. */
  maxQueueSize?: number;
  /** Stable identifier for this process run; generated when omitted. */
  run?: string;
  /** Optional hook called when disk I/O fails. */
  onError?: (error: unknown) => void;
}

export interface DiagnosticsStats {
  file: string;
  run: string;
  queued: number;
  droppedTotal: number;
}

export interface StorageSummaryEntry {
  name: string;
  kind: 'file' | 'directory';
  bytes: number;
  files?: number;
  truncated?: boolean;
}

export interface DiagnosticsBundle {
  schemaVersion: 1;
  exportedAt: string;
  app: {
    version: string;
    electron: string;
    node: string;
    platform: string;
    arch: string;
    isPackaged: boolean;
    osRelease: string;
    uptimeSec: number;
  };
  storage: {
    totalBytes: number;
    truncated?: boolean;
    entries: StorageSummaryEntry[];
  };
  logs: {
    diagnostics: DiagnosticEvent[];
    incidents: unknown[];
    mainLogTail: string[];
  };
}

export interface DiagnosticsBundleOptions {
  userData: string;
  appVersion: string;
  electronVersion: string;
  isPackaged: boolean;
  diagnostics?: Pick<DiagnosticsLogger, 'flush'>;
  maxDiagnosticLines?: number;
  maxIncidentLines?: number;
  maxMainLogLines?: number;
  maxStorageEntries?: number;
}

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FILES = 4;
const DEFAULT_MAX_QUEUE = 512;
const MAX_FIELD_STRING = 128;
const MAX_META_KEY = 64;
const MAX_META_STRING = 512;
const MAX_META_KEYS = 32;
const DEFAULT_DIAGNOSTIC_LINES = 1000;
const DEFAULT_INCIDENT_LINES = 200;
const DEFAULT_MAIN_LOG_LINES = 500;
const DEFAULT_STORAGE_SCAN_LIMIT = 50_000;
const MAX_DIAGNOSTICS_READ_BYTES = 512 * 1024;
const MAX_INCIDENTS_READ_BYTES = 256 * 1024;
const MAX_MAIN_LOG_READ_BYTES = 128 * 1024;

/**
 * Keys that should never carry raw values in structured diagnostics — even if a caller
 * mistakenly passes prompt text, transcript content, or credentials under these names.
 */
const SENSITIVE_KEY_RE = /^(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer|token|secret|password|passwd|authorization|cookie|private[_-]?key|prompt|user[_-]?prompt|system[_-]?prompt|transcript|transcript[_-]?body|message[_-]?body|raw[_-]?body)$/i;

function capAndRedact(value: string, maxLen: number): string {
  const scrubbed = redactSecrets(value);
  if (scrubbed.length <= maxLen) return scrubbed;
  return `${scrubbed.slice(0, maxLen - 1)}…`;
}

function sanitizeOptionalId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return capAndRedact(trimmed, MAX_FIELD_STRING);
}

export function sanitizeDiagnosticMeta(meta: DiagnosticMeta | undefined): DiagnosticMeta | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const out: DiagnosticMeta = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(meta)) {
    if (count >= MAX_META_KEYS) break;
    if (rawVal === undefined) continue;
    const key = capAndRedact(rawKey.trim(), MAX_META_KEY);
    if (!key) continue;
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[redacted]';
      count++;
      continue;
    }
    if (typeof rawVal === 'string') {
      out[key] = capAndRedact(rawVal, MAX_META_STRING);
      count++;
    } else if (typeof rawVal === 'number') {
      out[key] = Number.isFinite(rawVal) ? rawVal : null;
      count++;
    } else if (typeof rawVal === 'boolean' || rawVal === null) {
      out[key] = rawVal;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[redacted]' : redactDeep(v, depth + 1);
    }
    return out;
  }
  return null;
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * Async, non-blocking, rotating NDJSON diagnostics logger with bounded in-memory backpressure.
 */
export class DiagnosticsLogger {
  readonly file: string;
  readonly run: string;
  private readonly dir: string;
  private readonly debugEnabled: boolean;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxQueueSize: number;
  private readonly onError?: (error: unknown) => void;

  private queue: string[] = [];
  private drainPromise: Promise<void> | null = null;
  private pendingDrops = 0;
  private droppedTotal = 0;
  private currentBytes: number | null = null;
  private dirEnsured = false;
  private closed = false;
  private errorReported = false;

  constructor(dir: string, options: DiagnosticsLoggerOptions = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'diagnostics.jsonl');
    this.debugEnabled = options.debug === true;
    this.maxBytes = Math.max(128, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_MAX_FILES));
    this.maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? DEFAULT_MAX_QUEUE));
    this.run = options.run ?? `run_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    this.onError = options.onError;
  }

  emit(input: DiagnosticEventInput): void {
    if (this.closed) return;
    if (input.level === 'debug' && !this.debugEnabled) return;
    if (this.queue.length >= this.maxQueueSize) {
      this.pendingDrops++;
      this.droppedTotal++;
      this.scheduleDrain();
      return;
    }
    this.queue.push(this.serialize(input));
    this.scheduleDrain();
  }

  /** Times a synchronous or asynchronous operation and emits a single structured span event. */
  async span<T>(
    fields: Omit<DiagnosticEventInput, 'durationMs' | 'ok' | 'level'> & { level?: DiagnosticLevel },
    fn: () => Promise<T> | T
  ): Promise<T> {
    const t0 = performance.now();
    try {
      const value = await fn();
      const durationMs = Math.max(0, Math.round(performance.now() - t0));
      this.emit({
        ...fields,
        level: fields.level ?? 'info',
        durationMs,
        ok: true
      });
      return value;
    } catch (error) {
      const durationMs = Math.max(0, Math.round(performance.now() - t0));
      const detail = error instanceof Error ? error.message : String(error);
      this.emit({
        ...fields,
        level: 'error',
        durationMs,
        ok: false,
        meta: {
          ...fields.meta,
          error: detail
        }
      });
      throw error;
    }
  }

  /** Waits for every currently queued event (and any drop summary) to hit disk. */
  async flush(): Promise<void> {
    this.scheduleDrain();
    while (this.drainPromise) {
      await this.drainPromise;
      if (!this.drainPromise && (this.queue.length > 0 || this.pendingDrops > 0)) {
        this.scheduleDrain();
      }
    }
  }

  /** Drains queued events and prevents further writes after shutdown. */
  async close(): Promise<void> {
    if (this.closed) {
      await this.flush();
      return;
    }
    this.closed = true;
    await this.flush();
  }

  stats(): DiagnosticsStats {
    return {
      file: this.file,
      run: this.run,
      queued: this.queue.length,
      droppedTotal: this.droppedTotal
    };
  }

  private serialize(input: DiagnosticEventInput): string {
    const event: DiagnosticEvent = {
      ts: input.ts ?? new Date().toISOString(),
      run: this.run,
      level: input.level,
      subsystem: input.subsystem,
      event: capAndRedact(input.event, MAX_FIELD_STRING)
    };
    const sessionId = sanitizeOptionalId(input.sessionId);
    const turnId = sanitizeOptionalId(input.turnId);
    const jobId = sanitizeOptionalId(input.jobId);
    const traceId = sanitizeOptionalId(input.traceId);
    if (sessionId) event.sessionId = sessionId;
    if (turnId) event.turnId = turnId;
    if (jobId) event.jobId = jobId;
    if (traceId) event.traceId = traceId;
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)) {
      event.durationMs = Math.max(0, Math.round(input.durationMs));
    }
    if (typeof input.ok === 'boolean') event.ok = input.ok;
    const meta = sanitizeDiagnosticMeta(input.meta);
    if (meta) event.meta = meta;
    return `${JSON.stringify(event)}\n`;
  }

  private scheduleDrain(): void {
    if (this.drainPromise) return;
    if (this.queue.length === 0 && this.pendingDrops === 0) return;
    this.drainPromise = this.drainLoop().finally(() => {
      this.drainPromise = null;
      if (this.queue.length > 0 || this.pendingDrops > 0) {
        this.scheduleDrain();
      }
    });
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length > 0 || this.pendingDrops > 0) {
      if (this.queue.length === 0 && this.pendingDrops > 0) {
        const dropped = this.pendingDrops;
        this.pendingDrops = 0;
        await this.writeLine(this.serialize({
          level: 'warn',
          subsystem: 'storage',
          event: 'diagnostics.dropped',
          ok: false,
          meta: { dropped, maxQueueSize: this.maxQueueSize }
        }));
        continue;
      }

      // Take a bounded batch and flush it while preserving exact rotation boundaries.
      const batch = this.queue.splice(0, 64);
      if (this.pendingDrops > 0) {
        const dropped = this.pendingDrops;
        this.pendingDrops = 0;
        batch.push(this.serialize({
          level: 'warn',
          subsystem: 'storage',
          event: 'diagnostics.dropped',
          ok: false,
          meta: { dropped, maxQueueSize: this.maxQueueSize }
        }));
      }
      await this.writeBatch(batch);
    }
  }

  private async ensureReady(): Promise<void> {
    if (!this.dirEnsured) {
      await fs.mkdir(this.dir, { recursive: true });
      this.dirEnsured = true;
    }
    if (this.currentBytes === null) {
      try {
        const st = await fs.stat(this.file);
        this.currentBytes = st.size;
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
        this.currentBytes = 0;
      }
    }
  }

  private async rotate(): Promise<void> {
    if (this.maxFiles <= 1) {
      await fs.rm(this.file, { force: true });
      this.currentBytes = 0;
      return;
    }
    await fs.rm(`${this.file}.${this.maxFiles - 1}`, { force: true });
    for (let i = this.maxFiles - 2; i >= 0; i--) {
      const from = i === 0 ? this.file : `${this.file}.${i}`;
      const to = `${this.file}.${i + 1}`;
      try {
        await fs.rename(from, to);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
      }
    }
    this.currentBytes = 0;
  }

  private async writeBatch(lines: string[]): Promise<void> {
    try {
      await this.ensureReady();
      let chunk = '';
      let chunkBytes = 0;
      const flushChunk = async (): Promise<void> => {
        if (!chunk) return;
        await fs.appendFile(this.file, chunk, { encoding: 'utf8', mode: 0o600 });
        this.currentBytes = (this.currentBytes ?? 0) + chunkBytes;
        chunk = '';
        chunkBytes = 0;
      };
      for (const line of lines) {
        const lineBytes = Buffer.byteLength(line, 'utf8');
        const current = (this.currentBytes ?? 0) + chunkBytes;
        if (current > 0 && current + lineBytes > this.maxBytes) {
          await flushChunk();
          await this.rotate();
        }
        chunk += line;
        chunkBytes += lineBytes;
      }
      await flushChunk();
      this.errorReported = false;
    } catch (error) {
      // Never retain an unbounded backlog on a broken or read-only disk.
      this.currentBytes = null;
      this.dirEnsured = false;
      this.droppedTotal += lines.length;
      if (!this.errorReported) {
        this.errorReported = true;
        this.onError?.(error);
      }
    }
  }

  private async writeLine(line: string): Promise<void> {
    await this.writeBatch([line]);
  }
}

/** Reads up to the last `maxBytes` of a UTF-8 file, dropping any partial leading line. */
async function readTailLines(file: string, maxLines: number, maxBytes: number): Promise<string[]> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(file, 'r');
    const st = await handle.stat();
    if (!st.isFile() || st.size === 0) return [];
    const readBytes = Math.min(st.size, maxBytes);
    const startOffset = st.size - readBytes;
    const buffer = Buffer.alloc(readBytes);
    let offset = 0;
    while (offset < readBytes) {
      const { bytesRead } = await handle.read(buffer, offset, readBytes - offset, startOffset + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    let text = buffer.subarray(0, offset).toString('utf8');
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    }
    const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
    return lines.length > maxLines ? lines.slice(-maxLines) : lines;
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return [];
    return [];
  } finally {
    if (handle) await handle.close();
  }
}

async function readTailAcrossRotated(baseFile: string, maxLines: number, maxBytes: number): Promise<string[]> {
  const active = await readTailLines(baseFile, maxLines, maxBytes);
  if (active.length >= maxLines) return active.slice(-maxLines);
  const remaining = maxLines - active.length;
  const previous = await readTailLines(`${baseFile}.1`, remaining, maxBytes);
  return [...previous, ...active].slice(-maxLines);
}

function parseRedactedJsonLines(lines: string[]): unknown[] {
  const parsed: unknown[] = [];
  for (const line of lines) {
    try {
      const raw: unknown = JSON.parse(line);
      parsed.push(redactDeep(raw));
    } catch {
      continue;
    }
  }
  return parsed;
}

function isDiagnosticEvent(value: unknown): value is DiagnosticEvent {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.ts === 'string'
    && typeof candidate.run === 'string'
    && typeof candidate.level === 'string'
    && typeof candidate.subsystem === 'string'
    && typeof candidate.event === 'string';
}

async function measureDirectory(
  dir: string,
  budget: { remaining: number }
): Promise<{ bytes: number; files: number; truncated: boolean }> {
  let bytes = 0;
  let files = 0;
  let truncated = false;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (budget.remaining <= 0) {
        truncated = true;
        return { bytes, files, truncated };
      }
      budget.remaining--;
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = await fs.lstat(fullPath);
          bytes += st.size;
          files++;
        } catch {
          continue;
        }
      }
    }
  }
  return { bytes, files, truncated };
}

/**
 * Summarizes top-level `<userData>` storage footprint (file and directory byte totals only).
 * Never reads file contents or exposes per-session filenames, titles, prompts, or secrets.
 */
async function summarizeUserDataStorage(
  userData: string,
  maxScanEntries = DEFAULT_STORAGE_SCAN_LIMIT
): Promise<DiagnosticsBundle['storage']> {
  const entries: StorageSummaryEntry[] = [];
  let totalBytes = 0;
  let anyTruncated = false;
  const budget = { remaining: Math.max(100, maxScanEntries) };

  let topLevel: import('node:fs').Dirent[];
  try {
    topLevel = await fs.readdir(userData, { withFileTypes: true });
  } catch {
    return { totalBytes: 0, entries: [] };
  }

  for (const entry of topLevel) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(userData, entry.name);
    if (entry.isFile()) {
      try {
        const st = await fs.lstat(fullPath);
        totalBytes += st.size;
        entries.push({ name: entry.name, kind: 'file', bytes: st.size });
      } catch {
        continue;
      }
    } else if (entry.isDirectory()) {
      const measured = await measureDirectory(fullPath, budget);
      totalBytes += measured.bytes;
      if (measured.truncated) anyTruncated = true;
      entries.push({
        name: entry.name,
        kind: 'directory',
        bytes: measured.bytes,
        files: measured.files,
        ...(measured.truncated ? { truncated: true } : {})
      });
    }
  }

  entries.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  return {
    totalBytes,
    ...(anyTruncated ? { truncated: true } : {}),
    entries
  };
}

/**
 * Builds a redacted, self-contained JSON diagnostics bundle for troubleshooting.
 * Never reads transcripts, prompts, settings, or credentials.
 */
export async function buildDiagnosticsBundle(options: DiagnosticsBundleOptions): Promise<DiagnosticsBundle> {
  if (options.diagnostics) {
    await options.diagnostics.flush();
  }
  const logsDir = path.join(options.userData, 'logs');
  const maxDiagnosticLines = options.maxDiagnosticLines ?? DEFAULT_DIAGNOSTIC_LINES;
  const maxIncidentLines = options.maxIncidentLines ?? DEFAULT_INCIDENT_LINES;
  const maxMainLogLines = options.maxMainLogLines ?? DEFAULT_MAIN_LOG_LINES;

  const [diagLines, incidentLines, mainLines, storage] = await Promise.all([
    readTailAcrossRotated(path.join(logsDir, 'diagnostics.jsonl'), maxDiagnosticLines, MAX_DIAGNOSTICS_READ_BYTES),
    readTailAcrossRotated(path.join(logsDir, 'incidents.jsonl'), maxIncidentLines, MAX_INCIDENTS_READ_BYTES),
    readTailLines(path.join(logsDir, 'main.log'), maxMainLogLines, MAX_MAIN_LOG_READ_BYTES),
    summarizeUserDataStorage(options.userData, options.maxStorageEntries)
  ]);

  const diagnostics = parseRedactedJsonLines(diagLines).filter(isDiagnosticEvent);
  const incidents = parseRedactedJsonLines(incidentLines);
  const mainLogTail = mainLines.map((line) => redactSecrets(line));

  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    app: {
      version: options.appVersion,
      electron: options.electronVersion,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      isPackaged: options.isPackaged,
      osRelease: os.release(),
      uptimeSec: Math.round(process.uptime())
    },
    storage,
    logs: {
      diagnostics,
      incidents,
      mainLogTail
    }
  };
}

/** Builds and writes a redacted diagnostics bundle to `targetPath` (must be user-chosen via native dialog). */
export async function exportDiagnosticsBundle(
  options: DiagnosticsBundleOptions,
  targetPath: string
): Promise<{ path: string; bytes: number }> {
  const bundle = await buildDiagnosticsBundle(options);
  const payload = `${JSON.stringify(bundle, null, 2)}\n`;
  await writeJson(targetPath, bundle, { mode: 0o600, serialized: payload });
  return { path: targetPath, bytes: Buffer.byteLength(payload, 'utf8') };
}

export function describeDiagnosticsError(error: unknown): string {
  return redactSecrets(describeError(error));
}
