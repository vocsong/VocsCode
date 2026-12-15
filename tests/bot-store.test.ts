import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BotService } from '../src/main/bots/service';
import { BotStore, appendBotAudit, botRequest } from '../src/main/bots/store';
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

it('does not rename for concurrent redundant disables, including after another store instance disables', async () => {
  const { dir, store } = await fixture();
  const first = new BotService(store, { list: async () => [] });
  const second = new BotService(new BotStore(dir), { list: async () => [] });
  await store.transact(() => undefined);
  const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }));
  expect(await Promise.allSettled([first.setPreview(false), second.setPreview(false)])).toEqual([
    { status: 'fulfilled', value: { enabled: false } }, { status: 'fulfilled', value: { enabled: false } }
  ]);
  expect(rename).not.toHaveBeenCalled();
  rename.mockRestore();
  await first.setPreview(true);
  const count = vi.spyOn(fs, 'rename');
  await Promise.all([first.setPreview(false), second.setPreview(false)]);
  expect(count).toHaveBeenCalledTimes(1);
  expect(await store.read()).toMatchObject({ previewEnabled: false });
  await Promise.all([first.setPreview(true), second.setPreview(false)]);
  expect(await store.read()).toMatchObject({ previewEnabled: false });
});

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

it('rejects escaped-equivalent nested keys before schema checks and accepts punctuation in strings', async () => {
  const { store, file } = await fixture();
  const botId = randomUUID();
  const instructions = 'Use { }, ":", and "id" literally.';
  await store.transact((state) => {
    state.profiles.push({ id: botId, ownerId: state.owner.id, revisions: [1, 2].map((version) => ({
      version, createdAt: version, archived: false, name: 'Scanner fixture', instructions, skills: [], harness: null, model: null, hostOverrideId: null
    })), preferences: { version: 0, updatedAt: 0, text: null } });
  });
  expect((await store.read())?.profiles[0]?.revisions.map((revision) => revision.instructions)).toEqual([instructions, instructions]);
  const original = await fs.readFile(file, 'utf8');
  const ambiguous = original.replace('"kind": "local"', String.raw`"kind": "local", "k\u0069nd": "local"`);
  expect(ambiguous).not.toBe(original);
  await fs.writeFile(file, ambiguous);
  const update = vi.fn();
  await expect(store.read()).rejects.toMatchObject({ code: 'store_unavailable' });
  await expect(store.transact(update)).rejects.toMatchObject({ code: 'store_unavailable' });
  expect(update).not.toHaveBeenCalled();
  expect(await fs.readFile(file, 'utf8')).toBe(ambiguous);
});

it.each(['claude-opus-4-6[1m]', 'anthropic/claude-opus-4-6[1m]'])('retains the exact persisted binding %s', async (model) => {
  const { dir, store } = await fixture();
  const botId = randomUUID();
  const profile = { name: 'Fixture', instructions: 'Fixture', skills: [], harness: 'claude', model, hostOverrideId: null };
  expect(botRequest.profile.safeParse({ ...profile, model: `${model}\n` }).success).toBe(false);
  expect(botRequest.profile.safeParse({ ...profile, harness: 'claude[1m]' }).success).toBe(false);
  await store.transact((state) => {
    const ownerId = state.owner.id;
    state.profiles.push({ id: botId, ownerId, revisions: [{ ...profile, version: 1, createdAt: 1, archived: false }], preferences: { version: 0, text: null, updatedAt: 0 } });
    state.conversations.push({ id: randomUUID(), botId, botVersion: 1, ownerId, sessionId: 'fixture-session', mode: 'chat-safe',
      binding: { hostId: state.host.id, harness: 'claude', model, billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' } });
  });
  expect((await new BotStore(dir).read())?.conversations[0]?.binding.model).toBe(model);
});

it('persists one blocked job across concurrent starts, rejects changes, and replays after profile edits', async () => {
  const { store, dir } = await fixture();
  const first = new BotService(store, { list: async () => [] });
  const second = new BotService(new BotStore(dir), { list: async () => [] });
  await first.setPreview(true);
  const profile = (await first.template('review')).profile;
  const bot = await first.create(profile);
  const draft = { botId: bot.id, expectedVersion: 1, brief: 'Review', projectId: 'a', hostOverrideId: null,
    grants: [{ projectId: 'c', access: 'read' as const }, { projectId: 'b', access: 'read' as const }] };
  const request = { actionId: 'start-1', draft };
  const [a, b] = await Promise.all([first.start(request), second.start({ ...request, draft: { ...draft, grants: [...draft.grants].reverse() } })]);
  expect(a).toMatchObject({ status: 'blocked', receipt: { sessionId: null }, job: { sessionId: null, state: 'blocked' } });
  expect(b).toMatchObject({ receipt: a.receipt, job: a.job });
  expect((await store.read())?.receipts).toHaveLength(1);
  await first.edit({ botId: bot.id, expectedVersion: 1, profile: { ...profile, instructions: 'Different' } });
  const reopened = new BotService(new BotStore(dir), { list: async () => [] });
  expect(await reopened.start(request)).toEqual(a);
  await expect(reopened.start({ ...request, draft: { ...draft, brief: 'Changed' } })).rejects.toMatchObject({ code: 'action_conflict' });
});

it('does not publish a start on disk failure, and does not rewrite an existing receipt on replay', async () => {
  const { store, dir } = await fixture();
  const service = new BotService(store, { list: async () => [] });
  await service.setPreview(true);
  const bot = await service.create((await service.template('review')).profile);
  const request = { actionId: 'start-retry', draft: { botId: bot.id, expectedVersion: 1,
    brief: 'Review', projectId: 'fixture', grants: [], hostOverrideId: null } };
  const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }));
  await expect(service.start(request)).rejects.toMatchObject({ code: 'write_failed' });
  const restarted = new BotService(new BotStore(dir), { list: async () => [] });
  expect(await restarted.snapshot()).toMatchObject({ jobs: [], receipts: [] });
  rename.mockRestore();
  const committed = await restarted.start(request);
  expect(committed).toMatchObject({ receipt: { actionId: request.actionId, sessionId: null } });
  const writes = vi.spyOn(fs, 'rename').mockRejectedValue(new Error('replay must not write'));
  await expect(service.start(request)).resolves.toEqual(committed);
  expect(writes).not.toHaveBeenCalled();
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
