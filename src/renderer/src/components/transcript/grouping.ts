/** Pure transcript grouping, chunk comparison, link-kind routing, and scroll-pinning helpers. */
import { imageMimeType } from '../../../../shared/image-files';
import type { SessionMeta, TranscriptItem } from '../../../../shared/types';
import { platform } from '../../api';
import { workspaceRelativePath } from '../../file-refs';
import { findCachedTranscriptAncestor } from '../../transcript-delta';
import type { RenderChunk } from '../../transcript-window';

export type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

/** One row of a work body: a collapsed command run, or a single entry of any kind. */
export type CommandChunk = { kind: 'run'; id: string; entries: ToolItem[] } | { kind: 'single'; item: TranscriptItem };

/** Space left above a message the pinned prompt jumps to, so it lands just under the top edge. */
export const PROMPT_JUMP_MARGIN = 12;

/** Terminal key events are handled by the terminal find bar, not the transcript finder. */
export function isTerminalEventTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('.term, .term-view');
}

/** Data-URL rendering for a transcript image attachment. */
export function imageSrc(im: { mimeType: string; data: string }): string {
  return `data:${im.mimeType};base64,${im.data}`;
}

/**
 * Which of your messages the pinned prompt shows: the one whose stretch of the transcript is at
 * the top of the viewport, once that message itself has scrolled out of view. While any of it is
 * still on screen there is nothing to pin, so jumping to a message makes the bar give way to it.
 * Offsets are content coordinates: `base` is where the first row starts, `tops` the row offsets.
 */
export function pinnedPromptIndex(userChunks: number[], tops: number[], base: number, scrollTop: number): number {
  let at = -1;
  for (const i of userChunks) {
    if (base + tops[i]! > scrollTop + PROMPT_JUMP_MARGIN + 4) break;
    at = i;
  }
  if (at < 0) return -1;
  return base + tops[at + 1]! <= scrollTop + 24 ? at : -1;
}

export function canOpenTranscriptPullRequest(session: SessionMeta | undefined, activeId: string | null): boolean {
  return !!session && session.id === activeId;
}

/** Mirrors revealFile's routing without reading or resolving files ahead of a click. */
export function transcriptFileKind(path: string, root: string, canOpenOutside: boolean) {
  const target = path.trim();
  if (!target || /^[\\/]{2}/.test(target)) return;
  const relative = workspaceRelativePath(root, target);
  if (relative === null) {
    const drivePath = /^[A-Za-z]:[\\/]/.test(target);
    const local = platform === 'win32' ? drivePath : target.startsWith('/') || (platform === 'unknown' && drivePath);
    if (!canOpenOutside || !local) return;
    // A page opens in the browser; a picture opens in the lightbox; anything else previews here
    // read-only. None of them is left as dead text for being outside the session folder.
    if (/\.(?:html?|xhtml)$/i.test(target)) return 'html-file';
    return imageMimeType(target) ? 'external-image' : 'external-file';
  }
  if (relative === '' || /[\\/]$/.test(target)) return 'folder';
  if (imageMimeType(relative)) return 'image-file';
  // An HTML file opens in the browser: reading its source here would show markup, not the page.
  return /\.(?:html?|xhtml)$/i.test(relative) ? 'html-file' : 'file';
}

export const isRunningEntry = (item: TranscriptItem): boolean =>
  (item.kind === 'tool' && item.status === 'running') || (item.kind === 'assistant' && !!item.streaming);

/** An assistant row that carries no prose: reasoning only, or a stream that has not produced text yet. */
export const isThinkingOnly = (item: TranscriptItem): boolean => item.kind === 'assistant' && item.text.trim() === '';

/** A step the agent took, as opposed to a line that merely sits beside the steps. */
export const isStep = (item: TranscriptItem): boolean =>
  item.kind === 'tool' || item.kind === 'plan' || (item.kind === 'approval' && item.request.kind !== 'question');

/**
 * Whether an item is machinery (it may collapse behind a work header) rather than something
 * written for the reader. Everything the model says in prose is a message and stays on screen,
 * whatever phase the harness gave it and whether or not more tool calls follow: only tool calls,
 * reasoning with no prose, info-level notices, non-question approvals and plans are work. Questions
 * and their saved answers stay in the conversation. Other approvals keep their
 * header open while undecided; plans are work that `WorkGroup` keeps on screen as one card under
 * its header, so a plan update does not split a stretch of work in two.
 */
export function isWorkItem(item: TranscriptItem): boolean {
  if (isStep(item)) return true;
  // Warnings and errors are signals, not work: they stay on screen when the group is collapsed.
  if (item.kind === 'info') return item.level === 'info' && !item.mergeRequest && !item.botJob && !item.botSuggestion && !item.botDecision;
  return isThinkingOnly(item);
}

/**
 * Collapses each stretch of steps between two messages into a `work` chunk, together with the
 * thinking and notices that sit among them, and keeps every message, warning and turn row
 * standalone. Harnesses differ in what they emit — some label prose as commentary or final, some
 * do not; some put reasoning on the message's own row, some on a row of its own — and none of
 * that changes what is shown, so a turn reads the same on all of them: message, work, message,
 * work, answer.
 *
 * A header needs a step behind it. Thinking or a notice with no step beside it stays a row of its
 * own (the same collapsed "Thinking" toggle a message carries; a one-line notice) instead of a
 * "Worked" header over nothing. With `showThinking` off a thinking-only row has nothing to render,
 * so it makes no row at all.
 */
interface TurnBoundary {
  /** First item index of the new turn (work buffer is empty and turnStart === chunkIdx here). */
  itemIdx: number;
  chunkIdx: number;
}

interface GroupedCacheEntry {
  chunks: RenderChunk[];
  boundaries: TurnBoundary[];
}

const groupCacheTrue = new WeakMap<readonly TranscriptItem[], GroupedCacheEntry>();
const groupCacheFalse = new WeakMap<readonly TranscriptItem[], GroupedCacheEntry>();
const chunkDeltaEdges = new WeakMap<readonly RenderChunk[], { prev: readonly RenderChunk[]; minChangedChunk: number }>();

/** Records that `chunks` has the same rows as `prev` below `minChangedChunk`. */
export function linkChunks(chunks: readonly RenderChunk[], prev: readonly RenderChunk[], minChangedChunk: number): void {
  if (chunks !== prev) chunkDeltaEdges.set(chunks, { prev, minChangedChunk });
}

/** Returns the smallest chunk index that changed since `prev`, or -1 when `chunks` is not derived from `prev`. */
export function chunkDeltaStart(chunks: readonly RenderChunk[], prev: readonly RenderChunk[]): number {
  if (chunks === prev) return chunks.length;
  let cursor = chunks;
  let minChanged = chunks.length;
  for (let hop = 0; hop < 32; hop++) {
    const edge = chunkDeltaEdges.get(cursor);
    if (!edge) return -1;
    if (edge.minChangedChunk < minChanged) minChanged = edge.minChangedChunk;
    if (edge.prev === prev) return minChanged;
    cursor = edge.prev;
  }
  return -1;
}

/** Largest boundary index whose `itemIdx <= target`, or -1 if none. */
function findBoundaryAtOrBefore(boundaries: readonly TurnBoundary[], target: number): number {
  let lo = 0;
  let hi = boundaries.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = boundaries[mid];
    if (b && b.itemIdx <= target) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function groupTranscript(items: TranscriptItem[], showThinking = true): RenderChunk[] {
  const cache = showThinking ? groupCacheTrue : groupCacheFalse;
  const exact = cache.get(items);
  if (exact) return exact.chunks;

  let chunks: RenderChunk[] = [];
  let boundaries: TurnBoundary[] = [];
  let startItem = 0;
  let turnStart = 0;
  let prevChunks: readonly RenderChunk[] | null = null;
  let resumeChunk = 0;

  const ancestor = findCachedTranscriptAncestor(items, (list) => cache.get(list));
  if (ancestor && ancestor.minChangedIndex > 0) {
    const bIdx = findBoundaryAtOrBefore(ancestor.cached.boundaries, ancestor.minChangedIndex);
    if (bIdx >= 0) {
      const boundary = ancestor.cached.boundaries[bIdx];
      if (boundary) {
        chunks = ancestor.cached.chunks.slice(0, boundary.chunkIdx);
        boundaries = ancestor.cached.boundaries.slice(0, bIdx + 1);
        startItem = boundary.itemIdx;
        turnStart = boundary.chunkIdx;
        prevChunks = ancestor.cached.chunks;
        resumeChunk = boundary.chunkIdx;
      }
    }
  }

  let work: TranscriptItem[] = [];
  const flush = (closedBy?: TranscriptItem) => {
    if (!work.length) return;
    // Reasoning that leads straight into a message belongs with that message, not with the steps
    // before it: a harness that reasons on a row of its own then reads like one that reasons on
    // the message's row. Until the message arrives it stays with the live work.
    let end = work.length;
    if (closedBy?.kind === 'assistant') {
      while (end > 0) {
        const lastWork = work[end - 1];
        if (!lastWork || !isThinkingOnly(lastWork)) break;
        end--;
      }
    }
    const entries = work.slice(0, end);
    const firstEntry = entries[0];
    if (firstEntry && entries.some(isStep)) chunks.push({ kind: 'work', id: firstEntry.id, entries });
    else end = 0;
    for (const item of work.slice(end)) chunks.push({ kind: 'single', item });
    work = [];
  };
  /**
   * A turn's duration belongs on a work header only when that header stands for the whole turn's
   * work. With several stretches of work in one turn no single header can claim it, and the turn
   * row carries it instead.
   */
  const attachTurn = (turn: Extract<TranscriptItem, { kind: 'turn' }>) => {
    let singleWork: Extract<RenderChunk, { kind: 'work' }> | null = null;
    for (let i = turnStart; i < chunks.length; i++) {
      const c = chunks[i];
      if (c && c.kind === 'work') {
        if (singleWork) return;
        singleWork = c;
      }
    }
    if (singleWork) singleWork.turn = { status: turn.status, durationMs: turn.durationMs };
  };
  for (let i = startItem; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === 'assistant' && isThinkingOnly(item) && !(showThinking && item.thinking)) continue;
    if (isWorkItem(item)) {
      work.push(item);
      continue;
    }
    flush(item);
    if (item.kind === 'turn') attachTurn(item);
    chunks.push({ kind: 'single', item });
    if (item.kind === 'turn' || item.kind === 'user') {
      turnStart = chunks.length;
      boundaries.push({ itemIdx: i + 1, chunkIdx: chunks.length });
    }
  }
  flush();
  cache.set(items, { chunks, boundaries });
  if (prevChunks) linkChunks(chunks, prevChunks, resumeChunk);
  return chunks;
}

/**
 * Consecutive shell commands become one "Ran n commands" row (per nesting parent); every other
 * entry keeps its own row. Thinking or a notice breaks a run: it belongs beside the commands, not inside.
 */
export function groupCommands(entries: TranscriptItem[]): CommandChunk[] {
  const isCmd = (item: TranscriptItem): item is ToolItem => item.kind === 'tool' && item.hint === 'execute';
  const chunks: CommandChunk[] = [];
  let run: ToolItem[] = [];
  let runParent: string | null = null;
  const flush = () => {
    if (run.length > 1) chunks.push({ kind: 'run', id: run[0]!.id, entries: run });
    else if (run.length === 1) chunks.push({ kind: 'single', item: run[0]! });
    run = [];
  };
  for (const item of entries) {
    if (isCmd(item)) {
      const parent = item.parentId ?? null;
      if (run.length && parent !== runParent) flush();
      if (!run.length) runParent = parent;
      run.push(item);
    } else {
      flush();
      chunks.push({ kind: 'single', item });
    }
  }
  flush();
  return chunks;
}

/** Grouping recreates wrappers; unchanged constituent items still have stable store identities. */
export function sameChunk(a: RenderChunk, b: RenderChunk): boolean {
  if (a.kind === 'single' && b.kind === 'single') return a.item === b.item;
  if (a.kind === 'reply' && b.kind === 'reply') return a.id === b.id && sameEntries(a.parts, b.parts);
  if (a.kind === 'note' && b.kind === 'note') return a.id === b.id && a.tone === b.tone && a.text === b.text;
  if (a.kind === 'group' && b.kind === 'group') return a.id === b.id && sameEntries(a.entries, b.entries);
  return a.kind === 'work' && b.kind === 'work' && a.id === b.id && sameEntries(a.entries, b.entries) &&
    a.turn?.status === b.turn?.status && a.turn?.durationMs === b.turn?.durationMs;
}

function sameEntries(a: TranscriptItem[], b: TranscriptItem[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}
