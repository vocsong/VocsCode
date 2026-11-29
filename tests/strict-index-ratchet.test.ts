/**
 * The noUncheckedIndexedAccess ratchet (scripts/strict-index-ratchet.mjs, run by `npm run typecheck`):
 * fingerprints ignore line numbers, repeated identical lines are counted, and only new occurrences
 * fail. The full tsc run lives in the typecheck chain; this pins the comparison logic.
 */
import { describe, expect, it } from 'vitest';
import { BASELINE_FILE, diff, parseErrors, PROJECTS, readBaseline, tally } from '../scripts/strict-index-ratchet.mjs';

const source: Record<string, string[]> = {
  'src/a.ts': ['const xs: string[] = [];', '  const first = xs[0].trim();', 'const again = xs[0].trim();', '  const first = xs[0].trim();'],
};
const read = (file: string) => source[file] ?? [];

describe('strict-index ratchet', () => {
  it('fingerprints by file, code and trimmed line text, not line number', () => {
    const errors = parseErrors([
      "src/a.ts(2,17): error TS2532: Object is possibly 'undefined'.",
      'src\\a.ts(4,17): error TS2532: Object is possibly \'undefined\'.',
      "src/a.ts(3,15): error TS2532: Object is possibly 'undefined'.",
      '  continuation line of a long message',
      'Found 3 errors.',
    ].join('\r\n'), read);
    expect(errors.map((e) => e.fingerprint)).toEqual([
      'src/a.ts|TS2532|const first = xs[0].trim();',
      'src/a.ts|TS2532|const first = xs[0].trim();',
      'src/a.ts|TS2532|const again = xs[0].trim();',
    ]);
    expect(tally(errors)).toEqual({ 'src/a.ts|TS2532|const first = xs[0].trim();': 2, 'src/a.ts|TS2532|const again = xs[0].trim();': 1 });
  });

  it('fails only on new occurrences and reports fixed ones', () => {
    const baseline = { a: 2, b: 1 };
    expect(diff(baseline, { a: 2, b: 1 })).toEqual({ added: [], fixed: [] });
    expect(diff(baseline, { a: 1 })).toEqual({ added: [], fixed: [{ fingerprint: 'a', count: 1 }, { fingerprint: 'b', count: 1 }] });
    expect(diff(baseline, { a: 3, b: 1, c: 1 })).toEqual({ added: [{ fingerprint: 'a', count: 1 }, { fingerprint: 'c', count: 1 }], fixed: [] });
  });

  it('keeps a committed baseline for every project it checks', () => {
    const baseline = readBaseline();
    expect(BASELINE_FILE).toBe('scripts/strict-index-baseline.json');
    expect(Object.keys(baseline.projects).sort()).toEqual([...PROJECTS].sort());
    for (const entries of Object.values(baseline.projects)) {
      for (const [fingerprint, count] of Object.entries(entries)) {
        expect(fingerprint).toMatch(/^[^|]+\|TS\d+\|/);
        expect(count).toBeGreaterThan(0);
      }
    }
  });
});
