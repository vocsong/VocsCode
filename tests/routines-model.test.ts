import { expect, it } from 'vitest';
import { afterFire, isRoutineOutcome, nextFrom, timerDelay, validateRoutineInput } from '../src/shared/routines';

it('does not accept a dropped-expired log entry as a stored outcome', () => {
  expect(isRoutineOutcome({ at: 1, result: 'dropped-expired' })).toBe(false);
});

it('keeps interval cadence through missed slots', () => {
  expect(afterFire({ kind: 'every', spec: '1m', nextRunAt: 60_000 }, 192_000)).toBe(240_000);
  expect(afterFire({ kind: 'every', spec: '1m', nextRunAt: 60_000 }, 180_000)).toBe(240_000);
});

it('uses local time for daily fires, including today, tomorrow and the exact minute', () => {
  const now = new Date(2026, 11, 4, 14, 30).getTime();
  expect(nextFrom('at', '17:00', now)).toBe(new Date(2026, 11, 4, 17).getTime());
  expect(nextFrom('at', '09:00', now)).toBe(new Date(2026, 11, 5, 9).getTime());
  expect(nextFrom('at', '14:30', now)).toBe(now);
  expect(afterFire({ kind: 'at', spec: '14:30', nextRunAt: now }, now)).toBe(new Date(2026, 11, 5, 14, 30).getTime());
  expect(nextFrom('in', '45s', now)).toBe(now + 45_000);
  expect(timerDelay(now, now)).toBe(0);
  expect(timerDelay(now + 3_000_000_000, now)).toBe(2_147_483_647);
});

it('validates the boundaries of the routine grammar and text fields', () => {
  const input = { kind: 'every', name: 'x'.repeat(60), prompt: 'p'.repeat(4000), spec: '60s' };
  for (const spec of ['60s', '24h']) expect(validateRoutineInput({ ...input, spec })).toEqual({ ...input, spec });
  for (const spec of ['59s', '25h', '1.5m', '-1h', '24H', '1m\n']) expect(() => validateRoutineInput({ ...input, spec })).toThrow();
  for (const patch of [{ kind: 'at', spec: '24:00' }, { kind: 'in', spec: '99999999999999h' }, { kind: 'daily' }, { name: '' }, { prompt: ' ' }, { name: 'x'.repeat(61) }, { prompt: 'x'.repeat(4001) }]) {
    expect(() => validateRoutineInput({ ...input, ...patch })).toThrow();
  }
});
