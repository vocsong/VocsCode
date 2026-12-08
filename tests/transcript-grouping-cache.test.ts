import { expect, it } from 'vitest';
import fc from 'fast-check';
import type { TranscriptItem } from '../src/shared/types';
import { groupTranscript } from '../src/renderer/src/components/transcript/grouping';
import { createTranscriptGrouper } from '../src/renderer/src/components/transcript/grouping-cache';

const kinds = ['user', 'assistant', 'thinking', 'tool', 'turn', 'info'] as const;
function item(n: number, kind: typeof kinds[number]): TranscriptItem {
  const base = { id: `i${n}`, ts: n };
  switch (kind) {
    case 'user': return { ...base, kind, text: 'prompt' };
    case 'assistant': return { ...base, kind, text: 'answer' };
    case 'thinking': return { ...base, kind: 'assistant', text: '', thinking: 'reasoning' };
    case 'tool': return { ...base, kind, name: 'shell', status: 'done' };
    case 'turn': return { ...base, kind, status: 'completed', durationMs: 123 };
    case 'info': return { ...base, kind, text: 'notice', level: 'info' };
  }
}

it('matches full grouping across append, revision, truncation, prepend and thinking toggles', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(...kinds), { maxLength: 60 }), (sequence) => {
    const group = createTranscriptGrouper();
    let items: TranscriptItem[] = [];
    for (const [i, kind] of sequence.entries()) {
      items = [...items, item(i, kind)];
      expect(group(items, true)).toEqual(groupTranscript(items, true));
    }
    for (let i = 0; i < items.length; i++) {
      items = items.map((row, at) => at === i ? item(i, 'thinking') : row);
      expect(group(items, true)).toEqual(groupTranscript(items, true));
      expect(group(items, false)).toEqual(groupTranscript(items, false));
    }
    items = [item(-1, 'tool'), ...items];
    expect(group(items, true)).toEqual(groupTranscript(items, true));
    while (items.length) {
      items = items.slice(0, -1);
      expect(group(items, true)).toEqual(groupTranscript(items, true));
    }
  }), { seed: 812661, numRuns: 200 });
});

it('retains closed chunk identity and does not mutate previously returned work', () => {
  const group = createTranscriptGrouper();
  const items = [item(1, 'user'), item(2, 'tool'), item(3, 'turn'), item(4, 'user'), item(5, 'tool')];
  const first = group(items, true);
  const frozen = structuredClone(first);
  const second = group([...items, item(6, 'turn')], true);
  expect(first).toEqual(frozen);
  expect(second[1]).toBe(first[1]);
  expect(second).toEqual(groupTranscript([...items, item(6, 'turn')], true));
});
