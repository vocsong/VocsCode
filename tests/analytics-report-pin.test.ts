/**
 * Characterization pin for the execution-log reports (reliability and code output) behind the
 * analytics dashboard and the code.vocs.io snapshot. The fixture was captured from the reports as
 * they were before the performance rework of those functions: per report, a SHA-256 of its
 * canonical JSON (every member, ordering, and absent-versus-undefined value), a SHA-256 of its JSON
 * as built (key order, the bytes the relay uploads) and its headline counts. Any change to a count,
 * a rate, an ordering or a member fails here. A deliberate report change must update the fixture in
 * the same PR and say why.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonical, pinData, pinDigest, pinReportsRaw, type PinEntry } from './fixtures/analytics-pin-data';

const FIXTURE = new URL('./fixtures/analytics-report-pin.json', import.meta.url);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('analytics report pin', () => {
  it('covers the groupings the reports split by', () => {
    const { records, turns } = pinData();
    expect(records).toHaveLength(900);
    expect(new Set(records.map((r) => r.harness)).size).toBe(5);
    expect(records.some((r) => r.model === undefined)).toBe(true);
    expect(records.some((r) => r.model?.includes('|'))).toBe(true);
    expect(records.some((r) => r.weight !== undefined)).toBe(true);
    expect(records.some((r) => r.facts.status === 'declined')).toBe(true);
    expect(records.some((r) => r.derived.outcome === 'failure')).toBe(true);
    expect(turns.some((t) => t.status === 'open')).toBe(true);
  });

  it('reliability and code-output reports for every range match the captured output', () => {
    const expected = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, PinEntry>;
    const raw = pinReportsRaw();
    const actual = pinDigest(canonical(raw), sha256, raw);
    expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
    // One report at a time, headline first, so a failure names the report and range that moved.
    for (const key of Object.keys(expected)) {
      expect({ [key]: actual[key]!.headline }).toEqual({ [key]: expected[key]!.headline });
      expect({ [key]: actual[key]!.sha256 }).toEqual({ [key]: expected[key]!.sha256 });
      // Byte order too: the relay uploads these reports as JSON text.
      expect({ [key]: actual[key]!.rawSha256 }).toEqual({ [key]: expected[key]!.rawSha256 });
    }
  });
});
