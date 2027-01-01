/**
 * Merges as saved operations: written down before GitHub gets one, and settled by what GitHub says afterwards. So a
 * lost answer or a closed app is never taken for a failure, and nothing is sent a second time on a guess.
 *
 * For S15 and later: `begin` before the effect, then `settle` with the host's answer, or `reconcile` if there was none.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { MergeItem, MergeOperation, MergeTarget } from '../../shared/merge-queue';
import type { ReviewState } from '../../shared/review';
import type { PrFacts } from '../git/github';
import type { ReviewStore } from '../review/store';

/** How long GitHub may still be at a merge nobody got an answer for. A `gh` call ends after half a minute. */
export const SETTLES_MS = 3 * 60_000;

const text = z.string().min(1);
const time = z.number().int().nonnegative();
const place = { v: z.literal(1), id: text, jobId: text, repository: text, target: text, url: text, head: text, at: time };
// Loose: what a later version adds survives a change made by this one.
const item = z.looseObject({ ...place, prepares: time.optional(), held: z.boolean().optional(), why: z.string().optional() });
const operation = z.looseObject({
  ...place, action: z.literal('merge'), state: z.enum(['intent', 'unclear', 'landed', 'failed']), detail: z.string().optional(), sent: z.boolean().optional(), landed: z.string().optional(), settledAt: time.optional()
});
const saved = z.object({ mergeQueue: z.looseObject({ on: z.boolean() }).optional(), mergeItems: z.array(item).optional(), mergeOperations: z.array(operation).optional() });

/** One that can't be read may be a merge GitHub has. */
const UNREADABLE = 'What was saved of the merge queue can’t be read by this version, so nothing is merged by itself. It has not been changed.';

export interface SavedQueue { on: boolean; items: readonly MergeItem[]; operations: readonly MergeOperation[]; problem?: string }
export interface QueueDraft { on(value: boolean): void; items: MergeItem[]; operations: MergeOperation[] }

export const newMergeId = (prefix: 'turn' | 'merge'): string => `${prefix}_${randomBytes(6).toString('hex')}`;
export const sameTarget = (one: MergeTarget, other: MergeTarget): boolean => one.repository === other.repository && one.target === other.target;
const isOpen = ({ state }: MergeOperation): boolean => state === 'intent' || state === 'unclear';

/** The queue's part of the companion file, which reviews share. */
export class QueueRecords {
  private known?: { state: Readonly<ReviewState>; saved: SavedQueue };

  constructor(private readonly store: () => ReviewStore | undefined) {}

  read(): SavedQueue {
    const store = this.store();
    if (!store || store.problem) return { on: false, items: [], operations: [] };
    const state = store.current;
    if (this.known?.state === state) return this.known.saved;
    const { data } = saved.safeParse(state);
    const on = z.object({ on: z.literal(true) }).safeParse(state.mergeQueue).success;
    const read: SavedQueue = data ? { on, items: (data.mergeItems ?? []) as MergeItem[], operations: (data.mergeOperations ?? []) as MergeOperation[] } : { on, items: [], operations: [], problem: UNREADABLE };
    this.known = { state, saved: read };
    return read;
  }

  async change(change: (draft: QueueDraft) => void): Promise<void> {
    const store = this.store();
    if (!store) throw new Error('The merge queue is not available.');
    const { problem } = this.read();
    if (problem) throw new Error(problem);
    await store.update((draft) => {
      const items = [...(draft.mergeItems ?? []) as MergeItem[]];
      const operations = [...(draft.mergeOperations ?? []) as MergeOperation[]];
      const lists: QueueDraft = { items, operations, on: (value) => { draft.mergeQueue = { v: 1, on: value }; } };
      change(lists);
      // Absent as long as there was none.
      if (lists.items.length || draft.mergeItems) draft.mergeItems = lists.items;
      if (lists.operations.length || draft.mergeOperations) draft.mergeOperations = lists.operations;
    });
  }
}

export class MergeOperations {
  /**
   * When GitHub's time began for what this run of the app sent: once the sending was over, and never while it goes on.
   * `at` would be too early, since the computer may have slept between saving and sending. What an earlier run left
   * can have gone out until this one started.
   */
  private readonly since = new Map<string, number>();
  private readonly started: number;

  constructor(private readonly records: QueueRecords, private readonly ask: (url: string) => Promise<PrFacts | null | undefined>, private readonly now: () => number) { this.started = now(); }

  /** Those nobody knows the end of. */
  open(of: (operation: MergeOperation) => boolean): MergeOperation[] { return this.records.read().operations.filter((entry) => isOpen(entry) && of(entry)); }

  last(jobId: string): MergeOperation | undefined { return this.records.read().operations.findLast((entry) => entry.jobId === jobId); }

  /** Saves that it is about to go out. Refuses while another merge into that target is open. */
  async begin(what: MergeTarget & Pick<MergeOperation, 'jobId' | 'url' | 'head'>): Promise<MergeOperation> {
    const { repository, target, jobId, url, head } = what;
    const next: MergeOperation = { v: 1, id: newMergeId('merge'), action: 'merge', repository, target, jobId, url, head, state: 'intent', at: this.now() };
    await this.records.change((draft) => {
      if (draft.operations.some((entry) => isOpen(entry) && sameTarget(entry, next))) throw new Error('Another merge into that branch is not settled yet.');
      draft.operations.push(next);
    });
    this.since.set(next.id, Infinity);
    return next;
  }

  /** Its sending is over, with or without an answer. */
  over(id: string): void { this.since.set(id, this.now()); }

  async settle(id: string, end: Pick<MergeOperation, 'state'> & Partial<Pick<MergeOperation, 'detail' | 'sent' | 'landed'>>): Promise<void> {
    await this.records.change((draft) => {
      draft.operations = draft.operations.map((entry) => entry.id === id && isOpen(entry) ? { ...entry, ...end, ...(end.state === 'unclear' ? {} : { settledAt: this.now() }) } : entry);
    });
  }

  /** What became of it, as GitHub says. `facts`: what it said just now. Never sends anything. */
  async reconcile({ id, url, head, detail }: MergeOperation, facts?: PrFacts): Promise<MergeOperation['state']> {
    const found = facts ?? await this.ask(url);
    // It could not be asked, so nobody knows yet.
    if (found === undefined) return 'unclear';
    const end = async (state: 'landed' | 'failed', more: Partial<Pick<MergeOperation, 'detail' | 'landed'>> = {}) => { await this.settle(id, { state, ...more }); return state; };
    if (!found) return end('failed', { detail: 'GitHub no longer has this pull request.' });
    if (found.state === 'merged') return found.head === head ? end('landed', found.mergeCommit ? { landed: found.mergeCommit } : {}) : end('failed', { detail: 'It was merged with another commit.' });
    if (found.state === 'closed') return end('failed', { detail: 'It was closed without merging.' });
    if (found.head !== head) return end('failed', { detail: 'It has another commit by now.' });
    return this.now() - (this.since.get(id) ?? this.started) < SETTLES_MS ? 'unclear' : end('failed', { detail: detail ?? 'GitHub did not merge it.' });
  }
}
