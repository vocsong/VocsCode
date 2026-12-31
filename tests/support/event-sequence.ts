import type { SessionEvent } from '../../src/shared/types';

/**
 * The ordered transcript events of a scripted stream, for exact comparison. Assistant rows keep
 * every field, with their random ids replaced by a1, a2… in the order they opened; tool cards,
 * turns and statuses are reduced to what places them in the order.
 */
export function eventSequence(events: SessionEvent[]): unknown[] {
  const names = new Map<string, string>();
  const sequence: unknown[] = [];
  for (const event of events) {
    if (event.type === 'status') sequence.push(`status ${event.status}`);
    else if (event.type === 'item.delta') sequence.push({ ...event, id: names.get(event.id) ?? event.id });
    else if (event.type === 'item.upsert') {
      const { item } = event;
      if (item.kind === 'assistant') {
        if (!names.has(item.id)) names.set(item.id, `a${names.size + 1}`);
        sequence.push({ ...item, id: names.get(item.id) });
      } else if (item.kind === 'tool') sequence.push(`tool ${item.id} ${item.status}`);
      else if (item.kind === 'turn') sequence.push(`turn ${item.status}`);
      else sequence.push(item.kind);
    }
  }
  return sequence;
}
