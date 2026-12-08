import type { TranscriptItem } from '../../../shared/types';

// Arrays are immutable store snapshots. Weak keys release replaced, cleared and deleted histories.
const indices = new WeakMap<TranscriptItem[], ReadonlyMap<string, number>>();

export function transcriptIndex(items: TranscriptItem[]): ReadonlyMap<string, number> {
  let index = indices.get(items);
  if (!index) {
    const built = new Map<string, number>();
    items.forEach((item, position) => {
      const id = item.id;
      if (!built.has(id)) built.set(id, position);
    });
    indices.set(items, index = built);
  }
  return index;
}

/** Item replacement/deltas leave positions intact; appends add one new first occurrence. */
export function inheritTranscriptIndex(previous: TranscriptItem[], next: TranscriptItem[], appendedId?: string): void {
  const index = transcriptIndex(previous);
  indices.set(next, appendedId === undefined ? index : new Map(index).set(appendedId, previous.length));
}
