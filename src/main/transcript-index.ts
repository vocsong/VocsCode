/**
 * Disposable byte-offset index for `transcript.jsonl` files.
 *
 * The JSONL file remains the sole source of truth. This index records each logical item's
 * first-occurrence order and the byte offset + length of its latest valid record so paged reads
 * decode only the requested window instead of reading and parsing the entire file.
 */
import { promises as fs } from 'node:fs';
import {
  TRANSCRIPT_PAGE_DEFAULT,
  TRANSCRIPT_PAGE_MAX,
  TRANSCRIPT_PAGE_MAX_BYTES,
  trimItemForRemote,
  type TranscriptPage
} from '../shared/transcript-page';
import type { TranscriptItem } from '../shared/types';
import type { Logger } from './log';

export interface TranscriptFileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface ByteSpan {
  offset: number;
  length: number;
  recovered?: Pick<TranscriptItem, 'id' | 'ts'>;
}

/** Older Codex Exec logs reused item_N across turns. Recover only collisions, in file order.
 * The original clock time is lost for those rows, so bound it by the last known turn/user time. */
export function legacyExecReader() {
  const firstTurn = new Map<string, string>();
  let turn = '';
  let floor = 0;
  return (row: TranscriptItem): ByteSpan['recovered'] => {
    if (row.kind === 'turn' || (row.kind === 'user' && row.queuedAs !== 'queue')) {
      // A crash may leave no footer. A queued prompt can be recorded even when busy Exec rejects it.
      turn = row.id;
      floor = row.ts;
      return;
    }
    if (!/^item_\d+$/.test(row.id)) return;
    if (!firstTurn.has(row.id)) firstTurn.set(row.id, turn);
    if (firstTurn.get(row.id) === turn) return;
    return { id: `exec_${turn}_${row.id}`, ts: Math.max(floor, row.ts) };
  };
}

export interface TranscriptIndexData {
  /** Logical item IDs in first-occurrence order. */
  orderedIds: string[];
  /** Latest byte span for each slot in `orderedIds`. */
  spans: ByteSpan[];
  /** Fast O(1) slot lookup by item ID. */
  slotById: Map<string, number>;
  /** File metadata when this index was built or last updated. */
  stamp: TranscriptFileStamp;
  /** Byte offset immediately after the last newline-terminated record indexed. */
  indexedBytes: number;
  /** Number of unparsable lines skipped when the index was built. */
  skipped: number;
  /** Logical IDs that appeared within a specific prefix byte boundary, if queried. */
  prefixCache?: { bytes: number; ids: Set<string> };
  legacyExec?: boolean;
}

/** Merge nearby byte spans into a single positioned read to minimize syscalls. */
const COALESCE_GAP_BYTES = 8 * 1024;
const MAX_COALESCED_READ_BYTES = 256 * 1024;
const encoder = new TextEncoder();

export function sameStamp(a: TranscriptFileStamp, b: TranscriptFileStamp): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export function stampOfStat(st: { size: number; mtimeMs: number; ctimeMs: number }): TranscriptFileStamp {
  return { size: st.size, mtimeMs: Math.trunc(st.mtimeMs), ctimeMs: Math.trunc(st.ctimeMs) };
}

export async function statTranscriptFile(file: string): Promise<TranscriptFileStamp | null> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return null;
    return stampOfStat(st);
  } catch {
    return null;
  }
}

/** Fast extraction of a top-level string `"id"` property from a UTF-8 JSON line buffer, validated by JSON.parse. */
function parseLineId(raw: string, recover?: ReturnType<typeof legacyExecReader>, span?: ByteSpan): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as TranscriptItem;
    if (!parsed || typeof parsed.id !== 'string') return null;
    const recovered = recover?.(parsed);
    if (span && recovered) span.recovered = recovered;
    return recovered?.id ?? parsed.id;
  } catch {
    return null;
  }
}

/**
 * Builds a fresh byte-offset index for `file` by scanning its raw UTF-8 bytes line by line.
 * Returns null when the file does not exist.
 */
export async function buildTranscriptIndex(file: string, log?: Logger, legacyExec = false): Promise<TranscriptIndexData | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'r');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log?.('warn', `could not read ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const stamp = stampOfStat(st);
    const orderedIds: string[] = [];
    const spans: ByteSpan[] = [];
    const slotById = new Map<string, number>();
    const recover = legacyExec ? legacyExecReader() : undefined;
    let skipped = 0;

    if (st.size === 0) {
      return { orderedIds, spans, slotById, stamp, indexedBytes: 0, skipped: 0 };
    }

    const buf = Buffer.allocUnsafe(st.size);
    let totalRead = 0;
    while (totalRead < st.size) {
      const { bytesRead } = await handle.read(buf, totalRead, st.size - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    let offset = 0;
    let validEndOffset = 0;
    while (offset < totalRead) {
      const nl = buf.indexOf(0x0a, offset);
      const lineEnd = nl === -1 ? totalRead : nl;
      const nextOffset = nl === -1 ? totalRead : nl + 1;
      const lineLen = lineEnd - offset;
      if (lineLen > 0) {
        const text = buf.toString('utf8', offset, lineEnd);
        if (text.trim().length > 0) {
          const span: ByteSpan = { offset, length: lineLen };
          const id = parseLineId(text, recover, span);
          if (id !== null) {
            const existing = slotById.get(id);
            if (existing !== undefined) {
              spans[existing] = span;
            } else {
              slotById.set(id, orderedIds.length);
              orderedIds.push(id);
              spans.push(span);
            }
            validEndOffset = nextOffset;
          } else {
            skipped++;
          }
        } else {
          validEndOffset = nextOffset;
        }
      } else {
        validEndOffset = nextOffset;
      }
      offset = nextOffset;
    }

    if (skipped > 0) {
      log?.('warn', `${file}: skipped ${skipped} unparsable line(s) out of ${orderedIds.length + skipped}`);
    }

    return { orderedIds, spans, slotById, stamp, indexedBytes: validEndOffset, skipped, legacyExec };
  } finally {
    await handle.close();
  }
}

/** Records a newly appended valid JSONL line in O(1) without re-reading the file. */
export function recordIndexedAppend(
  index: TranscriptIndexData,
  itemId: string,
  offset: number,
  byteLength: number,
  stamp: TranscriptFileStamp
): void {
  const span: ByteSpan = { offset, length: byteLength };
  const existing = index.slotById.get(itemId);
  if (existing !== undefined) {
    index.spans[existing] = span;
  } else {
    index.slotById.set(itemId, index.orderedIds.length);
    index.orderedIds.push(itemId);
    index.spans.push(span);
  }
  index.stamp = stamp;
  index.indexedBytes = offset + byteLength + 1; // +1 for trailing '\n'
}

/**
 * Reads and parses ONLY the requested `ByteSpan`s from `file` using coalesced positioned reads.
 * Returns parsed items aligned to `spans`.
 */
export async function readIndexedSpans(file: string, spans: readonly ByteSpan[]): Promise<TranscriptItem[]> {
  if (spans.length === 0) return [];

  // Sort by byte offset for coalesced sequential I/O while keeping original slot order.
  const order = spans.map((span, idx) => ({ span, idx })).sort((a, b) => a.span.offset - b.span.offset);
  const groups: Array<{ start: number; end: number; entries: Array<{ span: ByteSpan; idx: number }> }> = [];
  for (const entry of order) {
    const entryStart = entry.span.offset;
    const entryEnd = entryStart + entry.span.length;
    const last = groups[groups.length - 1];
    if (
      last &&
      entryStart >= last.end &&
      entryStart - last.end <= COALESCE_GAP_BYTES &&
      entryEnd - last.start <= MAX_COALESCED_READ_BYTES
    ) {
      last.end = Math.max(last.end, entryEnd);
      last.entries.push(entry);
    } else {
      groups.push({ start: entryStart, end: entryEnd, entries: [entry] });
    }
  }

  const results: TranscriptItem[] = [];
  const handle = await fs.open(file, 'r');
  try {
    for (const group of groups) {
      const totalBytes = group.end - group.start;
      const buf = Buffer.allocUnsafe(totalBytes);
      let readSoFar = 0;
      while (readSoFar < totalBytes) {
        const { bytesRead } = await handle.read(buf, readSoFar, totalBytes - readSoFar, group.start + readSoFar);
        if (bytesRead === 0) break;
        readSoFar += bytesRead;
      }
      for (const { span, idx } of group.entries) {
        const relStart = span.offset - group.start;
        const relEnd = Math.min(readSoFar, relStart + span.length);
        const text = buf.toString('utf8', relStart, relEnd).trim();
        const row = JSON.parse(text) as TranscriptItem;
        results[idx] = span.recovered ? Object.assign(row, span.recovered) : row;
      }
    }
  } finally {
    await handle.close();
  }
  return results;
}

/** Computes exact [start, end) window bounds matching `transcriptPage()`. */
export function resolvePageBounds(
  total: number,
  request: { start?: unknown; end?: unknown; limit?: unknown }
): { start: number; end: number; total: number } {
  const int = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  const end = Math.min(total, Math.max(0, int(request.end, total)));
  const limit = Math.min(TRANSCRIPT_PAGE_MAX, Math.max(1, int(request.limit, TRANSCRIPT_PAGE_DEFAULT)));
  const wanted = int(request.start, end - limit);
  const start = Math.max(0, end - TRANSCRIPT_PAGE_MAX, Math.min(end, wanted));
  return { start, end, total };
}

/** Applies remote item trimming and the 512 KiB tail-first frame budget identically to `transcriptPage()`. */
export function finalizeTranscriptPage(rawWindow: readonly TranscriptItem[], start: number, total: number): TranscriptPage {
  const trimmed = rawWindow.map(trimItemForRemote);
  if (trimmed.length === 0) return { items: trimmed, start, total };
  let used = 0;
  let first = trimmed.length - 1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const item = trimmed[i];
    if (!item) continue;
    const bytes = encoder.encode(JSON.stringify(item)).byteLength;
    if (i < trimmed.length - 1 && used + bytes > TRANSCRIPT_PAGE_MAX_BYTES) break;
    used += bytes;
    first = i;
  }
  return { items: trimmed.slice(first), start: start + first, total };
}

/**
 * Reads logical IDs whose first record fell inside `prefixBytes` of `file`, caching per byte boundary.
 */
export async function readPrefixIds(file: string, index: TranscriptIndexData, prefixBytes: number): Promise<Set<string>> {
  if (prefixBytes <= 0) return new Set();
  if (prefixBytes >= index.stamp.size) return new Set(index.orderedIds);
  if (index.prefixCache && index.prefixCache.bytes === prefixBytes) return index.prefixCache.ids;

  const ids = new Set<string>();
  const recover = index.legacyExec ? legacyExecReader() : undefined;
  const handle = await fs.open(file, 'r');
  try {
    const len = Math.min(prefixBytes, index.stamp.size);
    const buf = Buffer.allocUnsafe(len);
    let totalRead = 0;
    while (totalRead < len) {
      const { bytesRead } = await handle.read(buf, totalRead, len - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    let offset = 0;
    while (offset < totalRead) {
      const nl = buf.indexOf(0x0a, offset);
      const lineEnd = nl === -1 ? totalRead : nl;
      const nextOffset = nl === -1 ? totalRead : nl + 1;
      if (lineEnd > offset) {
        const id = parseLineId(buf.toString('utf8', offset, lineEnd), recover);
        if (id !== null) ids.add(id);
      }
      offset = nextOffset;
    }
  } finally {
    await handle.close();
  }
  index.prefixCache = { bytes: prefixBytes, ids };
  return ids;
}
