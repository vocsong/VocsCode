/** Tail-first transcript windows (docs/REMOTE-ACCESS.md §8.5): a reader asks for the newest items
 *  and pages back on demand, instead of replaying the whole transcript on every open. The desktop
 *  window gets every item whole; any other caller gets the trimmed copy made here. Positions are
 *  stable because a transcript keeps each item where it first appeared (updates replace it in
 *  place); a clear rewrites the file shorter, which a client sees as `total` dropping below its
 *  window.
 *
 *  A trimmed window is bounded in bytes as well as items: the relay silently drops a frame over its limit
 *  (REMOTE_FRAME_MAX_BYTES before sealing, roughly a third more on the wire), so items are trimmed
 *  to per-item caps and then as many newest items as the budget holds are served. One item is
 *  always served even when it alone exceeds the budget, so a page can be slow but never empty. */
import type { TranscriptItem } from './types';

export const TRANSCRIPT_PAGE_DEFAULT = 200;
/** Upper bound on one response, whatever the request asks for. */
export const TRANSCRIPT_PAGE_MAX = 2000;
/** Bytes of stored item JSON one page for the desktop window may carry; its items are never cut. */
export const DESKTOP_PAGE_MAX_BYTES = 8 * 1024 * 1024;
/** How far back a desktop page reaches for the start of the turn it would otherwise cut. */
export const TURN_LOOKBACK = 1000;
/** Bytes of item JSON one page may carry, before the seal and base64 that reach the relay. */
export const TRANSCRIPT_PAGE_MAX_BYTES = 512 * 1024;
/** Per-item caps for the remote copy: room for a full command, diff or answer, not for a build log. */
export const TOOL_OUTPUT_MAX = 32 * 1024;
export const DIFF_MAX = 16 * 1024;
export const INPUT_MAX = 8 * 1024;

export interface TranscriptPage {
  items: TranscriptItem[];
  /** Index of `items[0]` in the whole transcript. */
  start: number;
  total: number;
}

const encoder = new TextEncoder();
/** What one item costs in the sealed frame, near enough for a budget. */
const bytesOf = (item: TranscriptItem): number => encoder.encode(JSON.stringify(item)).byteLength;

/** The tail of an over-long string, kept because a command or log ends with the answer. */
const tail = (text: string, max: number): string => `${text.slice(text.length - max)}\n[trimmed for remote view: first ${text.length - max} of ${text.length} characters omitted]`;

/** The remote copy of one item: text worth quoting is kept, but unbounded tool output, diffs,
 *  tool input and pasted images are what blow a frame, so they are trimmed or dropped. */
export function trimItemForRemote(item: TranscriptItem): TranscriptItem {
  switch (item.kind) {
    case 'user': {
      if (!item.images?.length) return item;
      return { ...item, images: undefined, imagesOmitted: item.images.length };
    }
    case 'tool': {
      const next = { ...item };
      let changed = false;
      if (next.output && next.output.length > TOOL_OUTPUT_MAX) {
        next.output = tail(next.output, TOOL_OUTPUT_MAX);
        changed = true;
      }
      if (next.changes?.length) {
        let trimmed = false;
        const changes = next.changes.map((change) => {
          if (!change.diff || change.diff.length <= DIFF_MAX) return change;
          trimmed = true;
          return { ...change, diff: tail(change.diff, DIFF_MAX) };
        });
        if (trimmed) {
          next.changes = changes;
          changed = true;
        }
      }
      if (next.input !== undefined) {
        const input = typeof next.input === 'string' ? next.input : JSON.stringify(next.input);
        if (input.length > INPUT_MAX) {
          next.input = tail(input, INPUT_MAX);
          changed = true;
        }
      }
      return changed ? next : item;
    }
    default:
      return item;
  }
}

/** Where the last turn that `items` holds from its beginning starts, or -1. A part that begins there
 *  cuts no stretch of work and no reply of a bot in two. */
export function lastTurnStart(items: readonly TranscriptItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.kind === 'turn') return i + 1;
    // A message that waits is written down in the middle of the turn before its own.
    if (item?.kind === 'user' && !item.queuedAs) return i;
  }
  return -1;
}

/** How many of its newest items a conversation nobody looks at keeps in memory. */
export const TRANSCRIPT_KEEP = 200;

/** Where the part to keep begins once the reader has left: the newest items, from the start of their
 *  turn, and never without a card that still waits for an answer. */
export function keptPartStart(items: readonly TranscriptItem[]): number {
  let at = items.length - TRANSCRIPT_KEEP;
  if (at <= 0) return 0;
  const waiting = items.findIndex((item) => item.kind === 'approval' && !item.decision);
  if (waiting >= 0 && waiting < at) at = waiting;
  const from = Math.max(0, at - TURN_LOOKBACK);
  // The item at the edge counts too: it may be the message its turn starts with.
  const turn = lastTurnStart(items.slice(from, at + 1));
  return turn < 0 ? at : Math.min(at, from + turn);
}

const clip = (text: string | undefined, max: number): string | undefined => (text && text.length > max ? text.slice(0, max) : text);

/** What the Usage and Goal views count and quote, without the content that makes a transcript heavy. */
export function outlineItem(item: TranscriptItem): TranscriptItem {
  switch (item.kind) {
    case 'user':
      return { ...item, text: item.text.slice(0, 4000), images: undefined };
    case 'assistant':
      return { ...item, text: item.text.trim().slice(0, 500), thinking: undefined };
    case 'tool':
      return {
        ...item,
        input: undefined,
        summary: clip(item.summary, 500),
        output: item.status === 'error' ? item.output?.trimStart().slice(0, 500) : undefined,
        changes: item.changes?.map(({ path, kind }) => ({ path, kind }))
      };
    case 'approval':
      return { ...item, request: { ...item.request, input: undefined, changes: undefined, command: undefined, description: undefined } };
    default:
      return item;
  }
}

/** Items [start, end) — `end` defaults to the tail, `start` to `limit` items before `end`. */
export function transcriptPage(items: TranscriptItem[], request: { start?: unknown; end?: unknown; limit?: unknown }): TranscriptPage {
  const total = items.length;
  // Anything but a finite number counts as absent.
  const int = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback);
  const end = Math.min(total, Math.max(0, int(request.end, total)));
  const limit = Math.min(TRANSCRIPT_PAGE_MAX, Math.max(1, int(request.limit, TRANSCRIPT_PAGE_DEFAULT)));
  const wanted = int(request.start, end - limit);
  const start = Math.max(0, end - TRANSCRIPT_PAGE_MAX, Math.min(end, wanted));
  const window = items.slice(start, end).map(trimItemForRemote);
  if (!window.length) return { items: window, start, total };
  // Walk backwards so the budget keeps the newest items; the first is included whatever it weighs.
  let used = 0;
  let first = window.length - 1;
  for (let i = window.length - 1; i >= 0; i--) {
    const bytes = bytesOf(window[i]);
    if (i < window.length - 1 && used + bytes > TRANSCRIPT_PAGE_MAX_BYTES) break;
    used += bytes;
    first = i;
  }
  return { items: window.slice(first), start: start + first, total };
}
