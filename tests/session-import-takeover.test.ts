import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SearchIndex } from '../src/main/search';
import { SessionStore } from '../src/main/store';
import { deferred } from '../src/main/util/async';
import type { TranscriptItem } from '../src/shared/types';
import { sessionFixture } from './support/performance-fixture';

it.each(['transcript.jsonl', 'fork-context.md', 'sessions.json', 'context swap', 'rollback'])('failed delete and replacement: %s', async (stage) => {
  const failedFile = stage === 'rollback' ? 'sessions.json' : stage === 'context swap' ? 'fork-context.md' : stage;
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vocs-import-owner-'));
  const log = vi.fn();
  const store = new SessionStore(dir, log);
  const [base, other] = sessionFixture(50);
  const control = { ...other, queued: 0 };
  const original = { ...base, title: 'Original', pendingForkContext: true, queued: 0 };
  const replacement = { ...original, title: 'Replacement' };
  const id = original.id;
  const sessionDir = store.sessionDir(id);
  const transcript = path.join(sessionDir, 'transcript.jsonl');
  const context = path.join(sessionDir, 'fork-context.md');
  const index = path.join(dir, 'sessions.json');
  const old: TranscriptItem = { kind: 'user', id: 'old', ts: 1, text: 'orchid original' };
  const next: TranscriptItem = { kind: 'user', id: 'new', ts: 2, text: 'amethyst replacement' };
  const search = new SearchIndex(dir, { store, log() {} });
  const entered = deferred<void>();
  const release = deferred<void>();
  let removal: Promise<unknown> | undefined;
  let imported: Promise<unknown> | undefined;
  try {
    await store.load();
    await store.importSession(original, [old], 'original handoff\r\n');
    const initialFiles = await fs.readdir(path.dirname(sessionDir));
    const originalTranscript = await fs.readFile(transcript);
    const originalContext = await fs.readFile(context);
    const backfill = vi.spyOn(search as unknown as { backfill(): Promise<void> }, 'backfill');
    await search.init();
    await backfill.mock.results[0].value;
    const onRewrite = vi.fn((sid: string) => search.resyncSession(sid));
    const onRemove = vi.fn((sid: string) => search.dropSession(sid));
    store.hooks = { onRewrite, onRemove };
    const hits = (q: string) => search.search({ q }).results.map(({ sessionId, itemId }) => [sessionId, itemId]);
    expect(await store.readTranscript(id)).toEqual([old]);
    expect(hits('orchid')).toEqual([[id, old.id]]);
    const deletionError = Object.assign(new Error('index delete fault'), { code: 'ENOSPC' });
    const importError = Object.assign(new Error(`replacement ${failedFile} fault`), { code: 'ENOSPC' });
    const rollbackError = Object.assign(new Error('original context restore fault'), { code: 'EIO' });
    const rename = fs.rename.bind(fs);
    const events: string[] = [];
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === index && !events.length) {
        events.push('delete index');
        entered.resolve();
        await release.promise;
        throw deletionError;
      }
      if (stage === 'rollback' && to === context && String(from).endsWith('fork-context.md.original')) throw rollbackError;
      const target = stage === 'context swap' ? to === context : path.basename(String(to)) === failedFile;
      if (target && events.length === 1) {
        events.push('replace ' + failedFile);
        throw importError;
      }
      return rename(from, to);
    });
    const rm = vi.spyOn(fs, 'rm');
    removal = store.remove(id).catch((error: unknown) => error);
    await entered.promise;
    imported = store.importSession(replacement, [next], 'replacement handoff').catch((error: unknown) => error);
    expect(events).toEqual(['delete index']);
    expect(await fs.readFile(transcript)).toEqual(originalTranscript);
    release.resolve();
    expect(await removal).toBe(deletionError);
    expect(await imported).toBe(importError);
    expect(events).toEqual(['delete index', 'replace ' + failedFile]);
    expect(store.get(id)).toEqual(original);
    expect(await store.readTranscript(id), 'original committed transcript must survive').toEqual([old]);
    expect(await fs.readFile(transcript)).toEqual(originalTranscript);
    expect(rm.mock.calls.some(([target]) => target === sessionDir)).toBe(false);
    const files = await fs.readdir(path.dirname(sessionDir));
    if (stage === 'rollback') {
      const retained = files.filter((name) => !initialFiles.includes(name));
      expect(retained).toHaveLength(1);
      expect(await fs.readFile(path.join(path.dirname(sessionDir), retained[0], 'fork-context.md.original'))).toEqual(originalContext);
      expect(log).toHaveBeenCalledWith('error', expect.stringContaining(rollbackError.message));
    } else {
      expect(await fs.readFile(context)).toEqual(originalContext);
      expect(files).toEqual(initialFiles);
    }
    expect(onRewrite).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
    expect(hits('orchid')).toEqual([[id, old.id]]);
    expect(hits('amethyst')).toEqual([]);
    expect(backfill).toHaveBeenCalledOnce();

    await store.upsert(control);
    await store.persist();
    const reopened = new SessionStore(dir);
    expect(await reopened.load()).toEqual([control, original]);
    expect(await reopened.readTranscript(id)).toEqual([old]);
    expect(await fs.readFile(transcript)).toEqual(originalTranscript);
    if (stage !== 'rollback') expect(await fs.readFile(context)).toEqual(originalContext);
    expect(hits('orchid')).toEqual([[id, old.id]]);
    search.close();
    const reopenedSearch = new SearchIndex(dir, { store: reopened, log() {} });
    const reopenedBackfill = vi.spyOn(reopenedSearch as unknown as { backfill(): Promise<void> }, 'backfill');
    try {
      await reopenedSearch.init();
      await reopenedBackfill.mock.results[0].value;
      expect(reopenedSearch.search({ q: 'orchid' }).results.map(({ itemId }) => itemId)).toEqual([old.id]);
      expect(reopenedSearch.search({ q: 'amethyst' }).results).toEqual([]);
    } finally {
      reopenedSearch.close();
    }
  } finally {
    release.resolve();
    await Promise.all([removal, imported]);
    vi.restoreAllMocks();
    search.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 10_000);

it('keeps same-ID writers behind a failed swap without blocking unrelated index writes', async () => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vocs-import-writers-'));
  const store = new SessionStore(dir);
  const [original, control] = sessionFixture(50);
  const id = original.id;
  const edit = { ...original, title: 'Edited original' };
  const context = path.join(store.sessionDir(id), 'fork-context.md');
  const index = path.join(dir, 'sessions.json');
  const old: TranscriptItem = { kind: 'user', id: 'old', ts: 1, text: 'original' };
  const later: TranscriptItem = { kind: 'user', id: 'later', ts: 3, text: 'later' };
  const removing = deferred<void>();
  const failRemove = deferred<void>();
  const swapping = deferred<void>();
  const failSwap = deferred<void>();
  const deleteError = Object.assign(new Error('delete failure'), { code: 'ENOSPC' });
  const swapError = Object.assign(new Error('swap failure'), { code: 'ENOSPC' });
  const operations: Promise<unknown>[] = [];
  try {
    await store.load();
    await store.importSession(original, [old], 'original handoff');
    const rename = fs.rename.bind(fs);
    let deleting = true;
    let replacing = true;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === index && deleting) {
        deleting = false;
        removing.resolve();
        await failRemove.promise;
        throw deleteError;
      }
      if (to === context && replacing) {
        replacing = false;
        swapping.resolve();
        await failSwap.promise;
        throw swapError;
      }
      return rename(from, to);
    });
    const removed = store.remove(id).catch((e: unknown) => e);
    operations.push(removed);
    await removing.promise;
    const imported = store.importSession({ ...original, title: 'Replacement' }, [], 'replacement context').catch((e: unknown) => e);
    operations.push(imported);
    failRemove.resolve();
    expect(await removed).toBe(deleteError);
    await swapping.promise;
    operations.push(store.upsert(edit), store.appendTranscript(id, later), store.writeBlob(id, 'fork-context.md', 'later handoff'));
    await store.upsert(control);
    expect(JSON.parse(await fs.readFile(index, 'utf8')).map(({ title }: typeof original) => title)).toEqual([control.title, original.title]);
    expect(store.get(id)).toBeUndefined();
    expect(await fs.readFile(context, 'utf8')).toBe('original handoff');
    failSwap.resolve();
    expect(await imported).toBe(swapError);
    await Promise.all(operations);
    const reopened = new SessionStore(dir);
    expect((await reopened.load()).map(({ title }) => title)).toEqual([control.title, edit.title]);
    expect(await reopened.readTranscript(id)).toEqual([old, later]);
    expect(await reopened.readBlob(id, 'fork-context.md')).toBe('later handoff');
  } finally {
    failRemove.resolve();
    failSwap.resolve();
    await Promise.allSettled(operations);
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 10_000);
