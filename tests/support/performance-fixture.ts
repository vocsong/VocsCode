import { createHash } from 'node:crypto';
import type { SessionEventEnvelope, SessionMeta, TranscriptItem } from '../../src/shared/types';

export const PERFORMANCE_SEED = 0x20261201;
export const SESSION_SIZES = [50, 500] as const;
export const HISTORY_SIZES = [200, 20_000] as const;
export const PAGE_REQUESTS = { tail: { limit: 100 }, older: { start: 9990, end: 10090, limit: 100 } } as const;
export const LONG_SESSION_ID = 'perf-session-0';
export const EPOCH = 1_800_000_000_000;

function seededText(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return `synthetic ${state.toString(16).padStart(8, '0')} café 雪 🧪`;
  };
}

export function sessionFixture(size: (typeof SESSION_SIZES)[number], seed = PERFORMANCE_SEED): SessionMeta[] {
  const next = seededText(seed);
  return Array.from({ length: size }, (_, i) => ({
    id: `perf-session-${i}`,
    title: next(),
    createdAt: EPOCH + i,
    updatedAt: EPOCH + i,
    cwd: '/synthetic/project',
    config: { harness: 'pi', permissionMode: 'ask', projectRoot: '/synthetic/project' },
    harnessRef: {},
    status: 'idle',
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
  }));
}

export function historyFixture(size: (typeof HISTORY_SIZES)[number], seed = PERFORMANCE_SEED): TranscriptItem[] {
  const next = seededText(seed);
  return Array.from({ length: size }, (_, i): TranscriptItem => {
    const base = { id: `perf-item-${i}`, ts: EPOCH + i };
    const text = next();
    if (i % 4 === 0) return { ...base, kind: 'user', text };
    if (i % 4 === 1) return { ...base, kind: 'tool', name: 'synthetic', hint: 'read', output: text, status: 'done' };
    if (i % 4 === 2) return { ...base, kind: 'assistant', text };
    return { ...base, kind: 'turn', status: 'completed', durationMs: 10 };
  });
}

/** 20,000 logical items, 20,002 complete records, and one interrupted last record, LF/UTF-8. */
export function longTranscriptJsonl(): string {
  const rows = historyFixture(20_000);
  const revisedMiddle = { ...rows[10000], text: 'synthetic middle revision 雪' };
  const revisedEnd = { ...rows[19998], text: 'synthetic tail revision 🧪' };
  return [...rows, revisedMiddle, revisedEnd].map((item) => JSON.stringify(item)).join('\n') + '\n{"id":"perf-item-torn';
}

/** Same two-item open tail and 100 frames for both history sizes. No harness is started. */
export function streamingFixture(seed = PERFORMANCE_SEED): SessionEventEnvelope[] {
  const next = seededText(seed);
  const send = (seq: number, event: SessionEventEnvelope['event']): SessionEventEnvelope => ({ sessionId: LONG_SESSION_ID, ts: EPOCH + 20_000 + seq, seq, event });
  return [
    send(1, { type: 'item.upsert', item: { id: 'perf-live-tool', ts: EPOCH + 20_001, kind: 'tool', name: 'synthetic', status: 'running' } }),
    send(2, { type: 'item.upsert', item: { id: 'perf-live-answer', ts: EPOCH + 20_002, kind: 'assistant', text: '', streaming: true } }),
    ...Array.from({ length: 100 }, (_, i) => send(i + 3, { type: 'item.delta', id: 'perf-live-answer', textDelta: `${next()}\n` }))
  ];
}

/** Canonical object keys, significant array order. Only call with synthetic/projected values. */
export function performanceFingerprint(value: unknown): string {
  const json = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  return createHash('sha256').update(json).digest('hex');
}

export function jsonlFingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
