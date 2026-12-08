import type { TranscriptItem } from '../../../shared/types';

type IndexState = { positions: Map<string, number>; length: number };
type Index = { state: IndexState; get(id: string): number | undefined };
// Arrays are immutable store snapshots. Weak keys release replaced, cleared and deleted histories.
const indices = new WeakMap<TranscriptItem[], Index>();

function buildState(items: TranscriptItem[]): IndexState {
  const positions = new Map<string, number>();
  items.forEach((item, position) => {
    const id = item.id;
    if (!positions.has(id)) positions.set(id, position);
  });
  return { positions, length: items.length };
}

function cache(items: TranscriptItem[], state: IndexState): Index {
  const length = items.length;
  const index = { state, get(id: string) {
    const position = state.positions.get(id);
    // An older snapshot shares the append-only table but must not see future rows.
    return position !== undefined && position < length ? position : undefined;
  } };
  indices.set(items, index);
  return index;
}

function cachedIndex(items: TranscriptItem[]): Index {
  return indices.get(items) ?? cache(items, buildState(items));
}

export function transcriptIndex(items: TranscriptItem[]): Pick<ReadonlyMap<string, number>, 'get'> {
  return cachedIndex(items);
}

/** Item replacement/deltas leave positions intact; appends add one new first occurrence. */
export function inheritTranscriptIndex(previous: TranscriptItem[], next: TranscriptItem[], appendedId?: string): void {
  let { state } = cachedIndex(previous);
  if (appendedId !== undefined) {
    // Forking an older snapshot needs its own table; the usual forward append is O(1).
    if (state.length !== previous.length) state = buildState(previous);
    state.positions.set(appendedId, previous.length);
    state.length = next.length;
  }
  cache(next, state);
}
