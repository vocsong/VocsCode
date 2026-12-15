/**
 * utcDayOf is memoised by day for the reports' per-record trend buckets. Whatever order it is
 * asked in, it must answer exactly what `new Date(ts).toISOString().slice(0, 10)` does, including
 * throwing for a time `Date` cannot represent.
 */
import { describe, expect, it, vi } from 'vitest';

const DAY = 86_400_000;
const MAX = 8.64e15;
const SAMPLES = [0, -0, 0.5, -0.5, -1, -1.5, 1, DAY - 1, DAY - 0.5, DAY, -DAY, -DAY + 0.5, -DAY - 0.5, 1_700_000_000_000.75, -1_700_000_000_000.25, MAX, -MAX, MAX - 0.5, -MAX + 0.5, MAX - DAY + 0.25];
const INVALID = [NaN, Infinity, -Infinity, MAX + 1, -MAX - 1, MAX + 2];

function reference(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

async function freshUtcDayOf(): Promise<(ts: number) => string> {
  vi.resetModules();
  return (await import('../src/shared/analytics/reliability')).utcDayOf;
}

describe('utcDayOf', () => {
  it.each([['ascending', [...SAMPLES]], ['descending', [...SAMPLES].reverse()], ['shuffled', [...SAMPLES].sort((a, b) => (a * 7919) % 13 - (b * 7919) % 13)]])('matches Date for every timestamp, asked in %s order', async (_order, order) => {
    const utcDayOf = await freshUtcDayOf();
    for (const ts of order) expect([ts, utcDayOf(ts)]).toEqual([ts, reference(ts)]);
    // Asked again, from the memo.
    for (const ts of order) expect([ts, utcDayOf(ts)]).toEqual([ts, reference(ts)]);
  });

  it('throws where Date throws, before and after the day is memoised', async () => {
    const utcDayOf = await freshUtcDayOf();
    for (const ts of INVALID) expect(() => utcDayOf(ts)).toThrow(RangeError);
    for (const ts of SAMPLES) utcDayOf(ts);
    for (const ts of INVALID) expect(() => utcDayOf(ts)).toThrow(RangeError);
  });
});
