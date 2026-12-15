import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionStore } from '../src/main/store';
import type { TranscriptItem } from '../src/shared/types';

const id = 's';
const assistant = (id: string, text = '', streaming = true): TranscriptItem => ({ id, kind: 'assistant', text, streaming, ts: 1 });
const note = (id: string): TranscriptItem => ({ id, kind: 'info', level: 'info', text: id, ts: 1 });
let root: string;
let store: SessionStore;
let file: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-store-order-'));
  store = new SessionStore(root);
  await store.load();
  file = path.join(store.sessionDir(id), 'transcript.jsonl');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.readTranscript(id);
  await fs.rm(root, { recursive: true, force: true });
});

async function rows(): Promise<TranscriptItem[]> {
  await store.readTranscript(id);
  return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as TranscriptItem);
}

function failAppends(rowId: string) {
  const append = fs.appendFile.bind(fs);
  return vi.spyOn(fs, 'appendFile').mockImplementation(async (target, data, options) => {
    if (target === file && String(data).includes(`"id":"${rowId}"`)) {
      // Simulate appendFile rejecting after bytes reached the file.
      await append(target, String(data).slice(0, 17), options);
      throw new Error('short append');
    }
    await append(target, data, options);
  });
}

it.each(['A', 'B'])('restores the tail and retries only the unwritten prefix after %s partially writes', async failed => {
  const history = note('history');
  const a = assistant('A');
  const b = assistant('B');
  const n = note('N');
  await store.appendTranscript(id, history);
  const seen: string[] = [];
  const eligible: string[] = [];
  store.hooks = { onAppend: (_, row) => seen.push(row.id), prepareAppend: (_, row) => () => eligible.push(row.id) };
  await store.reserveTranscriptPosition(id, a);
  await store.reserveTranscriptPosition(id, b);
  const fault = failAppends(failed);
  await expect(store.appendTranscript(id, n)).rejects.toThrow('short append');
  await expect(store.appendTranscript(id, note('also blocked'))).rejects.toThrow('short append');
  const count = fault.mock.calls.length;
  const expected = failed === 'A' ? [history] : [history, a];
  expect(await rows()).toEqual(expected);
  expect(await store.readTranscript(id)).toEqual(expected);
  expect(fault).toHaveBeenCalledTimes(count);
  expect(seen).toEqual(failed === 'A' ? [] : ['A']);
  expect(eligible).toEqual(seen);
  fault.mockRestore();
  await store.appendTranscript(id, note('recovery'));
  expect(await rows()).toEqual([history, a, b, n, note('also blocked'), note('recovery')]);
  expect(seen).toEqual(['A', 'B', 'N', 'also blocked', 'recovery']);
  expect(eligible).toEqual(seen);
});

it('blocks appends, repricing and the controller barrier when tail restoration fails, until replacement', async () => {
  const history = note('history');
  await store.appendTranscript(id, history);
  await store.reserveTranscriptPosition(id, assistant('A'));
  const fault = failAppends('A');
  const truncate = vi.spyOn(fs, 'truncate').mockRejectedValueOnce(new Error('truncate failed'));
  await expect(store.appendTranscript(id, note('N'))).rejects.toThrow('tail could not be restored');
  await expect(store.appendTranscript(id, note('blocked'))).rejects.toThrow('tail could not be restored');
  await expect(store.commitTranscript(id, [note('receipt')])).rejects.toThrow('tail could not be restored');
  await expect(store.repriceTurns(id, () => 1)).rejects.toThrow('tail could not be restored');
  expect(fault).toHaveBeenCalledTimes(1);
  expect(truncate).toHaveBeenCalledTimes(1);
  fault.mockRestore();
  await store.rewriteTranscript(id, [history]);
  await store.appendTranscript(id, note('recovery'));
  expect(await rows()).toEqual([history, note('recovery')]);
});

it('keeps pending snapshots through a failed rewrite and commits them ahead of the fsynced suffix', async () => {
  const a = assistant('A');
  await store.reserveTranscriptPosition(id, a);
  const fault = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('rename failed'), { code: 'ENOSPC' }));
  await expect(store.rewriteTranscript(id, [])).rejects.toThrow('rename failed');
  expect(await store.readTranscript(id)).toEqual([]);
  fault.mockRejectedValueOnce(Object.assign(new Error('commit failed'), { code: 'ENOSPC' }));
  await expect(store.commitTranscript(id, [note('discarded')])).rejects.toThrow('commit failed');
  expect(await store.readTranscript(id)).toEqual([]);
  await store.commitTranscript(id, [note('N')]);
  expect(await rows()).toEqual([a, note('N')]);
});

it('captures nested data before the queue runs and replaces a deferred seed without writing it twice', async () => {
  const tool = { id: 'tool', kind: 'tool', ts: 1, name: 'read', status: 'running', input: { files: ['first'] } } satisfies TranscriptItem;
  const seed = assistant('A');
  const answer = assistant('A', 'final', false);
  const reservation = store.reserveTranscriptPosition(id, seed);
  const write = store.appendTranscript(id, answer);
  const nested = store.appendTranscript(id, tool);
  tool.input.files.push('mutated while queued');
  const read = store.readTranscript(id);
  await Promise.all([reservation, write, nested]);
  const expected = [answer, { ...tool, input: { files: ['first'] } }];
  expect(await read).toEqual(expected);
  expect(await rows()).toEqual(expected);
});
