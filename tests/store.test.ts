/**
 * Focused regression tests for Slice 3 hybrid storage optimizations in SessionStore, SessionManager,
 * and SearchIndex:
 *   - Lazy idle/archive transcript compaction (>2x live bytes OR >1 MiB waste, atomic rewrite, sidecar refresh)
 *   - Never rewrites during active streaming / pending writes
 *   - Oversized tool-output blob externalization (>256 KiB UTF-8) with content-addressed deduplication
 *   - Lazy blob hydration (readToolOutputBlob, exportMarkdown) and cleanup on clear/rewrite/compact/delete
 *   - Safe pruning of stale archived native Pi logs without losing active piSessionFile or subagents/
 *   - SearchIndex tool-output FTS5 character cap
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import type { DiagnosticEventInput, DiagnosticsLogger } from '../src/main/diagnostics';
import type { RuntimeResolver } from '../src/main/runtime';
import { itemText, MAX_TOOL_OUTPUT_SEARCH_CHARS } from '../src/main/search';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import {
  COMPACT_WASTE_BYTES,
  SessionStore,
  TOOL_OUTPUT_BLOB_THRESHOLD,
  TOOL_OUTPUT_PREVIEW_BYTES
} from '../src/main/store';
import { TRANSCRIPT_INDEX_FILENAME } from '../src/main/transcript-index';
import type { SessionMeta } from '../src/shared/types';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-store-s3-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeMeta(id: string, cwd: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    config: { harness: 'native', permissionMode: 'ask', projectRoot: cwd },
    cwd,
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
    ...overrides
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

describe('what only a live runtime knows', () => {
  it('is neither written nor believed when it is read back', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    await store.upsert(makeMeta('s1', dir, { compacting: { waiting: true } }));
    const index = path.join(dir, 'sessions.json');
    expect(await fs.readFile(index, 'utf8')).not.toContain('compacting');
    await fs.writeFile(index, JSON.stringify([makeMeta('s1', dir, { compacting: {} })]));
    const again = new SessionStore(dir);
    await again.load();
    expect(again.get('s1')?.compacting).toBeUndefined();
  });
});

describe('Transcript idle/archive compaction', () => {
  it('skips compaction below both >2x ratio and >1 MiB waste thresholds', async () => {
    const dir = await makeTempDir();
    const diag = makeDiagnostics();
    const store = new SessionStore(dir, () => undefined, diag.logger);
    await store.load();
    await store.upsert(makeMeta('s1', dir));
    await store.appendTranscript('s1', { id: 'u1', kind: 'user', ts: 1, text: 'hello world' });
    await store.appendTranscript('s1', { id: 'a1', kind: 'assistant', ts: 2, text: 'initial response' });
    // One tiny duplicate (total file < 2x live bytes and waste < 1 MiB) must not rewrite.
    await store.appendTranscript('s1', { id: 'a1', kind: 'assistant', ts: 2, text: 'final response '.repeat(20) });

    const res = await store.compactTranscript('s1', { reason: 'idle' });
    expect(res.compacted).toBe(false);
    expect(res.bytesAfter).toBe(res.bytesBefore);
    expect(diag.events.some((e) => e.event === 'store.transcript_compact')).toBe(false);
  });

  it('compacts atomically when waste exceeds >2x live size, refreshes sidecar, and emits diagnostics', async () => {
    const dir = await makeTempDir();
    const diag = makeDiagnostics();
    const store = new SessionStore(dir, () => undefined, diag.logger);
    await store.load();
    await store.upsert(makeMeta('s1', dir));
    await store.appendTranscript('s1', { id: 'u1', kind: 'user', ts: 1, text: 'explain architecture' });
    // Simulate 15 streaming checkpoints of the same assistant item.
    for (let i = 1; i <= 15; i++) {
      await store.appendTranscript('s1', {
        id: 'a1',
        kind: 'assistant',
        ts: 2,
        text: `checkpoint ${i}: ${'streaming text '.repeat(120)}`
      });
    }
    await store.appendTranscript('s1', { id: 't1', kind: 'turn', ts: 3, status: 'completed' });

    const res = await store.compactTranscript('s1', { reason: 'idle' });
    expect(res.compacted).toBe(true);
    expect(res.bytesAfter).toBeLessThan(res.bytesBefore / 3);
    expect(res.items).toBe(3);

    // Logical items remain exact and in first-occurrence order.
    const items = await store.readTranscript('s1');
    expect(items.map((it) => it.id)).toEqual(['u1', 'a1', 't1']);
    expect(items[1]).toMatchObject({ id: 'a1', text: expect.stringContaining('checkpoint 15:') });

    // Sidecar is refreshed immediately so a cold store hits the sidecar without rebuilding.
    const diagCold = makeDiagnostics();
    const cold = new SessionStore(dir, () => undefined, diagCold.logger);
    await cold.load();
    const idx = await cold.getTranscriptIndex('s1');
    expect(idx?.orderedIds).toEqual(['u1', 'a1', 't1']);
    expect(diagCold.events.some((e) => e.event === 'store.transcript_index' && e.meta?.hit === 'sidecar')).toBe(true);

    const compactEvent = diag.events.find((e) => e.event === 'store.transcript_compact');
    expect(compactEvent).toMatchObject({
      subsystem: 'storage',
      sessionId: 's1',
      ok: true,
      meta: expect.objectContaining({
        bytesBefore: res.bytesBefore,
        bytesAfter: res.bytesAfter,
        reason: 'idle'
      })
    });
  });

  it('compacts when wasted bytes exceed 1 MiB even when total size is under 2x live size', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    await store.upsert(makeMeta('s1', dir));

    // Create ~2.5 MiB of unique live rows plus ~1.2 MiB of wasted duplicate rows (ratio ~1.5x < 2x, waste > 1 MiB).
    for (let i = 0; i < 20; i++) {
      await store.appendTranscript('s1', { id: `live_${i}`, kind: 'assistant', ts: i, text: `L${i}:${'a'.repeat(120 * 1024)}` });
    }
    for (let i = 0; i < 10; i++) {
      await store.appendTranscript('s1', { id: 'dup_target', kind: 'assistant', ts: 999, text: `D${i}:${'b'.repeat(130 * 1024)}` });
    }

    const res = await store.compactTranscript('s1', { reason: 'archive' });
    expect(res.compacted).toBe(true);
    expect(res.bytesBefore - res.bytesAfter).toBeGreaterThan(COMPACT_WASTE_BYTES);
    expect(res.items).toBe(21);
  });

  it('skips compaction while pending streaming items are buffered', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    await store.upsert(makeMeta('s1', dir));
    for (let i = 0; i < 10; i++) {
      await store.appendTranscript('s1', { id: 'a1', kind: 'assistant', ts: 1, text: `step ${i} ${'x'.repeat(500)}` });
    }
    await store.reserveTranscriptPosition('s1', { id: 'a2', kind: 'assistant', ts: 2, text: 'streaming...', streaming: true });

    const res = await store.compactTranscript('s1', { reason: 'idle' });
    expect(res.compacted).toBe(false);
  });
});

describe('Oversized tool-output blob externalization (>256 KiB)', () => {
  it('keeps <=256 KiB outputs inline and externalizes >256 KiB outputs once with lazy hydration and cleanup', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    await store.upsert(makeMeta('s1', dir));

    // Inline output right at the threshold stays inline with no blob ref.
    const inlineOutput = 'a'.repeat(TOOL_OUTPUT_BLOB_THRESHOLD);
    await store.appendTranscript('s1', {
      id: 'tool_inline',
      kind: 'tool',
      ts: 1,
      name: 'Bash',
      status: 'done',
      output: inlineOutput
    });
    const blobsDir = path.join(dir, 'sessions', 's1', 'blobs');
    await expect(fs.access(blobsDir)).rejects.toThrow();

    // Oversized output (>256 KiB UTF-8, including multibyte chars) is externalized.
    const headMarker = 'HEAD_MARKER_START\n';
    const tailMarker = '\nTAIL_MARKER_EXIT_CODE_1';
    const hugeOutput = `${headMarker}${'🚀 payload line 0123456789\n'.repeat(12_000)}${tailMarker}`;
    const hugeBytes = Buffer.byteLength(hugeOutput, 'utf8');
    expect(hugeBytes).toBeGreaterThan(TOOL_OUTPUT_BLOB_THRESHOLD);

    await store.appendTranscript('s1', {
      id: 'tool_huge_1',
      kind: 'tool',
      ts: 2,
      name: 'Bash',
      hint: 'execute',
      summary: 'npm test',
      status: 'error',
      output: hugeOutput
    });
    // Identical output on a second tool call reuses the same content-addressed blob file.
    await store.appendTranscript('s1', {
      id: 'tool_huge_2',
      kind: 'tool',
      ts: 3,
      name: 'Bash',
      hint: 'execute',
      summary: 'npm test',
      status: 'error',
      output: hugeOutput
    });

    const blobFiles = await fs.readdir(blobsDir);
    expect(blobFiles).toHaveLength(1);

    const items = await store.readTranscript('s1');
    const inlineItem = items.find((it) => it.id === 'tool_inline');
    const hugeItem1 = items.find((it) => it.id === 'tool_huge_1');
    const hugeItem2 = items.find((it) => it.id === 'tool_huge_2');
    expect(inlineItem?.kind === 'tool' && inlineItem.outputBlob).toBeUndefined();
    expect(hugeItem1?.kind === 'tool' && hugeItem1.outputBlob).toBeDefined();
    if (hugeItem1?.kind !== 'tool' || !hugeItem1.outputBlob || hugeItem2?.kind !== 'tool' || !hugeItem2.outputBlob) {
      throw new Error('expected externalized tool items');
    }
    expect(hugeItem1.outputBlob.hash).toBe(hugeItem2.outputBlob.hash);
    expect(hugeItem1.outputBlob.bytes).toBe(hugeBytes);
    expect(hugeItem1.outputBlob.previewBytes).toBeLessThanOrEqual(TOOL_OUTPUT_PREVIEW_BYTES + 256);
    expect(hugeItem1.output).toContain(headMarker.trim());
    expect(hugeItem1.output).toContain(tailMarker.trim());

    // Lazy hydration returns the exact original UTF-8 string byte-for-byte.
    const hydrated = await store.readToolOutputBlob('s1', hugeItem1.outputBlob.hash);
    expect(hydrated).toBe(hugeOutput);
    await expect(store.readToolOutputBlob('s1', '../escape')).rejects.toThrow('Invalid blob hash');
    expect(await store.readToolOutputBlob('s1', '0'.repeat(64))).toBeNull();

    // Export markdown hydrates the full blob on demand.
    const manager = new SessionManager({
      store,
      settings: { get: () => defaultSettings() } as unknown as SettingsStore,
      runtime: undefined as unknown as RuntimeResolver,
      analytics: { recordUsage: vi.fn(), recordTurn: vi.fn(), touchSession: vi.fn(), recordToolCall: vi.fn(), recordUserMessage: vi.fn(), recordUserInputs: vi.fn(), flush: vi.fn(async () => undefined) } as unknown as AnalyticsStore,
      getSecret: async () => undefined,
      pushEvent: vi.fn(),
      pushSessions: vi.fn(),
      notify: vi.fn(),
      log: vi.fn()
    });
    const exported = await manager.exportMarkdown('s1');
    expect(exported).toContain(hugeOutput);

    // Clearing the transcript removes all blob files and the empty blobs directory.
    await store.rewriteTranscript('s1', []);
    await expect(fs.access(blobsDir)).rejects.toThrow();

    // Deleting a session removes its blobs too.
    await store.appendTranscript('s1', {
      id: 'tool_delete',
      kind: 'tool',
      ts: 4,
      name: 'Bash',
      status: 'done',
      output: hugeOutput
    });
    expect((await fs.readdir(blobsDir)).length).toBe(1);
    await store.remove('s1');
    await expect(fs.access(path.join(dir, 'sessions', 's1'))).rejects.toThrow();
  });

  it('caps SearchIndex tool output text while keeping head and tail searchable', () => {
    const output = `START_TOKEN ${'m'.repeat(30_000)} END_TOKEN`;
    const extracted = itemText({
      id: 't1',
      kind: 'tool',
      ts: 1,
      name: 'Bash',
      summary: 'run build',
      status: 'done',
      output
    });
    expect(extracted).not.toBeNull();
    expect(extracted!.text).toContain('START_TOKEN');
    expect(extracted!.text).toContain('END_TOKEN');
    expect(extracted!.text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_SEARCH_CHARS + 100);
  });
});

describe('Archive compaction & safe archived Pi log pruning', () => {
  it('prunes stale archived Pi logs while preserving active piSessionFile and subagents/', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    const piDir = path.join(dir, 'sessions', 's_pi', 'pi');
    const subagentsDir = path.join(piDir, 'subagents');
    const promptDir = path.join(piDir, 'prompt-abandoned');
    await fs.mkdir(subagentsDir, { recursive: true });
    await fs.mkdir(promptDir, { recursive: true });

    const activeLog = path.join(piDir, 'active-session.jsonl');
    const staleLog = path.join(piDir, 'old-session.jsonl');
    const subagentFile = path.join(subagentsDir, 'run1.json');
    await fs.writeFile(activeLog, '{"active":true}\n', 'utf8');
    await fs.writeFile(staleLog, 'x'.repeat(4096), 'utf8');
    await fs.writeFile(subagentFile, '{"run":1}', 'utf8');
    await fs.writeFile(path.join(promptDir, 'tool.txt'), 'temp', 'utf8');

    await store.upsert(makeMeta('s_pi', dir, { harnessRef: { piSessionFile: activeLog } }));
    const pruned = await store.pruneArchivedPiLogs('s_pi', activeLog);
    expect(pruned.removedFiles).toBe(2);
    expect(pruned.savedBytes).toBe(4096);
    await expect(fs.access(activeLog)).resolves.toBeUndefined();
    await expect(fs.access(subagentFile)).resolves.toBeUndefined();
    await expect(fs.access(staleLog)).rejects.toThrow();
    await expect(fs.access(promptDir)).rejects.toThrow();
  });

  it('triggers compaction and Pi log pruning when SessionManager archives a session', async () => {
    const dir = await makeTempDir();
    const store = new SessionStore(dir);
    await store.load();
    const meta = makeMeta('s_arch', dir);
    await store.upsert(meta);
    for (let i = 0; i < 12; i++) {
      await store.appendTranscript('s_arch', { id: 'a1', kind: 'assistant', ts: 1, text: `draft ${i} ${'z'.repeat(800)}` });
    }
    const transcriptFile = path.join(dir, 'sessions', 's_arch', 'transcript.jsonl');
    const sizeBefore = (await fs.stat(transcriptFile)).size;

    const manager = new SessionManager({
      store,
      settings: { get: () => defaultSettings() } as unknown as SettingsStore,
      runtime: undefined as unknown as RuntimeResolver,
      analytics: { recordUsage: vi.fn(), recordTurn: vi.fn(), touchSession: vi.fn(), recordToolCall: vi.fn(), recordUserMessage: vi.fn() } as unknown as AnalyticsStore,
      getSecret: async () => undefined,
      pushEvent: vi.fn(),
      pushSessions: vi.fn(),
      notify: vi.fn(),
      log: vi.fn()
    });

    await manager.setArchived('s_arch', true);
    // Wait for background compaction queued on archive to settle.
    await store.getTranscriptIndex('s_arch');
    const sizeAfter = (await fs.stat(transcriptFile)).size;
    expect(sizeAfter).toBeLessThan(sizeBefore / 3);
    await expect(fs.access(path.join(dir, 'sessions', 's_arch', TRANSCRIPT_INDEX_FILENAME))).resolves.toBeUndefined();
  });
});
