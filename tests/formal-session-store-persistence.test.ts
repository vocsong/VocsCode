/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): after queued work settles, the
 * persisted index and transcripts match the live sessions; a failed write keeps the previous good
 * file and the next successful write converges.
 * Not covered: cleanup-stage failures, process crashes, several store instances writing at once.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { emptyUsage } from '../src/main/models/static-models';
import { SessionStore } from '../src/main/store';
import { deferred } from '../src/main/util/async';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import { injectDiskFull } from './support/disk-full';

const ids = ['a', 'b'] as const;
type Id = (typeof ids)[number];
const actions = [
  'import', 'remove', 'append then rewrite', 'import then remove', 'append then replace session',
  'index update then remove', 'reject rewrite then retry', 'reject index update then persist',
  'reject removal then persist', 'reject removal with queued replacement',
  'reject first of duplicate removes', 'reject both duplicate removes',
] as const;
const step = fc.tuple(fc.constantFrom(...actions), fc.constantFrom(...ids));

let heldWrite: {
  file: string;
  entered: () => void;
  release: Promise<void>;
  blocked: boolean;
  overtaking: Promise<void>[];
} | undefined;
async function atWrite(file: string, write: () => Promise<void>): Promise<void> {
  const hold = heldWrite;
  if (hold?.file === file) {
    if (hold.blocked) {
      const run = write();
      hold.overtaking.push(run);
      await run;
      return;
    }
    hold.blocked = true;
    hold.entered();
    await hold.release;
  }
  await write();
}

// Delay selected calls before entering the filesystem helper; all actual I/O still goes through it.
vi.mock('../src/main/util/fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/util/fs')>();
  return {
    ...real,
    appendLine: (...args: Parameters<typeof real.appendLine>) => atWrite(args[0], () => real.appendLine(...args)),
    writeText: (...args: Parameters<typeof real.writeText>) => atWrite(args[0], () => real.writeText(...args)),
    writeJson: (...args: Parameters<typeof real.writeJson>) => atWrite(args[0], () => real.writeJson(...args)),
  };
});

async function overlap(file: string, start: () => Promise<void>, enqueue: () => Promise<void>, firstErrorCode?: string): Promise<void> {
  const entered = deferred<void>();
  const release = deferred<void>();
  const overtaking: Promise<void>[] = [];
  heldWrite = { file, entered: () => entered.resolve(), release: release.promise, blocked: false, overtaking };
  const first = start();
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error('Expected a held write'); })]);
    const settled = Promise.allSettled([first, enqueue()]);
    // Let an unqueued write reach the boundary and finish first, without using wall-clock sleeps.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.allSettled(overtaking);
    heldWrite = undefined;
    release.resolve();
    expect(await settled).toEqual([
      firstErrorCode
        ? { status: 'rejected', reason: expect.objectContaining({ code: firstErrorCode }) }
        : { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ]);
  } finally {
    heldWrite = undefined;
    release.resolve();
    await Promise.allSettled([first]);
  }
}

async function rejectWrite(write: () => Promise<void>): Promise<void> {
  const restore = await injectDiskFull();
  try {
    await expect(write()).rejects.toMatchObject({ code: 'ENOSPC' });
  } finally {
    restore();
  }
}

async function duplicateRemoves(store: SessionStore, id: Id, failures: 1 | 2): Promise<void> {
  const restore = await injectDiskFull(failures);
  try {
    const r1 = store.remove(id);
    const r2 = store.remove(id);
    const rejected = { status: 'rejected', reason: expect.objectContaining({ code: 'ENOSPC' }) };
    expect(await Promise.allSettled([r1, r2])).toEqual([
      rejected, failures === 2 ? rejected : { status: 'fulfilled', value: undefined },
    ]);
  } finally {
    restore();
  }
}

function meta(id: Id, root: string, version: number): SessionMeta {
  return {
    id, title: `${id}-${version}`, createdAt: 1, updatedAt: version,
    config: { harness: 'claude', projectRoot: root, permissionMode: 'ask', useWorktree: false },
    cwd: root, status: 'idle', harnessRef: {}, usage: emptyUsage(), queued: 0,
  };
}

it('keeps a failed deletion visible, loadable and retryable after persisting', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-regression-store-'));
  try {
    const store = new SessionStore(root);
    await store.load();
    const original = meta('a', root, 1);
    const newer = meta('b', root, 2);
    const item: TranscriptItem = { id: 'original', kind: 'user', text: 'Keep this history', ts: 1 };
    await store.importSession(original, [item], 'context');
    await store.importSession(newer, [], 'context');

    await rejectWrite(() => store.remove(original.id));
    await store.persist();
    expect(store.list().map(({ id }) => id), 'failed delete must leave the session visible in order').toEqual(['b', 'a']);
    expect(store.get(original.id)).toBe(original);
    const restarted = new SessionStore(root);
    expect((await restarted.load()).map(({ id }) => id)).toEqual(['b', 'a']);
    expect(await restarted.readTranscript(original.id)).toEqual([item]);

    await store.remove(original.id);
    expect((await restarted.load()).map(({ id }) => id)).toEqual(['b']);
    await expect(fs.access(store.sessionDir(original.id))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps the session visible when two queued removes both fail', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-regression-store-'));
  try {
    const store = new SessionStore(root);
    await store.load();
    const original = meta('a', root, 1);
    const item: TranscriptItem = { id: 'original', kind: 'user', text: 'Keep this history', ts: 1 };
    await store.importSession(original, [item], 'context');

    await duplicateRemoves(store, 'a', 2);
    expect(store.list(), 'two failed deletes must leave the session visible').toEqual([original]);
    await store.persist();
    const restarted = new SessionStore(root);
    expect(await restarted.load()).toEqual([original]);
    expect(await restarted.readTranscript('a')).toEqual([item]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('L3: settled session and transcript writes converge, including after a write failure', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 16 }), async (steps) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-formal-store-'));
    const store = new SessionStore(root);
    // Only logical state: newest-first metadata and the expected transcript rows for each live ID.
    const index: SessionMeta[] = [];
    const transcripts = new Map<Id, TranscriptItem[]>();
    const indexFile = path.join(root, 'sessions.json');
    const transcriptFile = (id: Id) => path.join(root, 'sessions', id, 'transcript.jsonl');
    const drop = (id: Id) => {
      const existing = index.findIndex((entry) => entry.id === id);
      if (existing >= 0) index.splice(existing, 1);
      transcripts.delete(id);
    };
    try {
      await store.load();
      await store.persist();
      for (const [version, [action, id]] of steps.entries()) {
        const entry = meta(id, root, version);
        const item: TranscriptItem = { id: `row-${version}`, kind: 'user', text: entry.title, ts: version };
        const stale: TranscriptItem = { ...item, id: `stale-${version}` };
        const file = transcriptFile(id);
        const exists = transcripts.has(id);
        const importEntry = () => store.importSession(structuredClone(entry), [item], 'context');
        const recordImport = () => {
          index.unshift(entry);
          transcripts.set(id, [item]);
        };
        const remove = () => store.remove(id);
        const update = () => store.upsert(structuredClone(entry));
        if (action === 'import' && !exists) {
          await importEntry();
          recordImport();
        } else if (action === 'remove') {
          await remove();
          drop(id);
        } else if (action === 'import then remove' && !exists) {
          await overlap(file, importEntry, remove);
        } else if (action === 'append then replace session' && exists) {
          await overlap(file, () => store.appendTranscript(id, stale), async () => {
            await Promise.all([remove(), importEntry()]);
          });
          drop(id);
          recordImport();
        } else if (action === 'index update then remove' && exists) {
          await overlap(indexFile, update, remove);
          drop(id);
        } else if (action === 'append then rewrite' && exists) {
          await overlap(file, () => store.appendTranscript(id, stale), () => store.rewriteTranscript(id, [item]));
          transcripts.set(id, [item]);
        } else if (action === 'reject rewrite then retry' && exists) {
          const before = await fs.readFile(file, 'utf8');
          await rejectWrite(() => store.rewriteTranscript(id, []));
          expect(await fs.readFile(file, 'utf8')).toBe(before);
          await store.rewriteTranscript(id, [item]);
          transcripts.set(id, [item]);
        } else if (action === 'reject index update then persist' && exists) {
          const before = await fs.readFile(indexFile, 'utf8');
          await rejectWrite(update);
          expect(await fs.readFile(indexFile, 'utf8')).toBe(before);
          index.splice(index.findIndex((current) => current.id === id), 1, entry);
          await store.persist();
        } else if (action === 'reject removal then persist' && exists) {
          const before = await fs.readFile(indexFile, 'utf8');
          const previousTranscript = await fs.readFile(file, 'utf8');
          await rejectWrite(remove);
          expect(await fs.readFile(indexFile, 'utf8')).toBe(before);
          expect(await fs.readFile(file, 'utf8')).toBe(previousTranscript);
          await store.persist();
          expect(await store.readTranscript(id)).toEqual(transcripts.get(id));
        } else if (action === 'reject first of duplicate removes' && exists) {
          await duplicateRemoves(store, id, 1);
          drop(id);
        } else if (action === 'reject both duplicate removes' && exists) {
          const before = await fs.readFile(indexFile, 'utf8');
          await duplicateRemoves(store, id, 2);
          expect(await fs.readFile(indexFile, 'utf8')).toBe(before);
          await store.persist();
        } else if (action === 'reject removal with queued replacement' && exists) {
          const restore = await injectDiskFull();
          try {
            await overlap(indexFile, remove, importEntry, 'ENOSPC');
          } finally {
            restore();
          }
          drop(id);
          recordImport();
        }

        const label = `after ${action} (${id})`;
        expect(store.list(), label).toEqual(index);
        expect(JSON.parse(await fs.readFile(indexFile, 'utf8')), label).toEqual(index);
        for (const sessionId of ids) {
          const rows = transcripts.get(sessionId);
          const onDisk = fs.readFile(transcriptFile(sessionId), 'utf8');
          if (rows) {
            const lines = (await onDisk).trim().split('\n').filter(Boolean);
            expect(lines.map((line) => JSON.parse(line)), label).toEqual(rows);
          } else {
            await expect(onDisk, `transcript ${sessionId} must be absent ${label}`).rejects.toMatchObject({ code: 'ENOENT' });
          }
        }
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[[
      ['import', 'a'], ['append then rewrite', 'a'], ['append then replace session', 'a'],
      ['reject rewrite then retry', 'a'], ['reject index update then persist', 'a'],
      ['import', 'b'], ['reject removal then persist', 'a'], ['reject both duplicate removes', 'a'],
      ['reject removal with queued replacement', 'a'], ['index update then remove', 'a'],
      ['reject first of duplicate removes', 'b'], ['import', 'b'], ['remove', 'b'], ['import then remove', 'b'],
    ]]],
  });
}, 20_000);
