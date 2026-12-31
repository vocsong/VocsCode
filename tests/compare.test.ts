import { expect, it } from 'vitest';
import { byCodeUnit } from '../src/shared/compare';

it('orders strings exactly as a bare .sort() does', () => {
  const texts = ['b', 'a', 'B', 'a', '', 'é', 'e\u0301', 'z', '10', '9', 'a-b', 'a_b', 'a.md', 'A.md', '\uffff', '😀', '\ud83d', 'ß', 'İ', 'i'];
  const bare = [...texts];
  bare.sort();
  expect([...texts].sort(byCodeUnit)).toEqual(bare);
  expect([...texts].reverse().sort(byCodeUnit)).toEqual(bare);
  expect(byCodeUnit('a', 'a')).toBe(0);
});
