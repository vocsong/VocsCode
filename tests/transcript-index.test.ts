/**
 * Regression tests for persisted `.idx.json` byte-offset sidecars for `transcript.jsonl`:
 *   - Cold-open sidecar hit avoids reading/parsing the entire `transcript.jsonl`
 *   - Missing, stamp-mismatched, or corrupt sidecars transparently rebuild and rewrite atomically
 *   - Incremental appends keep the sidecar updated and rewrites/repricing invalidate it
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiagnosticEventInput, DiagnosticsLogger } from '../src/main/diagnostics';
import { SessionStore } from '../src/main/store';
import {
  TRANSCRIPT_INDEX_FILENAME,
  TRANSCRIPT_INDEX_VERSION,
  readPersistedTranscriptIndex,
  statTranscriptFile
} from '../src/main/transcript-index';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-transcript-idx-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeMeta(id: string): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    config: { harness: 'native', permissionMode: 'ask', projectRoot: '/repo' },
    cwd: '/repo',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
  } as SessionMeta;
}

function makeDiagnostics() {
  const events: DiagnosticEventInput[] = [];
  return {
    events,
    logger: {
      emit(event: DiagnosticEventInput): void {
        events.push(event);
      }
    } as unknown as DiagnosticsLogger
  };
}

describe('Persisted transcript.idx.json sidecar', () => {
  it('persists sidecar on first build and skips scanning transcript.jsonl on cold open hit', async () => {
    const dir = await makeTempDir();
    const diag1 = makeDiagnostics();
    const store1 = new SessionStore(dir, () => undefined, diag1.logger);
    await store1.load();
    await store1.upsert(makeMeta('s1'));
    for (let i = 0; i < 40; i++) {
      await store1.appendTranscript('s1', { id: `m_${i}`, kind: 'user', ts: 1000 + i, text: `message ${i} ${'x'.repeat(200)}` });
    }
    // Supersede an earlier item to prove first-occurrence ordering + last-write-wins spans persist accurately.
    await store1.appendTranscript('s1', { id: 'm_5', kind: 'user', ts: 1005, text: 'updated m_5 body' });

    const firstIndex = await store1.getTranscriptIndex('s1');
    expect(firstIndex).not.toBeNull();
    expect(firstIndex!.orderedIds).toHaveLength(40);
    expect(diag1.events.some((e) => e.event === 'store.transcript_index' && e.meta?.hit === 'rebuild')).toBe(true);

    const sidecarPath = path.join(dir, 'sessions', 's1', TRANSCRIPT_INDEX_FILENAME);
    const persistedRaw = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
    expect(persistedRaw.version).toBe(TRANSCRIPT_INDEX_VERSION);
    expect(persistedRaw.orderedIds).toHaveLength(40);

    // Cold open on a brand-new SessionStore over the same directory: must hit sidecar without opening transcript.jsonl for indexing.
    const diag2 = makeDiagnostics();
    const store2 = new SessionStore(dir, () => undefined, diag2.logger);
    await store2.load();
    const transcriptPath = path.join(dir, 'sessions', 's1', 'transcript.jsonl');
    const openSpy = vi.spyOn(fs, 'open');

    const coldIndex = await store2.getTranscriptIndex('s1');
    expect(coldIndex).not.toBeNull();
    expect(coldIndex!.orderedIds).toEqual(firstIndex!.orderedIds);
    expect(coldIndex!.spans).toEqual(firstIndex!.spans);
    expect(diag2.events.some((e) => e.event === 'store.transcript_index' && e.meta?.hit === 'sidecar')).toBe(true);
    // `getTranscriptIndex` must not open `transcript.jsonl` at all when sidecar matches.
    expect(openSpy.mock.calls.some(([p]) => String(p) === transcriptPath)).toBe(false);

    // Paged read still decodes the exact latest content for the updated item.
    const page = await store2.readTranscriptPage('s1', { start: 4, end: 7 });
    expect(page.items.map((it) => it.id)).toEqual(['m_4', 'm_5', 'm_6']);
    expect(page.items[1]).toMatchObject({ id: 'm_5', text: 'updated m_5 body' });
  });

  it('rebuilds transparently on missing sidecar, stamp mismatch, or corrupt JSON and rewrites atomically', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    await store.upsert(makeMeta('s1'));
    await store.appendTranscript('s1', { id: 'u1', kind: 'user', ts: 1, text: 'hello' });
    await store.appendTranscript('s1', { id: 'u2', kind: 'user', ts: 2, text: 'world' });
    await store.getTranscriptIndex('s1');

    const transcriptPath = path.join(dir, 'sessions', 's1', 'transcript.jsonl');
    const sidecarPath = path.join(dir, 'sessions', 's1', TRANSCRIPT_INDEX_FILENAME);

    // 1. Corrupt JSON -> cold open rebuilds and fixes the sidecar on disk.
    await fs.writeFile(sidecarPath, '{not valid json', 'utf8');
    const diagCorrupt = makeDiagnostics();
    const cold1 = new SessionStore(dir, () => undefined, diagCorrupt.logger);
    await cold1.load();
    const rebuilt1 = await cold1.getTranscriptIndex('s1');
    expect(rebuilt1?.orderedIds).toEqual(['u1', 'u2']);
    expect(diagCorrupt.events.some((e) => e.event === 'store.transcript_index' && e.meta?.hit === 'rebuild')).toBe(true);
    const stamp1 = await statTranscriptFile(transcriptPath);
    expect(await readPersistedTranscriptIndex(sidecarPath, stamp1!, false)).not.toBeNull();

    // 2. Out-of-bounds span / version mismatch -> rejected and rebuilt.
    const badSpanSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
    badSpanSidecar.spans[0] = { offset: 0, length: 999_999 };
    await fs.writeFile(sidecarPath, JSON.stringify(badSpanSidecar), 'utf8');
    expect(await readPersistedTranscriptIndex(sidecarPath, stamp1!, false)).toBeNull();

    // 3. Stamp mismatch (external append to transcript.jsonl) -> rebuilds with new item.
    await fs.appendFile(transcriptPath, `${JSON.stringify({ id: 'u3', kind: 'user', ts: 3, text: 'external' })}\n`, 'utf8');
    const diagMismatch = makeDiagnostics();
    const cold2 = new SessionStore(dir, () => undefined, diagMismatch.logger);
    await cold2.load();
    const rebuilt2 = await cold2.getTranscriptIndex('s1');
    expect(rebuilt2?.orderedIds).toEqual(['u1', 'u2', 'u3']);
    expect(diagMismatch.events.some((e) => e.event === 'store.transcript_index' && e.meta?.hit === 'rebuild')).toBe(true);
  });

  it('updates sidecar incrementally on appends and invalidates it on rewrite and repriceTurns', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    await store.upsert(makeMeta('s1'));
    await store.appendTranscript('s1', { id: 'u1', kind: 'user', ts: 1, text: 'start' });
    await store.getTranscriptIndex('s1');

    // Incremental append while index is loaded updates sidecar after flush.
    const turnItem: TranscriptItem = { id: 't1', kind: 'turn', ts: 2, status: 'completed', costUsd: 1.5 };
    await store.appendTranscript('s1', turnItem);
    await store.flushTranscriptIndex('s1');

    const diagCold = makeDiagnostics();
    const cold = new SessionStore(dir, () => undefined, diagCold.logger);
    await cold.load();
    const idx = await cold.getTranscriptIndex('s1');
    expect(idx?.orderedIds).toEqual(['u1', 't1']);
    expect(diagCold.events.some((e) => e.event === 'store.transcript_index' && e.meta?.hit === 'sidecar')).toBe(true);

    // repriceTurns invalidates sidecar so stale byte offsets are removed.
    const sidecarPath = path.join(dir, 'sessions', 's1', TRANSCRIPT_INDEX_FILENAME);
    await store.repriceTurns('s1', () => 0.25);
    await expect(fs.access(sidecarPath)).rejects.toThrow();

    // Rebuild sidecar, then rewriteTranscript invalidates it again.
    await store.getTranscriptIndex('s1');
    await expect(fs.access(sidecarPath)).resolves.toBeUndefined();
    await store.rewriteTranscript('s1', []);
    await expect(fs.access(sidecarPath)).rejects.toThrow();
  });
});
