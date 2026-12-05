import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BotStore, appendBotAudit } from '../src/main/bots/store';
import type { BotProfileInput } from '../src/shared/bots';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bot-store-'));
  dirs.push(dir);
  return { dir, store: new BotStore(dir), file: path.join(dir, 'bots.json') };
}

it('rolls back disk-full failures without losing identity or updating the on-disk flag', async () => {
  const { dir, store, file } = await fixture();
  await store.transact((state) => { state.previewEnabled = true; });
  const original = await fs.readFile(file);
  const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }));
  await expect(store.transact((state) => { state.previewEnabled = false; })).rejects.toMatchObject({ code: 'write_failed' });
  rename.mockRestore();
  expect(await fs.readFile(file)).toEqual(original);
  expect(await fs.readdir(dir)).toEqual(['bots.json']);
  expect(await new BotStore(dir).read()).toMatchObject({ previewEnabled: true });
  await store.transact((state) => { state.previewEnabled = false; });
  expect(await new BotStore(dir).read()).toMatchObject({ previewEnabled: false });
});

it.each([
  ['{', 'store_unavailable'],
  ['{"schemaVersion":999,"receipts":[{}]}', 'unsupported_schema'],
  ['{"schemaVersion":1,"capability":{"qualified":true}}', 'store_unavailable']
])('never replaces malformed or unsupported authority bytes (%s)', async (bytes, code) => {
  const { store, file } = await fixture();
  await fs.writeFile(file, bytes, { mode: 0o600 });
  const update = vi.fn();
  await expect(store.read()).rejects.toMatchObject({ code });
  await expect(store.transact(update)).rejects.toMatchObject({ code });
  expect(update).not.toHaveBeenCalled();
  expect(await fs.readFile(file, 'utf8')).toBe(bytes);
});

it('ages out content-free audit entries without discarding a blocked receipt or inventing a run binding', async () => {
  const { store, dir } = await fixture();
  const botId = randomUUID();
  const jobId = randomUUID();
  const profile: BotProfileInput = { name: 'Fixture', instructions: 'Review carefully.', skills: [], harness: null, model: null, hostOverrideId: null };
  await store.transact((state) => {
    const ownerId = state.owner.id;
    state.profiles.push({ id: botId, ownerId, revisions: [{ ...profile, version: 1, createdAt: 1, archived: false }], preferences: { version: 0, text: null, updatedAt: 0 } });
    state.jobs.push({ id: jobId, botId, botVersion: 1, ownerId, brief: '', projectId: null, binding: null, grants: [], grantsVersion: 1, workspaceRef: null, sessionId: null, state: 'blocked', checkRequired: false, createdAt: 2, updatedAt: 2 });
    state.receipts.push({ ownerId, botId, jobId, sessionId: null, actionId: 'fixture-action', requestDigest: 'a'.repeat(64), createdAt: 2 });
    appendBotAudit(state, { botId, jobId, kind: 'job_blocked', at: 2, reason: 'runner_unqualified' });
    for (let index = 0; index < 10_002; index++) appendBotAudit(state, { botId, jobId: null, kind: 'profile_edited', at: 3 + index, reason: null });
  });
  const state = await new BotStore(dir).read();
  expect(state?.audit).toHaveLength(10_000);
  expect(state?.audit.at(0)?.sequence).toBe(4);
  expect(state?.audit.at(-1)?.sequence).toBe(10_003);
  expect(state?.audit.every((entry) => entry.jobId === null)).toBe(true);
  expect(state?.jobs).toMatchObject([{ id: jobId, state: 'blocked', binding: null, sessionId: null }]);
  expect(state?.receipts).toMatchObject([{ jobId, actionId: 'fixture-action', sessionId: null }]);
});
