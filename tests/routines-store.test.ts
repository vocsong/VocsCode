import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoutineStore } from '../src/main/routines/store';
import type { Routine } from '../src/shared/routines';

let root: string;
let store: RoutineStore;
const log = vi.fn();
const record: Routine = { id: 'r_0123456789abcdef', sessionId: 's1', name: 'Review', prompt: 'Review progress.', kind: 'in', spec: '1m', createdAt: 0, nextRunAt: 60_000, runs: 0, paused: false, pending: false };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-routines-store-'));
  store = new RoutineStore(root, log);
  log.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('salvages valid records, rejects duplicates and invalid records, and returns detached snapshots', async () => {
  await fs.writeFile(store.file, JSON.stringify({ version: 1, routines: [null, record, { ...record, sessionId: 's2' }, { ...record, id: 'bad' }, { ...record, id: 'r_1111111111111111', lastOutcome: { at: 1, result: 'unknown' } }] }));
  const snapshot = await store.list();
  expect(snapshot).toEqual([record]);
  snapshot.pop();
  expect(await store.list()).toEqual([record]);
  expect(log).toHaveBeenCalledTimes(4);
});

it('quarantines malformed JSON and starts empty', async () => {
  await fs.writeFile(store.file, '{');
  expect(await store.list()).toEqual([]);
  const backup = (await fs.readdir(root)).find((file) => file.startsWith('routines.json.corrupt-'));
  expect(backup).toBeDefined();
  expect(await fs.readFile(path.join(root, backup ?? ''), 'utf8')).toBe('{');
});

it.each(['null', '[]', '{"version":2,"routines":[]}'])('backs up unsupported JSON shape %s without rejecting load', async (raw) => {
  await fs.writeFile(store.file, raw);
  await expect(store.list()).resolves.toEqual([]);
  expect(await fs.readFile(store.file, 'utf8')).toBe(raw);
  const backup = (await fs.readdir(root)).find((file) => file.startsWith('routines.json.corrupt-'));
  expect(backup).toBeDefined();
  expect(await fs.readFile(path.join(root, backup ?? ''), 'utf8')).toBe(raw);
  expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('Unsupported routines.json format'));
  await store.update((draft) => { draft.push(record); return true; });
  expect(await store.list()).toEqual([record]);
});

it('does not publish an ENOSPC draft and serializes later writes on the last committed state', async () => {
  await store.update((draft) => { draft.push(record); return true; });
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await expect(store.update((draft) => { draft.length = 0; return true; })).rejects.toThrow('disk full');
  expect(await store.list()).toEqual([record]);
  const read = async () => JSON.parse(await fs.readFile(store.file, 'utf8')) as { version: number; routines: Routine[] };
  expect(await read()).toEqual({ version: 1, routines: [record] });
  const add = (id: string) => store.update((draft) => { draft.push({ ...record, id }); return true; });
  await Promise.all([add('r_1111111111111111'), add('r_2222222222222222')]);
  expect((await read()).routines.map(({ id }) => id)).toEqual([record.id, 'r_1111111111111111', 'r_2222222222222222']);
  expect(await fs.readdir(root)).toEqual(['routines.json']);
});
