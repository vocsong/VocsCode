/**
 * Lightweight WeakMap lineage for immutable `TranscriptItem[]` arrays.
 *
 * When the store creates a new transcript array by mutating or appending at the tail, recording the
 * `(prev, minChangedIndex)` edge lets downstream pure derivations (`groupTranscript`, `sessionUsageStats`,
 * `Transcript` prefix sums) skip unchanged closed rows in O(1) without touching their properties.
 */
import type { TranscriptItem } from '../../shared/types';

export interface TranscriptDeltaEdge {
  prev: readonly TranscriptItem[];
  minChangedIndex: number;
}

const edges = new WeakMap<readonly TranscriptItem[], TranscriptDeltaEdge>();

/** Records that `next` matches `prev` identically for every index `< minChangedIndex`. */
export function recordTranscriptDelta(
  next: readonly TranscriptItem[],
  prev: readonly TranscriptItem[],
  minChangedIndex: number
): void {
  if (next === prev || minChangedIndex < 0) return;
  edges.set(next, { prev, minChangedIndex });
}

/** Whether `items` already carries a recorded delta edge from the store. */
export function hasTranscriptDelta(items: readonly TranscriptItem[]): boolean {
  return edges.has(items);
}

/**
 * Walks up to `maxHops` recorded delta edges from `items` until `match(ancestor)` returns a defined value.
 * Returns that cached value alongside the smallest changed index across all traversed hops.
 */
export function findCachedTranscriptAncestor<T>(
  items: readonly TranscriptItem[],
  lookup: (list: readonly TranscriptItem[]) => T | undefined,
  maxHops = 32
): { ancestor: readonly TranscriptItem[]; cached: T; minChangedIndex: number } | null {
  let cursor = items;
  let minChanged = items.length;
  for (let hop = 0; hop < maxHops; hop++) {
    const edge = edges.get(cursor);
    if (!edge) return null;
    if (edge.minChangedIndex < minChanged) minChanged = edge.minChangedIndex;
    const hit = lookup(edge.prev);
    if (hit !== undefined) {
      return { ancestor: edge.prev, cached: hit, minChangedIndex: minChanged };
    }
    cursor = edge.prev;
  }
  return null;
}
