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
import type { TranscriptPage } from '../shared/transcript-page';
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
   */
  async transcriptPage(
    id: string,
    request: { start?: unknown; end?: unknown; limit?: unknown }
  ): Promise<TranscriptPage & { seq: number }> {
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

    if (!activeStable || !firstUpserts?.size) {
      const seq = activeStable ? this.host.currentSeq() : beforeSeq;
      if (!diskIndex || diskIndex.orderedIds.length === 0) return { items: [], start: 0, total: 0, seq };
      const { start, end, total } = resolvePageBounds(diskIndex.orderedIds.length, request);
      if (start >= end) return { items: [], start, total, seq };
      const raw = await this.host.store.readTranscriptSpans(id, diskIndex.spans.slice(start, end));
      const settled = raw.map((item) => (item.kind === 'assistant' && item.streaming && !live?.has(item.id) ? { ...item, streaming: false } : item));
      return { ...finalizeTranscriptPage(settled, start, total), seq };
    }

    // Build logical slot descriptors without reading disk items outside the requested window.
    type Slot = { kind: 'disk'; span: ByteSpan } | { kind: 'live'; item: TranscriptItem };
    const slots: Slot[] = [];
    if (diskIndex) {
      for (let i = 0; i < diskIndex.orderedIds.length; i++) {
        const itemId = diskIndex.orderedIds[i];
        const span = diskIndex.spans[i];
        if (!itemId || !span) continue;
        const current = active.liveItems.get(itemId);
        if (!current) {
          slots.push({ kind: 'disk', span });
        } else if (prefixIds?.has(itemId)) {
          slots.push({ kind: 'live', item: { ...current } });
        }
      }
    }
    for (const liveId of firstUpserts.keys()) {
      if (prefixIds?.has(liveId)) continue;
      const current = active.liveItems.get(liveId);
      if (current) slots.push({ kind: 'live', item: { ...current } });
    }
    const seq = this.host.currentSeq();
    const { start, end, total } = resolvePageBounds(slots.length, request);
    if (start >= end) return { items: [], start, total, seq };

    const slice = slots.slice(start, end);
    const diskPositions: number[] = [];
    const diskSpans: ByteSpan[] = [];
    for (let i = 0; i < slice.length; i++) {
      const slot = slice[i];
      if (slot?.kind === 'disk') {
        diskPositions.push(i);
        diskSpans.push(slot.span);
      }
    }
    const loadedDisk = diskSpans.length ? await this.host.store.readTranscriptSpans(id, diskSpans) : [];
    const windowItems: TranscriptItem[] = [];
    for (let i = 0; i < slice.length; i++) {
      const slot = slice[i];
      if (slot?.kind === 'live') windowItems[i] = slot.item;
    }
    for (let i = 0; i < diskPositions.length; i++) {
      const pos = diskPositions[i];
      const item = loadedDisk[i];
      if (pos === undefined || !item) continue;
      windowItems[pos] = item.kind === 'assistant' && item.streaming && !live?.has(item.id) ? { ...item, streaming: false } : item;
    }
    return { ...finalizeTranscriptPage(windowItems, start, total), seq };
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
