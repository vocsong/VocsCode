/**
 * Transcript snapshot/pagination, tool-output blob reads, idle/archive transcript compaction,
 * clear-transcript user-input preservation, and pending merge-card transport for SessionManager.
 */
import type {
  AppSettings,
  GitMergeMethod,
  MergeCard,
  SessionEvent,
  SessionMeta,
  TranscriptItem
} from '../shared/types';
import { DESKTOP_PAGE_MAX_BYTES, lastTurnStart, outlineItem, TRANSCRIPT_PAGE_MAX, TURN_LOOKBACK, type TranscriptPage } from '../shared/transcript-page';
import { mergeSuggestion } from './merge-suggestion';
import { SessionEndpoints } from './mcp/session-endpoints';
import { exportSessionMarkdown } from './session-fork';
import { finalizeTranscriptPage, resolvePageBounds, type ByteSpan } from './transcript-index';
import type { ActiveSession, SessionManagerDeps } from './session-types';
import { errorMessage, shortId } from './util/async';

export interface SessionTranscriptHost {
  store: SessionManagerDeps['store'];
  analytics: SessionManagerDeps['analytics'];
  getSession(id: string): SessionMeta | undefined;
  getActive(id: string): ActiveSession | undefined;
  isControlled(id: string): boolean;
  currentSeq(): number;
  settings(): AppSettings;
  transcript(id: string): Promise<TranscriptItem[]>;
  resetStreamCheckpoints(active: ActiveSession): void;
  emit(sessionId: string, event: SessionEvent): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

type PageRequest = { start?: unknown; end?: unknown; limit?: unknown; before?: unknown };
/** One place in the transcript: a row still on disk, or the live item that stands for it. */
type Slot = { id: string } & ({ span: ByteSpan } | { item: TranscriptItem });

/**
 * Whole items from `start`, or from later when they weigh too much, always ending at `end`. Reaches
 * further back for the card the session waits on, and for the beginning of a turn it would cut.
 */
async function readWholePart(
  slots: readonly Slot[],
  read: (from: number, to: number) => Promise<TranscriptItem[]>,
  start: number,
  end: number,
  waiting: number
): Promise<{ items: TranscriptItem[]; start: number }> {
  const weight = (slot: Slot | undefined) => !slot ? 0 : 'span' in slot ? slot.span.length : JSON.stringify(slot.item).length;
  const lowest = Math.max(0, end - TRANSCRIPT_PAGE_MAX);
  let bytes = 0;
  let from = end;
  while (from > start && (from === end || bytes + weight(slots[from - 1]) <= DESKTOP_PAGE_MAX_BYTES)) bytes += weight(slots[--from]);
  if (waiting >= 0 && waiting < from) from = Math.max(lowest, waiting);
  const items = await read(from, end);
  const first = items[0];
  if (from === 0 || (first?.kind === 'user' && !first.queuedAs)) return { items, start: from };
  let lead: TranscriptItem[] = [];
  for (let at = from; at > lowest && from - at < TURN_LOOKBACK; ) {
    const next = Math.max(lowest, at - 100);
    for (let i = next; i < at; i++) bytes += weight(slots[i]);
    if (bytes > DESKTOP_PAGE_MAX_BYTES) break;
    const block = await read(next, at);
    const turn = lastTurnStart(block);
    if (turn >= 0 || next === 0) return { items: [...block.slice(Math.max(0, turn)), ...lead, ...items], start: next + Math.max(0, turn) };
    lead = [...block, ...lead];
    at = next;
  }
  return { items, start: from };
}

export class SessionTranscriptController {
  /** The only operation a runtime can request here is posting a suggestion in its own transcript. No
   * GitHub credentials, GitHub reads or writes, or approval resolvers live on this transport. */
  private readonly mergeGateway = new SessionEndpoints();

  // A pending suggestion belongs to the session, not the adapter that posted it. Restore only
  // on demand; ordinary turns and runtime starts never need to load the transcript for this.
  private readonly pendingMerges = new WeakMap<SessionMeta, Map<string, MergeCard>>();
  private readonly mergeReads = new WeakMap<ActiveSession, Promise<TranscriptItem[]>>();

  /** Prevents overlapping background transcript compaction for the same session. */
  private readonly compacting = new Set<string>();

  constructor(private readonly host: SessionTranscriptHost) {}

  initPendingMerges(meta: SessionMeta): void {
    this.pendingMerges.set(meta, new Map());
  }

  resetMergeState(meta: SessionMeta, active?: ActiveSession): void {
    this.pendingMerges.delete(meta);
    if (active) this.mergeReads.delete(active);
  }

  openMergeEndpoint(id: string, available: () => boolean) {
    return this.mergeGateway.open(id, available, (input, connected) => this.postMergeRequest(id, input, 'tool', connected));
  }

  revokeMergeGateway(id: string): void {
    this.mergeGateway.revoke(id);
  }

  postMergeRequest(id: string, input: unknown, source: 'tool' | 'handoff', connected = () => true): boolean | Promise<boolean> {
    const meta = this.host.getSession(id);
    const active = this.host.getActive(id);
    // A bot asks for its jobs' merges itself, in its own conversation.
    if (
      !meta ||
      meta.bot ||
      !active ||
      active.tearingDown ||
      active.sharedSkillTurn ||
      this.host.isControlled(id) ||
      meta.archived ||
      meta.config.permissionMode === 'plan'
    ) {
      return false;
    }
    const settings = this.host.settings();
    if (
      settings.mcpDisabledBuiltins?.includes('vocs-merge') ||
      settings.mcpProjectState?.[meta.config.projectRoot]?.disabledBuiltin?.includes('vocs-merge')
    ) {
      return false;
    }
    const parsed = mergeSuggestion.safeParse(input);
    if (!parsed.success) return false;
    const request = parsed.data;
    const pending = this.pendingMerges.get(meta);
    if (!pending) {
      const prefix = active.transcriptPrefixBytes;
      const read = this.mergeReads.get(active) ?? this.host.store.readTranscript(id);
      this.mergeReads.set(active, read);
      return read
        .then((items) => {
          if (this.host.getActive(id) !== active || this.host.getSession(id) !== meta || active.transcriptPrefixBytes !== prefix) return false;
          if (!this.pendingMerges.has(meta)) {
            const restored = new Map<string, MergeCard>();
            for (const stored of items) {
              // A dismissal or merge may have overtaken the read.
              const item = active.liveItems.get(stored.id) ?? stored;
              if (item.kind === 'info' && item.mergeRequest?.sessionId === id && !item.mergeRequest.outcome) {
                restored.set(item.id, item.mergeRequest);
              }
            }
            this.pendingMerges.set(meta, restored);
          }
          // Recheck ownership and switches, then check and insert without another await.
          return connected() && this.postMergeRequest(id, request, source, connected);
        })
        .catch(() => {
          this.host.log('warn', `[${id}] could not restore pending merge requests`);
          return false;
        })
        .finally(() => {
          if (this.mergeReads.get(active) === read) this.mergeReads.delete(active);
        });
    }
    for (const previous of pending.values()) {
      if (previous.url === request.url && previous.head === request.head && previous.base === request.base) return true;
    }
    const cardId = shortId('merge_');
    const mergeRequest = { ...request, sessionId: id, source };
    pending.set(cardId, mergeRequest);
    this.host.emit(id, {
      type: 'item.upsert',
      item: {
        kind: 'info',
        level: 'info',
        id: cardId,
        ts: Date.now(),
        text: `Merge requested: ${request.url} — ${request.summary}`,
        mergeRequest
      }
    });
    return true;
  }

  resolveMergeCard(id: string, item: Extract<TranscriptItem, { kind: 'info' }>, outcome: 'merged' | 'dismissed', method?: GitMergeMethod): void {
    if (!item.mergeRequest || item.mergeRequest.sessionId !== id || item.mergeRequest.outcome) {
      throw new Error('This merge request is no longer pending.');
    }
    const meta = this.host.getSession(id);
    if (meta) this.pendingMerges.get(meta)?.delete(item.id);
    const resolved = outcome === 'merged' && method ? { ...item.mergeRequest, outcome, method } : { ...item.mergeRequest, outcome };
    this.host.emit(id, {
      type: 'item.upsert',
      item: { ...item, text: `Merge request ${outcome}: ${item.mergeRequest.url}`, mergeRequest: resolved }
    });
  }

  housekeepTranscript(id: string): Promise<TranscriptItem[]> {
    return this.host.store.readHousekeepTranscript(id);
  }

  /** The transcript plus the event-sequence floor its live overlay reflects. A reader that keeps
   *  the floor beside the snapshot and applies only later events can neither double the text the
   *  snapshot already has nor lose an event the snapshot missed. */
  async transcriptSnapshot(id: string): Promise<{ items: TranscriptItem[]; seq: number }> {
    if (!this.host.getSession(id)) throw new Error('Session not found');
    const beforeActive = this.host.getActive(id);
    const beforeSeq = this.host.currentSeq();
    const prefixBytes = beforeActive?.transcriptPrefixBytes;
    const history = prefixBytes && { prefixBytes, ids: new Set<string>() };
    const stored = await this.host.store.readTranscript(id, history);
    const active = this.host.getActive(id);
    // A persisted answer still marked streaming is a checkpoint from a run that ended before it
    // finished (a crash, or an older build); only the live copy can still be streaming.
    const live = active?.liveItems;
    const items = stored.map((i) => (i.kind === 'assistant' && i.streaming && !live?.has(i.id) ? { ...i, streaming: false } : i));
    if (!active || active !== beforeActive || active.transcriptPrefixBytes !== prefixBytes) {
      // No live overlay to vouch for the window, or the session was replaced mid-read: fall back
      // to the counter from before the read, so every event during it is replayed rather than
      // dropped. Replaying an item the snapshot already holds replaces it in place.
      return { items, seq: beforeSeq };
    }
    // Overlay in-memory streaming state. The live item is copied, not aliased: a snapshot's items
    // must stay frozen at `seq`, while later deltas keep mutating the live map in place. Copying
    // it and reading the counter happen in one synchronous block, so everything at or before `seq`
    // is in `items` and nothing after it is.
    const firstUpserts = active.firstUpsertSeq;
    if (!firstUpserts?.size) return { items, seq: this.host.currentSeq() };
    // Preserve the disk order of history from before this runtime. For its live items, use
    // first-upsert order even after a checkpoint lands; disk order reflects first write instead.
    const ordered: TranscriptItem[] = [];
    for (const item of items) {
      const current = active.liveItems.get(item.id);
      if (!current || history?.ids.has(item.id)) ordered.push(current ? { ...current } : item);
    }
    for (const itemId of firstUpserts.keys()) {
      if (history?.ids.has(itemId)) continue;
      const item = active.liveItems.get(itemId);
      if (item) ordered.push({ ...item });
    }
    return { items: ordered, seq: this.host.currentSeq() };
  }

  /**
   * Serves one transcript page via the disposable byte-offset index without reading or decoding
   * historical items outside the requested window, while preserving live overlay and `seq` floor.
   * `whole` is for the desktop window: nothing is cut, and a part starts where a turn does.
   */
  async transcriptPage(id: string, request: PageRequest, whole = false): Promise<TranscriptPage & { seq: number }> {
    for (let attempt = 1; ; attempt++) {
      const active = this.host.getActive(id);
      try {
        const page = await this.readPage(id, request, whole);
        // A runtime that started or ended during the read leaves no exact floor; read again.
        if (attempt === 3 || this.host.getActive(id) === active) return page;
      } catch (error) {
        // A clear or a compaction replaced the file between its index and its rows.
        if (attempt === 3 || !this.host.getSession(id)) throw error;
      }
    }
  }

  private async readPage(id: string, request: PageRequest, whole: boolean): Promise<TranscriptPage & { seq: number }> {
    if (!this.host.getSession(id)) throw new Error('Session not found');
    const beforeActive = this.host.getActive(id);
    const beforeSeq = this.host.currentSeq();
    const prefixBytesPromise = beforeActive?.transcriptPrefixBytes;
    const diskIndex = await this.host.store.getTranscriptIndex(id);
    const prefixBytes = prefixBytesPromise ? await prefixBytesPromise : undefined;
    const prefixIds =
      diskIndex && prefixBytes !== undefined
        ? await this.host.store.readTranscriptPrefixIds(id, diskIndex, prefixBytes)
        : undefined;
    const active = this.host.getActive(id);
    const live = active?.liveItems;
    const activeStable = !!active && active === beforeActive && active.transcriptPrefixBytes === prefixBytesPromise;
    const firstUpserts = activeStable ? active.firstUpsertSeq : undefined;

    // Build logical slot descriptors without reading disk items outside the requested window.
    const slots: Slot[] = [];
    if (diskIndex) {
      for (let i = 0; i < diskIndex.orderedIds.length; i++) {
        const itemId = diskIndex.orderedIds[i];
        const span = diskIndex.spans[i];
        if (!itemId || !span) continue;
        const current = firstUpserts?.size ? live?.get(itemId) : undefined;
        if (!current) {
          slots.push({ id: itemId, span });
        } else if (prefixIds?.has(itemId)) {
          slots.push({ id: itemId, item: { ...current } });
        }
      }
    }
    for (const liveId of firstUpserts?.keys() ?? []) {
      if (prefixIds?.has(liveId)) continue;
      const current = live?.get(liveId);
      if (current) slots.push({ id: liveId, item: { ...current } });
    }
    const seq = activeStable ? this.host.currentSeq() : beforeSeq;
    const at = typeof request.before === 'string' ? slots.findLastIndex((slot) => slot.id === request.before) : -1;
    const bounds = resolvePageBounds(slots.length, at < 0 ? request : { ...request, end: at });
    const { start, end, total } = bounds;
    if (start >= end) return { items: [], start, total, seq };

    const read = async (from: number, to: number): Promise<TranscriptItem[]> => {
      const slice = slots.slice(from, to);
      const stored = await this.host.store.readTranscriptSpans(id, slice.flatMap((slot) => ('span' in slot ? [slot.span] : [])));
      let next = 0;
      return slice.flatMap((slot) => {
        const item = 'item' in slot ? slot.item : stored[next++];
        if (!item) return [];
        return [item.kind === 'assistant' && item.streaming && !live?.has(item.id) ? { ...item, streaming: false } : item];
      });
    };
    if (!whole) return { ...finalizeTranscriptPage(await read(start, end), start, total), seq };

    const tail = request.start === undefined && request.end === undefined && request.before === undefined;
    const waiting = tail && active?.approvals.size ? slots.findIndex((slot) => active.approvals.has(slot.id)) : -1;
    return { ...(await readWholePart(slots, read, start, end, waiting)), total, seq };
  }

  /** What the views that count over a whole conversation need of the part that isn't loaded. */
  async transcriptOutline(id: string, before: string): Promise<TranscriptItem[]> {
    const items = await this.host.transcript(id);
    const end = items.findIndex((item) => item.id === before);
    return items.slice(0, Math.max(0, end)).map(outlineItem);
  }

  /** Recover first: the background startup scan may not have reached this transcript yet. */
  async preserveUserInputs(meta: SessionMeta, items: TranscriptItem[]): Promise<void> {
    if (!items.some((item) => item.kind === 'user' && item.userInput?.sessionId === meta.id)) return;
    this.host.analytics.recordUserInputs(meta, items);
    // A failed write leaves the recovery source intact so the operation can be retried.
    await this.host.analytics.flush(true);
  }

  async clearUncontrolled(id: string): Promise<void> {
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    await this.preserveUserInputs(meta, await this.host.store.readTranscript(id));
    const active = this.host.getActive(id);
    if (active) {
      active.liveItems.clear();
      active.firstUpsertSeq?.clear();
      this.mergeReads.delete(active);
      active.transcriptPrefixBytes = Promise.resolve(0);
      this.host.resetStreamCheckpoints(active);
    }
    this.pendingMerges.delete(meta);
    await this.host.store.rewriteTranscript(id, []);
    this.host.log('info', `[${id}] transcript cleared`);
  }

  async readToolOutputBlob(id: string, hash: string): Promise<{ content: string | null; bytes?: number }> {
    if (!this.host.getSession(id)) throw new Error('Session not found');
    const content = await this.host.store.readToolOutputBlob(id, hash);
    if (content === null) return { content: null };
    return { content, bytes: Buffer.byteLength(content, 'utf8') };
  }

  private isQuiescentForCompaction(id: string, active: ActiveSession | undefined): boolean {
    if (this.host.isControlled(id)) return false;
    const meta = this.host.getSession(id);
    if (!meta) return false;
    if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting' || meta.queued) return false;
    if (!active) return true;
    if (
      active.adapter.busy ||
      active.turnPending ||
      active.tearingDown ||
      active.dirty.size > 0 ||
      active.approvals.size > 0 ||
      this.mergeReads.has(active)
    ) {
      return false;
    }
    for (const item of active.liveItems.values()) {
      if ((item.kind === 'assistant' && item.streaming) || (item.kind === 'tool' && item.status === 'running') || (item.kind === 'approval' && !item.decision)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Triggers background transcript compaction only when the session is quiescent (never during an
   * active streaming turn or controlled lease). When a mounted runtime is idle, first verifies
   * compaction is actually needed before resetting its live-overlay prefix so ordinary turns never
   * disturb `transcriptPrefixBytes` or in-flight merge-card lookups.
   */
  scheduleCompaction(id: string, reason: 'idle' | 'archive'): void {
    if (typeof this.host.store.compactTranscript !== 'function') return;
    if (this.compacting.has(id)) return;
    const active = this.host.getActive(id);
    if (!this.isQuiescentForCompaction(id, active)) return;

    this.compacting.add(id);
    const run = async (): Promise<void> => {
      if (active) {
        if (typeof this.host.store.needsTranscriptCompaction !== 'function') return;
        const needed = await this.host.store.needsTranscriptCompaction(id);
        if (!needed) return;
        // Re-verify quiescence after the async check; if anything became active, skip cleanly.
        if (this.host.getActive(id) !== active || !this.isQuiescentForCompaction(id, active)) return;
        active.liveItems.clear();
        active.firstUpsertSeq?.clear();
        active.itemRevisions?.clear();
        active.persistedRevisions?.clear();
        const task = this.host.store.compactTranscript(id, { reason });
        active.transcriptPrefixBytes = this.host.store.transcriptPrefixBytes(id);
        await task;
        return;
      }
      await this.host.store.compactTranscript(id, { reason });
    };
    void run()
      .catch((error) => this.host.log('debug', `[${id}] transcript compaction skipped: ${errorMessage(error)}`))
      .finally(() => {
        this.compacting.delete(id);
      });
  }

  async exportMarkdown(id: string): Promise<string> {
    const items = await this.host.transcript(id);
    const hydrated = this.host.store.hydrateTranscriptToolBlobs
      ? await this.host.store.hydrateTranscriptToolBlobs(id, items)
      : items;
    return exportSessionMarkdown(this.host.getSession(id), hydrated);
  }
}
