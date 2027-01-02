import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { resizeObserver } from '../resize-observer';
import { containsPullRequestShorthand, githubRepoFromUrl, isGithubRepoSlug } from '@shared/github-pull-request';
import { HARNESS_BY_ID } from '@shared/harness-meta';
import { TRANSCRIPT_PAGE_MAX } from '@shared/transcript-page';
import type { SessionMeta, TranscriptItem } from '@shared/types';
import { canInvoke, invoke } from '../api';
import { installMarkdownHandlers } from '../markdown';
import { toastError, useStore } from '../store';
import { chatBotId, openJobPullRequest, showBotDetails, useBots } from '../store/bots';
import { findCachedTranscriptAncestor, hasTranscriptDelta, recordTranscriptDelta } from '../transcript-delta';
import { chunkEnd, chunkKey, estimateChunkHeight, windowRange, type RenderChunk } from '../transcript-window';
import { isEditableTarget, showContextMenu, type ContextMenuItem } from './ContextMenu';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { OngoingActivityStrip } from './OngoingActivityStrip';
import { OwnReviewCard } from './OwnReviews';
import { TranscriptFind } from './TranscriptFind';
import { BotStatus, usePlainChat } from './bots/BotChat';
import { ApprovalCard } from './transcript/ApprovalCard';
import { botStatus, compactionStatus, groupBotChat, repliedLast, rowsAfter, showsItem } from './transcript/bot-chat';
import {
  canOpenTranscriptPullRequest,
  chunkDeltaStart,
  groupCommands,
  groupTranscript,
  isTerminalEventTarget,
  pinnedPromptIndex,
  PROMPT_JUMP_MARGIN
} from './transcript/grouping';
import { ToolGroup, TranscriptRow, WorkGroup } from './transcript/Groups';
import { PinnedPrompt, UserMessage } from './transcript/MessageViews';
import { TranscriptSessionContext, type OnImageExpand } from './transcript/shared';
import { Button, Icon, Spinner } from './ui';
import './transcript-links.css';

export { ApprovalCard, groupCommands, groupTranscript, isTerminalEventTarget, ToolGroup, UserMessage, WorkGroup };
export type { OnImageExpand };

interface ImageLightboxState {
  /** The viewer belongs to just the session it was opened in. */
  sessionId: string;
  images: LightboxImage[];
  index: number;
}

/** Stable fallback so zustand selectors never return a fresh array (React #185 infinite loop). */
const EMPTY: never[] = [];

/** While following, only the app moves the view: the browser keeping a row in place would look like the reader scrolling. */
const FOLLOWING: React.CSSProperties = { overflowAnchor: 'none' };

/** Below this many chunks the reconciliation cost is small enough to skip windowing entirely. */
const VIRTUALIZE_MIN = 150;

/** Earlier items are fetched while less than this many screens are left above the view. */
const LOAD_AHEAD = 1.5;
/** Steps that fold into a few rows never fill a screen; after this many items the reader has to ask for more. */
const AUTO_LOAD_MAX = 2000;

/** What the reader looks at while earlier rows join above it. */
interface HeldPlace {
  fromBottom: number;
  /** The first row in view: its last item, as a row cut at the part's edge grows at its top, and where it ends. */
  row?: { itemId: string; bottom: number };
  tries: number;
}

function holdPlace(el: HTMLElement, chunks: readonly RenderChunk[]): HeldPlace {
  const edge = el.getBoundingClientRect().top;
  const ends = new Map(chunks.map((chunk) => [chunkKey(chunk), chunkEnd(chunk)]));
  for (const row of el.querySelectorAll<HTMLElement>(':scope > .transcript-row')) {
    const bottom = row.getBoundingClientRect().bottom - edge;
    const itemId = ends.get(row.dataset.rowKey ?? '');
    if (bottom > 0 && itemId) return { fromBottom: el.scrollHeight - el.scrollTop, row: { itemId, bottom }, tries: 0 };
  }
  return { fromBottom: el.scrollHeight - el.scrollTop, tries: 0 };
}

/** Memoize PR-shorthand checks per immutable assistant item so streaming only scans the live item. */
const prShorthandMemo = new WeakMap<TranscriptItem, boolean>();
const listPrShorthandMemo = new WeakMap<readonly TranscriptItem[], boolean>();
const listPendingApprovalsMemo = new WeakMap<readonly TranscriptItem[], number>();

function itemHasPrShorthand(item: TranscriptItem): boolean {
  if (item.kind !== 'assistant') return false;
  const cached = prShorthandMemo.get(item);
  if (cached !== undefined) return cached;
  const hit = containsPullRequestShorthand(item.text);
  prShorthandMemo.set(item, hit);
  return hit;
}

function listHasPrShorthand(items: readonly TranscriptItem[]): boolean {
  const exact = listPrShorthandMemo.get(items);
  if (exact !== undefined) return exact;
  const ancestor = findCachedTranscriptAncestor(items, (list) => listPrShorthandMemo.get(list));
  if (ancestor) {
    // Only check items from minChangedIndex onward; if an unchanged prefix already matched, keep true.
    let hit = ancestor.cached;
    if (!hit) {
      for (let i = ancestor.minChangedIndex; i < items.length; i++) {
        const item = items[i];
        if (item && itemHasPrShorthand(item)) {
          hit = true;
          break;
        }
      }
    } else if (ancestor.minChangedIndex < ancestor.ancestor.length) {
      // Only re-verify if a previously matching item itself could have been mutated.
      let mutatedOldMatch = false;
      for (let i = ancestor.minChangedIndex; i < ancestor.ancestor.length; i++) {
        const prevItem = ancestor.ancestor[i];
        if (prevItem && itemHasPrShorthand(prevItem)) {
          mutatedOldMatch = true;
          break;
        }
      }
      if (mutatedOldMatch) hit = items.some(itemHasPrShorthand);
    }
    listPrShorthandMemo.set(items, hit);
    return hit;
  }
  const hit = items.some(itemHasPrShorthand);
  listPrShorthandMemo.set(items, hit);
  return hit;
}

function countPendingApprovals(items: readonly TranscriptItem[]): number {
  const exact = listPendingApprovalsMemo.get(items);
  if (exact !== undefined) return exact;
  const ancestor = findCachedTranscriptAncestor(items, (list) => listPendingApprovalsMemo.get(list));
  if (ancestor) {
    let count = ancestor.cached;
    for (let i = ancestor.minChangedIndex; i < ancestor.ancestor.length; i++) {
      const old = ancestor.ancestor[i];
      if (old && old.kind === 'approval' && !old.decision) count--;
    }
    for (let i = ancestor.minChangedIndex; i < items.length; i++) {
      const cur = items[i];
      if (cur && cur.kind === 'approval' && !cur.decision) count++;
    }
    listPendingApprovalsMemo.set(items, count);
    return count;
  }
  let count = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && item.kind === 'approval' && !item.decision) count++;
  }
  listPendingApprovalsMemo.set(items, count);
  return count;
}

/** One instance per session: the pane keys it, so scrolling and following always start over at the end.
 * `active` is false for a split pane the user is not working in: it keeps streaming, but window-wide keys skip it. */
export function Transcript({ session, active = true }: { session: SessionMeta; active?: boolean }) {
  const items = useStore((s) => s.transcripts[session.id] ?? EMPTY);
  // If a transcript snapshot was replaced outside `sessions-slice` (e.g. direct store updates),
  // establish the delta edge via reference equality alone without touching closed item properties.
  const prevItemsRef = useRef<readonly TranscriptItem[] | null>(null);
  if (prevItemsRef.current && prevItemsRef.current !== items && !hasTranscriptDelta(items)) {
    const prev = prevItemsRef.current;
    const minLen = Math.min(prev.length, items.length);
    let firstDiff = 0;
    while (firstDiff < minLen && items[firstDiff] === prev[firstDiff]) firstDiff++;
    if (firstDiff > 0) recordTranscriptDelta(items, prev, firstDiff);
  }
  prevItemsRef.current = items;
  const sessionProcesses = useStore((s) => s.processSummary?.bySession?.[session.id] ?? EMPTY);
  // A bot's jobs open, fold and wrap without anything else changing.
  const [jobsHeight, setJobsHeight] = useState(0);
  const loaded = useStore((s) => s.loaded[session.id]);
  const transcriptError = useStore((s) => s.transcriptErrors[session.id]);
  const loadTranscript = useStore((s) => s.loadTranscript);
  const loadEarlier = useStore((s) => s.loadEarlier);
  const trimTranscript = useStore((s) => s.trimTranscript);
  /** Index of the first loaded item; above zero there are earlier ones. */
  const transcriptStart = useStore((s) => s.transcriptStarts[session.id] ?? 0);
  const earlier = useStore((s) => s.transcriptEarlier[session.id]);
  useEffect(() => () => trimTranscript(session.id), [trimTranscript, session.id]);
  const plain = usePlainChat(session);
  // A bot's chat has one switch: its details bring the reasoning along.
  const showThinking = useStore((s) => s.showThinking) || session.bot?.role === 'chat';
  const jump = useStore((s) => s.searchJump);
  // Subscribe once at the transcript level with primitive selectors so individual AssistantMessage
  // rows never run `s.sessions.find(...)` on every session status/usage push.
  const storeCwd = useStore((s) => s.sessions.find((candidate) => candidate.id === session.id)?.cwd);
  const canOpenPr = useStore((s) => s.activeId === session.id && s.sessions.some((candidate) => candidate.id === session.id));
  const prRepo = githubRepoFromUrl(session.pullRequest?.url);
  const needsRepoSlug = useMemo(
    () => !prRepo && listHasPrShorthand(items),
    [prRepo, items]
  );
  const [resolvedRepo, setResolvedRepo] = useState<{ sessionId: string; cwd: string; slug: string | undefined } | null>(null);
  useEffect(() => {
    if (!needsRepoSlug || !canInvoke('git:repoSlug')) return;
    let activeLookup = true;
    void invoke('git:repoSlug', { sessionId: session.id })
      .then((slug) => {
        if (!activeLookup) return;
        const normalized = slug ?? undefined;
        setResolvedRepo({ sessionId: session.id, cwd: session.cwd, slug: isGithubRepoSlug(normalized) ? normalized : undefined });
      })
      .catch(() => {
        if (activeLookup) setResolvedRepo({ sessionId: session.id, cwd: session.cwd, slug: undefined });
      });
    return () => { activeLookup = false; };
  }, [needsRepoSlug, session.id, session.cwd]);
  const githubRepo = prRepo ?? (resolvedRepo?.sessionId === session.id && resolvedRepo.cwd === session.cwd ? resolvedRepo.slug : undefined);
  const sessionCtx = useMemo(() => ({ cwd: storeCwd, canOpenPr, githubRepo, plain, harness: HARNESS_BY_ID[session.config.harness]?.name }), [storeCwd, canOpenPr, githubRepo, plain, session.config.harness]);
  const ref = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  /** The last item the reader had seen when they scrolled away from the bottom. */
  const [unseenAfter, setUnseenAfter] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [lightbox, setLightbox] = useState<ImageLightboxState | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  const [measureVersion, setMeasureVersion] = useState(0);
  const heights = useRef(new Map<string, number>());
  const dirtyMeasuredKeys = useRef(new Set<string>());
  const topsCache = useRef<{ chunks: RenderChunk[]; measureVersion: number; tops: number[] } | null>(null);
  const userChunksCache = useRef<{ chunks: RenderChunk[]; indices: number[] } | null>(null);
  const rowObserver = useRef<ResizeObserver | null>(null);
  const scrollFrame = useRef(0);
  /** Where the view last was. Only a move up from here is the reader's: following only goes down. */
  const lastTop = useRef(0);
  const held = useRef<HeldPlace | null>(null);
  const drawnChunks = useRef<readonly RenderChunk[]>([]);
  const firstDrawn = useRef<string | undefined>(undefined);
  const onImageExpand = useCallback((images: LightboxImage[], index: number) => {
    setLightbox({ sessionId: session.id, images, index });
  }, [session.id]);
  useEffect(() => () => setLightbox(null), [session.id]);
  /** Inline file references (`\`src/store.ts\``) preview in the split view beside this session.
   *  An HTML file has no useful source preview: it opens in the browser, the way double-clicking it
   *  in the file manager would. */
  const openFile = useCallback(
    (path: string, line?: number) => {
      if (/\.(?:html?|xhtml)$/i.test(path)) {
        void invoke('app:openLocalDocument', { path, sessionId: session.id });
        return;
      }
      useStore.getState().revealFile(session.id, path, line);
    },
    [session.id]
  );

  const running = session.status === 'running' || session.status === 'starting';
  const midTurn = running || session.status === 'awaiting';
  const compacting = compactionStatus(session);
  const messages = useMemo(() => plain ? groupBotChat(items, midTurn) : groupTranscript(items, showThinking), [items, showThinking, plain, plain && midTurn]);
  const recaps = useBots((s) => plain ? s.recaps : undefined);
  const chunks = useMemo(() => {
    const own = recaps?.filter((entry) => entry.sessionId === session.id);
    if (!own?.length) return messages;
    const byMessage = new Map(own.map(({ before, rows }, index) => [before, { kind: 'recap' as const, id: `recap:${session.id}:${index}`, rows }]));
    const result: RenderChunk[] = [];
    for (const message of messages) {
      const recap = message.kind === 'single' && message.item.kind === 'user' && byMessage.get(message.item.id);
      if (recap) result.push(recap);
      result.push(message);
    }
    // What happened since the user last wrote is in the list of jobs below; a chat that has none keeps it here.
    const active = byMessage.get(undefined);
    if (active && !chatBotId(session)) result.push(active);
    return result;
  }, [messages, recaps, session]);
  // Earlier items joined: note where the reader is while the rows on screen are still the old ones.
  const firstId = items[0]?.id;
  if (firstDrawn.current !== firstId) {
    if (ref.current && firstDrawn.current && items.some((item) => item.id === firstDrawn.current)) held.current = holdPlace(ref.current, drawnChunks.current);
    firstDrawn.current = firstId;
  }
  // What only waits for its time is not work, and a hook is over in a moment.
  const worksOn = !!session.ongoing?.some(({ kind, detail }) => kind !== 'hook' && !['wakeup', 'schedule', 'timer', 'cron'].includes(detail ?? ''));
  const pullRequest = session.archived ? undefined : session.pullRequest;
  // Work in flight stays open: that is the stretch nothing has followed yet. Once the next message
  // starts, the stretch is finished and collapses to its header, like every earlier one.
  const liveWorkId = useMemo(() => {
    const last = chunks[chunks.length - 1];
    return running && last?.kind === 'work' ? last.id : null;
  }, [chunks, running]);

  const jumpHere = !!jump && jump.sessionId === session.id;
  /** A search result older than the loaded part. */
  const jumpMissing = jumpHere && !!loaded && transcriptStart > 0 && !items.some((item) => item.id === jump.itemId);
  /** Both need what isn't loaded yet: the rest is read, in large parts. */
  const wantsOlder = findOpen || jumpMissing;
  // While the find bar is open, follow-the-stream would keep yanking the view away from matches.
  const following = stick && !findOpen && !jumpHere;
  const followingRef = useRef(following);
  followingRef.current = following;
  const followEnd = useCallback(() => {
    const el = ref.current;
    if (!el || !followingRef.current) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  // Track the viewport so the window can be sized. jsdom reports 0 and simply disables windowing.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      setViewportH(el.clientHeight);
      followEnd();
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = resizeObserver('transcriptViewport', update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (heights.current.size <= chunks.length + 128) return;
    const keys = new Set(chunks.map(chunkKey));
    for (const k of heights.current.keys()) if (!keys.has(k)) heights.current.delete(k);
  }, [chunks]);

  // Rendered rows report their height so unmeasured chunks can keep an estimate instead of the
  // list measuring every historical chunk.
  const measureRow = useCallback((key: string, el: HTMLElement) => {
    if (typeof ResizeObserver !== 'undefined' && !rowObserver.current) {
      rowObserver.current = resizeObserver('transcriptRows', (entries) => {
        // Non-windowed rows use a flex gap; windowed rows carry that gap as padding.
        const gap = ref.current ? Number.parseFloat(getComputedStyle(ref.current).rowGap) || 0 : 0;
        let changed = false;
        for (const entry of entries) {
          const k = (entry.target as HTMLElement).dataset.rowKey;
          if (!k) continue;
          const h = (entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height) + gap;
          if (h > 0 && Math.abs((heights.current.get(k) ?? -1) - h) > 0.5) {
            heights.current.set(k, h);
            dirtyMeasuredKeys.current.add(k);
            changed = true;
          }
        }
        if (!changed) return;
        // Before this frame is painted; the next render draws the rows that now fit.
        followEnd();
        setMeasureVersion((v) => v + 1);
      });
    }
    rowObserver.current?.observe(el);
    const gap = ref.current ? Number.parseFloat(getComputedStyle(ref.current).rowGap) || 0 : 0;
    const initial = el.getBoundingClientRect().height + gap;
    if (initial > 0 && Math.abs((heights.current.get(key) ?? -1) - initial) > 0.5) {
      heights.current.set(key, initial);
      dirtyMeasuredKeys.current.add(key);
      setMeasureVersion((v) => v + 1);
    }
    return () => rowObserver.current?.unobserve(el);
  }, []);
  useEffect(() => () => rowObserver.current?.disconnect(), []);

  const tops = useMemo(() => {
    const prev = topsCache.current;
    const dirtyKeys = dirtyMeasuredKeys.current;
    let startAt = 0;
    let list: number[];
    let acc = 0;
    if (prev) {
      const delta = chunkDeltaStart(chunks, prev.chunks);
      if (delta >= 0) {
        let canReuse = prev.measureVersion === measureVersion || dirtyKeys.size === 0;
        if (!canReuse && dirtyKeys.size > 0) {
          // If only rows in the changed tail resized (e.g. the streaming reply growing), keep the prefix.
          let remaining = dirtyKeys.size;
          for (let i = delta; i < chunks.length && remaining > 0; i++) {
            const c = chunks[i];
            if (c && dirtyKeys.has(chunkKey(c))) remaining--;
          }
          canReuse = remaining === 0;
        }
        if (canReuse && delta <= prev.tops.length - 1) {
          startAt = delta;
          list = prev.tops.slice(0, delta);
          acc = prev.tops[delta] ?? 0;
        } else {
          list = [];
        }
      } else {
        list = [];
      }
    } else {
      list = [];
    }
    dirtyKeys.clear();
    for (let i = startAt; i < chunks.length; i++) {
      const chunk = chunks[i];
      list[i] = acc;
      if (chunk) acc += heights.current.get(chunkKey(chunk)) ?? estimateChunkHeight(chunk);
    }
    list[chunks.length] = acc;
    topsCache.current = { chunks, measureVersion, tops: list };
    return list;
  }, [chunks, measureVersion]);

  // Windowing stays off while the find bar or a deep-search jump needs every row in the DOM.
  // Until the viewport is measured, assume a screenful so a long transcript never mounts whole.
  const effectiveViewport = viewportH > 0 ? viewportH : 600;
  const virtual = chunks.length > VIRTUALIZE_MIN && !findOpen && !jumpHere;
  // While following, the rows at the end are the ones to draw, wherever the view was a moment ago.
  const range = virtual ? windowRange(tops, following ? Math.max(0, (tops[chunks.length] ?? 0) - effectiveViewport) : scrollTop, effectiveViewport, 600) : { start: 0, end: chunks.length };
  const visible = virtual ? chunks.slice(range.start, range.end) : chunks;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Terminal owns Ctrl+F so its find bar opens instead of the transcript finder.
      if (isTerminalEventTarget(e.target) || !activeRef.current) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.shiftKey) {
        // Plain Ctrl+F: find in transcript. Ctrl+Shift+F is the global deep session search.
        e.preventDefault();
        setFindOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const openLink = (url: string) => {
      const state = useStore.getState();
      const outside = () => void invoke('app:openExternal', { url });
      if (session.bot?.role === 'chat') void openJobPullRequest(url).then((opened) => { if (!opened) outside(); }).catch(toastError);
      else if (!canOpenTranscriptPullRequest(session, state.activeId) || !state.openPullRequestLink(session.id, url)) outside();
    };
    return installMarkdownHandlers(el, openLink, openFile);
  }, [openFile, session]);

  // Before paint. In a long list the row may only be drawn once the view is near it: then the next render aligns it.
  useLayoutEffect(() => {
    const el = ref.current;
    const place = held.current;
    drawnChunks.current = chunks;
    if (!el || !place) return;
    if (followingRef.current) {
      held.current = null;
      return;
    }
    if (!place.tries++) el.scrollTop = Math.max(0, el.scrollHeight - place.fromBottom);
    const chunk = place.row && chunks.findLast((candidate) => chunkEnd(candidate) === place.row?.itemId);
    const row = chunk && el.querySelector(`[data-row-key="${CSS.escape(chunkKey(chunk))}"]`);
    if (row && place.row) el.scrollTop += row.getBoundingClientRect().bottom - el.getBoundingClientRect().top - place.row.bottom;
    if (row || !chunk || place.tries > 3) held.current = null;
    else setMeasureVersion((v) => v + 1);
    lastTop.current = el.scrollTop;
    setScrollTop(el.scrollTop);
  });

  // Before paint, so neither opening a session nor new content shows a frame away from the end.
  useLayoutEffect(followEnd, [followEnd, following, items, session, sessionProcesses, jobsHeight, measureVersion, viewportH]);

  // A new search asks again, even where the last read failed.
  useEffect(() => {
    if (wantsOlder) void loadEarlier(session.id, TRANSCRIPT_PAGE_MAX);
  }, [wantsOlder, loadEarlier, session.id]);

  // Fetch the part before this one ahead of the reader, and until an opened conversation fills the screen.
  const autoFrom = useRef<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !loaded || transcriptStart <= 0 || earlier) return;
    if (wantsOlder) {
      void loadEarlier(session.id, TRANSCRIPT_PAGE_MAX);
      return;
    }
    if (!el.clientHeight || el.scrollTop > el.clientHeight * LOAD_AHEAD) return;
    autoFrom.current = Math.max(autoFrom.current ?? 0, transcriptStart);
    if (autoFrom.current - transcriptStart < AUTO_LOAD_MAX) void loadEarlier(session.id);
  }, [loaded, transcriptStart, earlier, wantsOlder, scrollTop, viewportH, measureVersion, loadEarlier, session.id]);

  const olderFrom = useRef(0);
  olderFrom.current = wantsOlder ? Math.max(olderFrom.current, transcriptStart) : 0;
  const olderLoaded = wantsOlder && transcriptStart > 0 && !earlier?.error ? Math.round((1 - transcriptStart / olderFrom.current) * 100) : null;

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const below = el.scrollHeight - el.scrollTop - el.clientHeight;
    const movedUp = el.scrollTop < lastTop.current - 1;
    lastTop.current = el.scrollTop;
    if (movedUp) autoFrom.current = null;
    // Content growing, or room taken below by a question to the user, is no scrolling away from the end.
    if (following ? movedUp && below > 2 : below >= 80) {
      setStick(false);
      // A row measured before the next render must not pull the view back.
      followingRef.current = false;
      // The rows to draw were counted from the end until now.
      if (following) setScrollTop(el.scrollTop);
    } else if (below < 80 && (below <= 2 || !movedUp)) setStick(true);
    if (typeof requestAnimationFrame !== 'function') {
      setScrollTop(el.scrollTop);
      return;
    }
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      setScrollTop(ref.current?.scrollTop ?? 0);
    });
  };
  useEffect(
    () => () => {
      if (scrollFrame.current) cancelAnimationFrame(scrollFrame.current);
    },
    []
  );

  // Left before the flash ended: the result was reached, so coming back opens at the end again.
  const reachedJump = useRef<typeof jump>(null);
  useEffect(() => () => {
    if (reachedJump.current) useStore.setState((s) => s.searchJump === reachedJump.current ? { searchJump: null } : {});
  }, []);

  // Jump-to-match from the deep search modal: scroll to the item and flash it. Waits for the
  // transcript to load when the session was not the active one.
  useEffect(() => {
    if (!jump || jump.sessionId !== session.id || !loaded || !ref.current) return;
    const consume = () => useStore.setState((s) => s.searchJump === jump ? { searchJump: null } : {});
    if (jumpMissing) {
      if (!useStore.getState().transcriptEarlier[session.id]?.error) return;
      useStore.getState().toast('Could not load the older messages this result is in', 'error');
      consume();
      return;
    }
    // Search finds steps too. A match this view leaves out brings the details with it.
    if (plain && !showsItem(chunks, jump.itemId) && items.some((item) => item.id === jump.itemId)) {
      showBotDetails(true);
      return;
    }
    const el = ref.current.querySelector(`[data-item-id="${CSS.escape(jump.itemId)}"]`);
    if (!el) {
      consume();
      return;
    }
    reachedJump.current = jump;
    setStick(false);
    el.scrollIntoView({ block: 'center' });
    el.classList.add('search-jump-hl');
    const t = setTimeout(() => {
      el.classList.remove('search-jump-hl');
      // Keep the reached viewport when rows outside it are unmounted again.
      setScrollTop(ref.current?.scrollTop ?? 0);
      consume();
    }, 2400);
    return () => {
      clearTimeout(t);
      el.classList.remove('search-jump-hl');
    };
  }, [jump, loaded, session.id, plain, jumpMissing, earlier?.error]);

  // Your message for the stretch being read floats at the top once it scrolls away. Row offsets
  // cover unmounted rows too, so this works the same with windowing on.
  // App-written rows never become the pinned prompt.
  const userChunks = useMemo(() => {
    const prev = userChunksCache.current;
    const isUserChunk = (c: RenderChunk | undefined) =>
      !!c && c.kind === 'single' && c.item.kind === 'user' && !c.item.origin && !c.item.routine && !c.item.bot;
    let indices: number[];
    let startAt = 0;
    if (prev) {
      const delta = chunkDeltaStart(chunks, prev.chunks);
      if (delta >= 0) {
        let keep = prev.indices.length;
        while (keep > 0 && (prev.indices[keep - 1] ?? 0) >= delta) keep--;
        let tailMatches = keep === prev.indices.length;
        const added: number[] = [];
        for (let i = delta; i < chunks.length; i++) {
          if (isUserChunk(chunks[i])) {
            added.push(i);
            tailMatches = false;
          }
        }
        if (tailMatches) {
          userChunksCache.current = { chunks, indices: prev.indices };
          return prev.indices;
        }
        indices = keep === prev.indices.length ? [...prev.indices, ...added] : [...prev.indices.slice(0, keep), ...added];
        startAt = chunks.length;
      } else {
        indices = [];
      }
    } else {
      indices = [];
    }
    for (let i = startAt; i < chunks.length; i++) {
      if (isUserChunk(chunks[i])) indices.push(i);
    }
    userChunksCache.current = { chunks, indices };
    return indices;
  }, [chunks]);
  const [pinned, setPinned] = useState(-1);
  const rowBase = useRef(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !userChunks.length) return setPinned(-1);
    const first = el.querySelector<HTMLElement>(':scope > .transcript-row');
    if (first) rowBase.current = first.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - (tops[range.start] ?? 0);
    setPinned(pinnedPromptIndex(userChunks, tops, rowBase.current, el.scrollTop));
  }, [userChunks, tops, range.start, scrollTop]);
  const pinnedChunk = chunks[pinned];
  const pinnedItem = pinnedChunk?.kind === 'single' && pinnedChunk.item.kind === 'user' ? pinnedChunk.item : null;

  /** Jump target: scrolled to by its offset first, then aligned exactly once its row is mounted. */
  const [promptJump, setPromptJump] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  const jumpToPrompt = (index: number) => {
    const el = ref.current;
    const chunk = chunks[index];
    if (!el || chunk?.kind !== 'single') return;
    setStick(false);
    el.scrollTop = Math.max(0, rowBase.current + tops[index]! - PROMPT_JUMP_MARGIN);
    setScrollTop(el.scrollTop);
    setPromptJump(chunk.item.id);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!promptJump || !el) return;
    const row = el.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(promptJump)}"]`);
    if (!row) {
      // Windowing mounts the row on the next scroll frame; without windowing it is simply gone.
      if (!virtual) setPromptJump(null);
      return;
    }
    setPromptJump(null);
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - PROMPT_JUMP_MARGIN;
    setScrollTop(el.scrollTop);
    const target = row.querySelector<HTMLElement>('.msg-bubble') ?? row;
    target.classList.remove('prompt-jump-hl');
    target.getBoundingClientRect(); // restart the flash when the same message is reached twice
    target.classList.add('prompt-jump-hl');
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => target.classList.remove('prompt-jump-hl'), 1600);
  });

  const pendingApprovals = useMemo(() => countPendingApprovals(items), [items]);
  // Count what arrived since the reader left the bottom; switching sessions in this pane starts over.
  // Anchored on the last item seen rather than a length, so `loadEarlier` prepending a page of
  // history does not read as new arrivals.
  useEffect(() => setUnseenAfter(stick ? null : (id) => id ?? items[items.length - 1]?.id ?? null), [stick]);
  useEffect(() => setUnseenAfter(null), [session.id]);
  const unseen = useMemo(() => {
    if (unseenAfter === null) return 0;
    if (plain) return rowsAfter(items, chunks, unseenAfter);
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.id === unseenAfter) return items.length - 1 - i;
    }
    return 0;
  }, [items, unseenAfter, plain, chunks]);

  const copyText = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      useStore.getState().toast(`${what} copied`, 'success');
    } catch {
      useStore.getState().toast(`Could not copy the ${what.toLowerCase()}`, 'error');
    }
  };

  /**
   * Right-click menu for the transcript. A text field or the terminal keeps its own menu, and a
   * click on a message offers that message's text even when nothing is selected.
   */
  const onContextMenu = (e: React.MouseEvent) => {
    if (isEditableTarget(e.target) || isTerminalEventTarget(e.target)) return;
    const selection = window.getSelection()?.toString() ?? '';
    const block = e.target instanceof Element ? e.target.closest<HTMLElement>('.msg, .tool-card, .info-line') : null;
    // A message's own body, not its meta row: the timestamp and the action buttons are chrome.
    const body = block?.querySelector<HTMLElement>('.msg-text, .md, .info-text') ?? block;
    const blockText = body ? (body.innerText ?? body.textContent ?? '').trim() : '';
    const menuItems: ContextMenuItem[] = [];
    if (selection.trim()) menuItems.push({ label: 'Copy selection', icon: 'copy', hint: 'Ctrl+C', onSelect: () => void copyText(selection, 'Selection') });
    if (blockText) menuItems.push({ label: 'Copy message', icon: 'copy', onSelect: () => void copyText(blockText, 'Message') });
    menuItems.push(
      { separator: true },
      { label: 'Find in transcript', icon: 'search', hint: 'Ctrl+F', onSelect: () => setFindOpen(true) },
      { label: 'Jump to latest', icon: 'chevron', disabled: stick, onSelect: () => { setStick(true); if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; } },
      { separator: true },
      {
        label: 'Export transcript…',
        icon: 'download',
        onSelect: () =>
          void invoke('sessions:export', { id: session.id })
            .then((r) => r.path && useStore.getState().toast(`Exported to ${r.path}`, 'success'))
            .catch((err) => useStore.getState().toast(err instanceof Error ? err.message : String(err), 'error'))
      }
    );
    showContextMenu(e, menuItems);
  };

  return (
    <div className="transcript-wrap">
      <TranscriptSessionContext.Provider value={sessionCtx}>
        <div className={`transcript ${virtual ? 'virtual' : ''} ${plain ? 'bot-chat' : ''}`} ref={ref} style={following ? FOLLOWING : undefined} onScroll={onScroll} onContextMenu={onContextMenu}>
          {!loaded && !transcriptError && <div className="transcript-loading"><Spinner /> Loading…</div>}
          {!loaded && transcriptError && (
            <div className="transcript-error callout warn" role="alert">
              <div>Could not load this transcript.</div>
              <div className="muted small">{transcriptError}</div>
              <Button size="sm" variant="ghost" icon="refresh" onClick={() => void loadTranscript(session.id)}>
                Retry
              </Button>
            </div>
          )}
          {loaded && items.length === 0 && (
            <div className="transcript-empty">
              <Icon name="sparkles" size={28} />
              <p>Send a message to start. Type <code>/</code> for commands, <code>@</code> to mention files, paste images to attach them.</p>
            </div>
          )}
          {loaded && transcriptStart > 0 && (
            <div className="transcript-more" role={earlier ? 'status' : undefined}>
              {earlier && !earlier.error ? <><Spinner size={12} /> Loading earlier messages…</> : (
                <>
                  {earlier?.error && <span title={earlier.error}>Could not load earlier messages.</span>}
                  <Button size="sm" variant="ghost" icon={earlier ? 'refresh' : 'chevron'} onClick={() => void loadEarlier(session.id)}>
                    {earlier ? 'Retry' : 'Load earlier'}
                  </Button>
                </>
              )}
            </div>
          )}
          {virtual && range.start > 0 && <div className="transcript-spacer" style={{ height: tops[range.start] }} aria-hidden />}
          {visible.map((chunk) => (
            <TranscriptRow key={chunkKey(chunk)} chunk={chunk} sessionId={session.id} canEdit={false} showThinking={showThinking} onImageExpand={onImageExpand} measureRow={measureRow} live={chunk.kind === 'work' && chunk.id === liveWorkId} />
          ))}
          {virtual && range.end < chunks.length && <div className="transcript-spacer" style={{ height: tops[chunks.length]! - tops[range.end]! }} aria-hidden />}
          {plain && loaded && items.length > 0 && <BotStatus text={botStatus(items, messages, session.status, worksOn)} name={session.title} working={midTurn} compacting={compacting} replied={repliedLast(items, messages)} />}
          {(running || compacting) && !plain && (
            <div className="working" role={compacting ? 'status' : undefined}>
              <Spinner size={12} /> {compacting || (session.status === 'starting' ? session.statusDetail ?? 'Starting…' : 'Working…')}
            </div>
          )}
          <OwnReviewCard session={session} />
          <OngoingActivityStrip session={session} pullRequest={pullRequest} plain={plain} onJobsHeight={setJobsHeight} />
        </div>
      </TranscriptSessionContext.Provider>
      {lightbox?.sessionId === session.id && (
        <ImageLightbox
          images={lightbox.images}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}
      {/* Messages in a chat are short: pinning one would only cover the next. */}
      {pinnedItem && !plain && <PinnedPrompt key={pinnedItem.id} item={pinnedItem} onJump={() => jumpToPrompt(pinned)} />}
      <TranscriptFind open={findOpen} onClose={() => setFindOpen(false)} container={ref} revision={chunks} olderLoaded={olderLoaded}
        onRetry={transcriptStart > 0 && earlier?.error ? () => void loadEarlier(session.id, TRANSCRIPT_PAGE_MAX) : undefined} />
      {jumpMissing && !findOpen && <div className="find-bar" role="status"><Spinner size={12} /> Loading older messages… {olderLoaded ?? 0}%</div>}
      {!stick && (
        <button type="button" className="jump-bottom" onClick={() => { setStick(true); if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }}>
          <Icon name="chevron" size={14} /> {pendingApprovals ? `${pendingApprovals} approval pending` : unseen ? `${unseen} new · Jump to latest` : 'Jump to latest'}
        </button>
      )}
    </div>
  );
}
