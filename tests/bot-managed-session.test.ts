import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createHandlerRegistry } from '../src/main/handlers';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { HandlerDeps } from '../src/main/handlers/context';
import { registerIpc, type IpcDeps } from '../src/main/ipc';
import type { SessionMeta } from '../src/shared/types';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import type { ScriptedBotRunner } from '../src/main/bots/scripted-seam';
import { BotStore } from '../src/main/bots/store';
import { recoverBotsAtStartup } from '../src/main/handlers/bots';
import { SharedSkillsStore } from '../src/main/shared-skills';
import { scriptedBotRunner } from './support/bots/scripted-runner';
import * as chatImports from '../src/main/chat-import';
import { createHash } from 'node:crypto';

const electron = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, input: unknown) => unknown>(), root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => electron.root }, BrowserWindow: {}, dialog: {}, shell: {}, ipcMain: {
  handle: (channel: string, handler: (event: unknown, input: unknown) => unknown) => electron.handlers.set(channel, handler)
} }));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function rootDir() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-managed-'));
  roots.push(root);
  return root;
}
async function open(root: string, ...composition: unknown[]) {
  const store = new SessionStore(root);
  await store.load();
  const settings = { get: () => defaultSettings() } as HandlerDeps['settings'];
  const log = vi.fn();
  const pushEvent = vi.fn();
  const sessions = new SessionManager({ store, settings, log, pushEvent, pushSessions: vi.fn() } as unknown as ConstructorParameters<typeof SessionManager>[0]);
  // Reflect keeps this regression executable against the pre-admission registry too.
  const sharedSkills = new SharedSkillsStore(path.join(root, 'skills-approval.json'), path.join(root, 'skills'));
  const registry = Reflect.apply(createHandlerRegistry, undefined, [{ settings, sessions, log, sharedSkills, push: vi.fn(), desktop: { userDataPath: () => root } }, ...composition]) as ReturnType<typeof createHandlerRegistry>;
  const invoke = (channel: string, request?: unknown) => registry.invoke(channel, request, 'desktop');
  return { store, sessions, invoke, registry, pushEvent, settings, log };
}

function failBotWrite(at: number) {
  const rename = fs.rename.bind(fs);
  const failed = vi.fn();
  let writes = 0;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith('bots.json') && ++writes === at) {
      failed();
      throw Object.assign(new Error('Fixture disk full'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  return { failed, restore: () => spy.mockRestore() };
}

const profile = { name: 'Fixture', instructions: 'Synthetic only', skills: [], harness: 'native', model: 'fixture', hostOverrideId: null };
const draft = (botId: string) => ({ botId, expectedVersion: 1, projectId: 'synthetic', brief: 'Fixture job', grants: [], hostOverrideId: null });
async function createBot(invoke: Awaited<ReturnType<typeof open>>['invoke'], skills: { name: string; revision: string }[] = []) {
  await invoke('bots:setPreview', { enabled: true });
  const result = await invoke('bots:create', { ...profile, skills }) as { ok: true; value: { id: string } };
  expect(result.ok).toBe(true);
  return result.value.id;
}

it('leases one host across distinct Starts, fences stale output and dispatches the queue after an owner check', async () => {
  const root = await rootDir();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let stale: Parameters<ScriptedBotRunner['run']>[1] | undefined;
  const run = vi.fn<ScriptedBotRunner['run']>(async (input, emit) => {
    if (input.text === 'first') { stale = emit; await gate; }
  });
  const { invoke } = await open(root, { run });
  const botId = await createBot(invoke);
  const start = (brief: string) => invoke('bots:start', { draft: { ...draft(botId), brief }, actionId: brief });
  const first = start('first');
  const next = start('second');
  try {
    await vi.waitFor(() => expect(stale).toBeDefined());
    await next;
    expect(run).toHaveBeenCalledTimes(1);
    const result = await first as { value: { job: { sessionId: string } } };
    const { sessionId } = result.value.job;
    await expect(invoke('bots:stop', { sessionId })).resolves.toMatchObject({ ok: true, value: { status: 'interrupted' } });
    await expect(invoke('bots:snapshot')).resolves.toMatchObject({ ok: true, value: { jobs: [
      { state: 'interrupted', checkRequired: true }, { state: 'queued' }
    ], audit: expect.arrayContaining([{ kind: 'stop_outcome', reason: 'stop_unconfirmed', jobId: expect.any(String), at: expect.any(Number), actor: 'owner', ownerId: expect.any(String), botId, sequence: expect.any(Number), policyVersion: 1 }]) } });
    await expect(start('retry')).resolves.toMatchObject({ ok: false, error: { code: 'check_required' } });
    await expect(invoke('bots:clearCheck', { sessionId })).resolves.toMatchObject({ ok: false, error: { code: 'check_required' } });
    await stale!({ type: 'item.upsert', item: { id: 'stale', kind: 'info', level: 'info', text: 'stale', ts: 1 } });
    release();
    await vi.waitFor(async () => expect(await invoke('bots:clearCheck', { sessionId })).toMatchObject({ ok: true }));
    await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ ok: true, value: { jobs: [
      { state: 'interrupted', checkRequired: false }, { state: 'completed' }
    ] } }));
    await expect(invoke('bots:history', { sessionId })).resolves.toMatchObject({ ok: true, value: { items: [{ text: 'first' }] } });
  } finally { release(); await first; }
});

it.each(['start', 'chat'] as const)('returns from bots:%s after admission while the runner is still waiting', async (channel) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stopped = vi.fn();
  const run = vi.fn<ScriptedBotRunner['run']>(async (_input, _emit, signal) => { await gate; stopped(signal.aborted); });
  const { invoke, store } = await open(await rootDir(), { run });
  const botId = await createBot(invoke);
  const response = vi.fn();
  const pending = invoke(`bots:${channel}`, channel === 'start' ? { draft: draft(botId), actionId: 'admission' } :
    { botId, expectedVersion: 1, text: 'Fixture chat' }).then((result) => { response(result); return result; });
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(response).toHaveBeenCalledOnce(), { timeout: 300 });
    const { value } = await pending as { value: { job?: { id: string; sessionId: string }; conversation?: { id: string; sessionId: string } } };
    expect(value).toMatchObject(channel === 'start' ? { job: { state: 'running' } } : { state: 'running' });
    const { id, sessionId } = (value.job ?? value.conversation)!;
    expect(store.get(sessionId)?.managed).toMatchObject(channel === 'start' ? { jobId: id } : { conversationId: id });
    const stop = invoke('bots:stop', { sessionId });
    await vi.waitFor(() => expect(run.mock.calls[0][2].aborted).toBe(true));
    expect(stopped).not.toHaveBeenCalled();
    release();
    await expect(stop).resolves.toMatchObject({ ok: true, value: { status: channel === 'start' ? 'cancelled' : 'requested' } });
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(true));
    if (channel === 'chat') await vi.waitFor(async () => expect(await invoke('bots:stop', { sessionId })).toMatchObject({ value: { status: 'not_running' } }));
  } finally {
    release();
    await pending;
    if (channel === 'start') await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: [
      { state: expect.stringMatching(/^(completed|cancelled|failed)$/) }
    ] } }));
  }
});

it.each(['start', 'chat'] as const)('distinguishes failed admission and failed execution for bots:%s', async (channel) => {
  const run = vi.fn<ScriptedBotRunner['run']>(async () => { throw new Error('private runner error'); });
  const { invoke, store, log } = await open(await rootDir(), { run });
  const launch = vi.spyOn(store, 'admitManaged').mockRejectedValueOnce(new Error('private admission error'));
  const botId = await createBot(invoke);
  const send = (actionId: string) => invoke(`bots:${channel}`, channel === 'start' ? { draft: draft(botId), actionId } :
    { botId, expectedVersion: 1, text: 'Fixture chat' });
  await expect(send('no-session')).resolves.toMatchObject({ ok: false, error: { code: 'session_unavailable' } });
  expect(store.get(launch.mock.calls[0][0].id)).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  const accepted = await send('runner-error');
  expect(accepted).toMatchObject({ ok: true, value: { status: 'accepted' } });
  const sessionId = launch.mock.calls[1][0].id;
  if (channel === 'start') {
    await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: [
      { state: 'failed' }, { state: 'failed', sessionId, checkRequired: false }
    ] } }));
  } else await vi.waitFor(() => expect(log).toHaveBeenCalledWith('warn', 'Vocs Bots scripted conversation failed after admission.'));
  await expect(invoke('bots:history', { sessionId })).resolves.toMatchObject({ ok: true, value: { items: [{ kind: 'user' }] } });
});

it.each(['start', 'chat'] as const)('honors Stop during bots:%s session admission', async (channel) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const run = vi.fn(scriptedBotRunner.run);
  const { store, invoke } = await open(await rootDir(), { run });
  const admitManaged = store.admitManaged.bind(store);
  const admission = vi.spyOn(store, 'admitManaged').mockImplementationOnce(async (row) => { await gate; await admitManaged(row); });
  const botId = await createBot(invoke);
  const pending = invoke(`bots:${channel}`, channel === 'start' ? { draft: draft(botId), actionId: 'stop-during-admission' } :
    { botId, expectedVersion: 1, text: 'Fixture chat' });
  let stop: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(admission).toHaveBeenCalledOnce());
    const { id: sessionId } = admission.mock.calls[0][0];
    expect(store.get(sessionId)).toBeUndefined();
    stop = invoke('bots:stop', { sessionId });
    if (channel === 'chat') await expect(stop).resolves.toMatchObject({ ok: true, value: { status: 'requested' } });
    else await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: [{ stopReason: 'owner_stop' }] } }));
    release();
    await expect(pending).resolves.toMatchObject({ ok: true, value: channel === 'start' ? { job: { state: 'cancelled' } } : { state: 'cancelled' } });
    if (channel === 'start') await expect(stop).resolves.toMatchObject({ ok: true, value: { status: 'cancelled' } });
    expect(run).not.toHaveBeenCalled();
  } finally { release(); await pending; await stop; }
});

it.each(['edit', 'archive'] as const)('preserves the running and queued profile snapshots after %s', async (change) => {
  const gate = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async (input) => { if (input.text === 'Fixture job') await gate.promise; });
  const { invoke } = await open(await rootDir(), { run, projects: new Map([['extra', 'fixture']]) });
  const botId = await createBot(invoke);
  const jobDraft = { ...draft(botId), grants: [{ projectId: 'extra', access: 'read' }] };
  try {
    await invoke('bots:start', { draft: jobDraft, actionId: 'running' });
    await invoke('bots:start', { draft: { ...jobDraft, brief: 'Queued' }, actionId: 'queued' });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await expect(invoke(`bots:${change}`, { botId, expectedVersion: 1,
      ...(change === 'edit' ? { profile: { ...profile, instructions: 'New instructions' } } : {}) })).resolves.toMatchObject({ ok: true });
    await expect(invoke('bots:snapshot')).resolves.toMatchObject({ value: { jobs: [
      { state: 'running', botVersion: 1 }, { state: 'queued', botVersion: 1 }
    ] } });
    const [input, , signal] = run.mock.calls[0];
    expect(signal.aborted).toBe(false);
    expect(input.context.instructions).toBe(profile.instructions);
    if (input.kind !== 'job') throw new Error('Expected job');
    await expect(input.readProject('extra')).resolves.toBe('fixture');
    if (change === 'archive') {
      await expect(invoke('bots:start', { draft: { ...jobDraft, expectedVersion: 2 }, actionId: 'future' })).resolves.toMatchObject({ value: { status: 'blocked', preflight: { reasons: expect.arrayContaining(['archived']) } } });
      await expect(invoke('bots:chat', { botId, expectedVersion: 2, text: 'Future chat' })).resolves.toMatchObject({ value: { status: 'blocked', reasons: expect.arrayContaining(['archived']) } });
    }
  } finally { gate.resolve(); }
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1][0].context.instructions).toBe(profile.instructions);
  await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: expect.arrayContaining([
    expect.objectContaining({ brief: 'Queued', state: 'completed', botVersion: 1 })
  ]) } }));
});

it('moves a running job to awaiting_owner and settles it on Stop', async () => {
  const awaiting = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async (input, _emit, signal) => {
    if (input.kind !== 'job') throw new Error('Expected job');
    await input.setAwaitingOwner(true);
    awaiting.resolve();
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  const { invoke } = await open(await rootDir(), { run });
  const botId = await createBot(invoke);
  const started = await invoke('bots:start', { draft: draft(botId), actionId: 'awaiting-stop' });
  const sessionId = (started as { value: { job: { sessionId: string } } }).value.job.sessionId;
  await awaiting.promise;
  await expect(invoke('bots:snapshot')).resolves.toMatchObject({ value: { jobs: [{ sessionId, state: 'awaiting_owner' }] } });
  await expect(invoke('bots:stop', { sessionId })).resolves.toEqual({ ok: true, value: { status: 'cancelled' } });
  await expect(invoke('bots:snapshot')).resolves.toMatchObject({ value: { jobs: [{ sessionId, state: 'cancelled', stopReason: 'owner_stop' }] } });
});

it('pins an edited profile revision on subsequent Starts', async () => {
  const run = vi.fn<ScriptedBotRunner['run']>(async () => undefined);
  const { invoke } = await open(await rootDir(), { run });
  const botId = await createBot(invoke);
  await expect(invoke('bots:edit', {
    botId, expectedVersion: 1, profile: { ...profile, instructions: 'New pinned instructions' },
  })).resolves.toMatchObject({ ok: true, value: { current: { version: 2 } } });
  const started = await invoke('bots:start', { draft: { ...draft(botId), expectedVersion: 2 }, actionId: 'after-edit' });
  expect(started).toMatchObject({ ok: true, value: { status: 'accepted', job: { botVersion: 2 } } });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(run.mock.calls[0][0].context.instructions).toBe('New pinned instructions');
  await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({
    value: { jobs: [{ botVersion: 2, state: 'completed' }] },
  }));
});

it('revokes fixture read access before the runner acknowledges Stop', async () => {
  let entered!: () => void;
  const running = new Promise<void>((resolve) => { entered = resolve; });
  const run = vi.fn<ScriptedBotRunner['run']>(async (input, _emit, signal) => {
    if (input.kind !== 'job') throw new Error('Missing fixture read');
    expect(await input.readProject('shared')).toBe('shared sentinel');
    expect(await input.readProject('other')).toBeUndefined();
    const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    entered();
    await aborted;
    expect(await input.readProject('shared')).toBeUndefined();
  });
  const { invoke } = await open(await rootDir(), { run, projects: new Map([['synthetic', 'selected sentinel'], ['shared', 'shared sentinel'], ['other', 'unrelated sentinel']]) });
  const botId = await createBot(invoke);
  const start = await invoke('bots:start', { draft: { ...draft(botId), grants: [{ projectId: 'shared', access: 'read' }] }, actionId: 'grant' });
  expect(start).toMatchObject({ ok: true, value: { status: 'accepted', job: { grants: [{ projectId: 'shared', revokedAt: null }] } } });
  const { sessionId, grants: [grant] } = (start as { value: { job: { sessionId: string; grants: [{ id: string }] } } }).value.job;
  await running;
  await expect(invoke('bots:revokeGrant', { sessionId, grantId: grant.id, expectedVersion: 1 })).resolves.toMatchObject({ ok: true, value: { state: 'cancelled', grantsVersion: 2, grants: [{ revokedAt: expect.any(Number) }] } });
  await expect(run.mock.results[0].value).resolves.toBeUndefined();
  await expect(invoke('bots:stop', { sessionId })).resolves.toEqual({ ok: true, value: { status: 'not_running' } });
});

it('reads only the selected fixture project with no extra grant', async () => {
  const reads = Promise.withResolvers<unknown>();
  const run: ScriptedBotRunner['run'] = async (input) => {
    if (input.kind !== 'job') throw new Error('Expected job');
    reads.resolve(await Promise.all([input.readProject('synthetic'), input.readProject('other')]));
  };
  const root = await rootDir();
  const { invoke } = await open(root, { run, projects: new Map([['synthetic', 'selected sentinel'], ['other', 'unrelated sentinel']]) });
  const botId = await createBot(invoke);
  await invoke('bots:start', { draft: draft(botId), actionId: 'selected' });
  const projects = await reads.promise;
  await vi.waitFor(async () => expect((await new BotStore(root).read())?.jobs[0].state).toBe('completed'));
  expect(projects).toEqual(['selected sentinel', undefined]);
  await expect(invoke('bots:preflight', { ...draft(botId), grants: [{ projectId: 'synthetic', access: 'write' }] }))
    .resolves.toMatchObject({ value: { status: 'blocked' } });
});

it('assembles private job context without giving chat project tools or writing preferences', async () => {
  const run = vi.fn(scriptedBotRunner.run);
  const { invoke } = await open(await rootDir(), { run });
  const name = 'fixture';
  const initial = await invoke('sharedSkills:create', { name, description: 'Fixture skill' }) as { revision: string };
  const { revision } = await invoke('sharedSkills:save', { name, revision: initial.revision, content: '---\nname: fixture\ndescription: Fixture skill\n---\nPinned instructions sentinel\n' }) as { revision: string };
  await invoke('sharedSkills:review', { name, revision, enabled: true });
  const botId = await createBot(invoke, [{ name, revision }]);
  await invoke('bots:memoryEdit', { botId, expectedVersion: 0, text: 'Owner preference' });
  await invoke('bots:start', { draft: draft(botId), actionId: 'context' });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: [{ state: 'completed' }] } }));
  expect(run.mock.calls[0][0]).toEqual({ kind: 'job', text: 'Fixture job', readProject: expect.any(Function), setAwaitingOwner: expect.any(Function),
    context: { instructions: 'Synthetic only', preferences: 'Owner preference', skills: [{ name, revision, content: 'Pinned instructions sentinel\n' }] } });
  await invoke('bots:chat', { botId, expectedVersion: 1, text: 'Fixture chat' });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1][0]).toEqual({ kind: 'conversation', text: 'Fixture chat', context: run.mock.calls[0][0].context });
  const changed = await invoke('sharedSkills:save', { name, revision, content: '---\nname: fixture\ndescription: Fixture skill\n---\nDifferent body\n' }) as { revision: string };
  await invoke('sharedSkills:review', { name, revision: changed.revision, enabled: true });
  await invoke('bots:start', { draft: draft(botId), actionId: 'changed-skill' });
  await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: [{ state: 'completed' }, { state: 'blocked' }] } }));
  expect(run).toHaveBeenCalledTimes(2);
  await expect(invoke('bots:snapshot')).resolves.toMatchObject({ value: { profiles: [{ preferences: { version: 1, text: 'Owner preference' } }] } });
});

it('admits a scripted conversation and reopens labelled owner history', async () => {
  const root = await rootDir();
  const run = vi.fn(scriptedBotRunner.run);
  const publish = vi.fn();
  const { invoke, pushEvent } = await open(root, { run }, publish);
  const botId = await createBot(invoke);
  const result = await invoke('bots:chat', { botId, expectedVersion: 1, text: 'Fixture chat' });
  expect(result).toMatchObject({ ok: true, value: { status: 'accepted', conversation: { botId, binding: { runner: 'scripted' } } } });
  const { id: conversationId, sessionId } = (result as { value: { conversation: { id: string; sessionId: string } } }).value.conversation;
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(run).toHaveBeenCalledOnce();
  expect(pushEvent).not.toHaveBeenCalled();
  expect(publish).toHaveBeenLastCalledWith({ runner: 'scripted', envelope: { sessionId, ts: expect.any(Number), seq: 2,
    event: { type: 'item.upsert', item: { id: 'scripted-output', kind: 'info', level: 'info', text: '[Scripted] Synthetic conversation output', ts: expect.any(Number) } } } });
  const reopened = await open(root);
  await expect(reopened.registry.invoke('bots:history', { sessionId }, 'user')).rejects.toThrow(/desktop owner/i);
  await expect(reopened.registry.invoke('bots:stop', { sessionId }, 'agent')).rejects.toThrow(/desktop owner/i);
  await expect(reopened.invoke('bots:history', { sessionId })).resolves.toMatchObject({ ok: true, value: { runner: 'scripted',
    session: { managed: { version: 1, botId, conversationId, runner: 'scripted' }, config: { permissionMode: 'ask' } },
    items: [{ text: 'Fixture chat' }, { text: '[Scripted] Synthetic conversation output' }] } });
});

it.each(['starting', 'queued'] as const)('reconciles a %s reservation on store reopen and never replays it', async (stateAtCrash) => {
  const root = await rootDir();
  const run = vi.fn(async () => undefined);
  const first = await open(root, { run });
  const botId = await createBot(first.invoke);
  const request = { draft: draft(botId), actionId: 'test-start' };
  await first.invoke('bots:start', request);
  await vi.waitFor(async () => {
    expect((await new BotStore(root).read())?.jobs[0].state).toBe('completed');
  });
  const authority = new BotStore(root);
  await authority.transact((state) => { state.jobs[0].state = stateAtCrash; });
  run.mockClear();
  const reopened = await open(root, { run });
  const fault = failBotWrite(1);
  try {
    const status = vi.fn(async () => await reopened.invoke('bots:status') as { enabled: boolean });
    await recoverBotsAtStartup(status, reopened.log);
    await expect(status.mock.results[0].value).resolves.toMatchObject({ enabled: false, error: { code: 'write_failed' } });
    expect(fault.failed).toHaveBeenCalledOnce();
    expect((await authority.read())?.jobs[0].state).toBe(stateAtCrash);
    expect(reopened.log).toHaveBeenCalledWith('warn', 'Vocs Bots recovery unavailable.');
  } finally { fault.restore(); }
  const replay = await reopened.invoke('bots:start', request);
  expect(replay).toMatchObject({ ok: true, value: { status: 'accepted', job: { state: 'interrupted', checkRequired: true } } });
  expect(run).not.toHaveBeenCalled();
  expect((await new BotStore(root).read())?.audit.at(-1)).toMatchObject({ kind: 'job_reconciled', reason: 'restart' });
});

it('keeps completed work when Stop commits before the final execute write', async () => {
  const gate = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const persist = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async () => { await gate.promise; });
  const { invoke, sessions } = await open(await rootDir(), { run });
  const admit = sessions.admitManagedRun.bind(sessions);
  vi.spyOn(sessions, 'admitManagedRun').mockImplementationOnce(async (...args) => {
    const execute = await admit(...args);
    return async () => { await execute?.(); finished.resolve(); await persist.promise; };
  });
  const botId = await createBot(invoke);
  const { value: { job: { sessionId } } } = await invoke('bots:start', { draft: draft(botId), actionId: 'late-stop' }) as { value: { job: { sessionId: string } } };
  let stop: Promise<unknown> | undefined;
  try {
    gate.resolve();
    await finished.promise;
    stop = invoke('bots:stop', { sessionId });
    await vi.waitFor(async () => expect(await invoke('bots:snapshot')).toMatchObject({ value: { jobs: [{ stopReason: 'owner_stop' }] } }));
    persist.resolve();
    await expect(stop).resolves.toEqual({ ok: true, value: { status: 'not_running' } });
    expect(run.mock.calls[0][2].aborted).toBe(false);
    await expect(invoke('bots:snapshot')).resolves.toMatchObject({ value: { jobs: [{ state: 'completed' }] } });
  } finally { gate.resolve(); persist.resolve(); await stop; }
});

it('reports a saved Start after dispatch fails and never silently launches that reservation', async () => {
  const root = await rootDir();
  const run = vi.fn(scriptedBotRunner.run);
  const { invoke } = await open(root, { run });
  const botId = await createBot(invoke);
  const request = { draft: draft(botId), actionId: 'dispatch-failed' };
  const fault = failBotWrite(2);
  try {
    const result = await invoke('bots:start', request);
    expect(fault.failed).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, error: { code: 'follow_up_failed', message: expect.stringContaining('saved') } });
  } finally { fault.restore(); }
  const saved = await new BotStore(root).read();
  const job = saved!.jobs[0];
  expect(job.state).toBe('queued');
  expect(saved!.receipts).toMatchObject([{ actionId: request.actionId, jobId: job.id }]);
  await expect(invoke('bots:start', request)).resolves.toMatchObject({ value: { status: 'accepted', job: { state: 'queued', id: job.id } } });
  await invoke('bots:start', { draft: { ...request.draft, brief: 'Different job' }, actionId: 'unrelated' });
  await vi.waitFor(async () => expect((await new BotStore(root).read())?.jobs[1].state).toBe('completed'));
  expect(run.mock.calls.map(([input]) => input.text)).toEqual(['Different job']);
  await expect(invoke('bots:stop', { sessionId: job.sessionId })).resolves.toMatchObject({ value: { status: 'cancelled' } });
});

it.each(['stop', 'setPreview'] as const)('%s cancels queued work without launching it', async (channel) => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async (_input, _emit, signal) => {
    signal.addEventListener('abort', () => finish.resolve(), { once: true });
    entered.resolve();
    await finish.promise;
  });
  const root = await rootDir();
  const { invoke } = await open(root, { run });
  const botId = await createBot(invoke);
  try {
    await invoke('bots:start', { draft: draft(botId), actionId: 'first' });
    await entered.promise;
    const { value: { job: { sessionId } } } = await invoke('bots:start', { draft: draft(botId), actionId: 'queued' }) as { value: { job: { sessionId: string } } };
    if (channel === 'stop') {
      await expect(invoke('bots:stop', { sessionId })).resolves.toEqual({ ok: true, value: { status: 'cancelled' } });
      expect((await new BotStore(root).read())?.jobs).toMatchObject([{ state: 'running' }, { state: 'cancelled', stopReason: 'owner_stop' }]);
    } else {
      await expect(invoke('bots:setPreview', { enabled: false })).resolves.toEqual({ ok: true, value: { enabled: false } });
      expect((await new BotStore(root).read())?.jobs).toMatchObject(Array(2).fill({ state: 'cancelled', stopReason: 'preview_disabled' }));
    }
  } finally { finish.resolve(); }
  await vi.waitFor(async () => expect((await new BotStore(root).read())?.jobs[0].state).toMatch(/^(completed|cancelled)$/));
  expect(run).toHaveBeenCalledOnce();
});

it.each(['running', 'awaiting', 'final'] as const)('preserves truthful state when the %s write fails', async (step) => {
  const root = await rootDir();
  const gate = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async (input) => {
    await gate.promise;
    if (step === 'awaiting' && input.kind === 'job') await input.setAwaitingOwner(true);
  });
  const { invoke, log } = await open(root, { run });
  const botId = await createBot(invoke);
  const fault = failBotWrite(step === 'running' ? 3 : 4);
  try {
    const result = await invoke('bots:start', { draft: draft(botId), actionId: step });
    expect(result).toMatchObject({ ok: true, value: { status: 'accepted', job: { state: step === 'running' ? 'failed' : 'running' } } });
    gate.resolve();
    if (step === 'final') await vi.waitFor(() => expect(log).toHaveBeenCalledWith('warn', 'Could not persist Vocs Bots job lifecycle.'));
    const store = new BotStore(root);
    await vi.waitFor(async () => expect((await store.read())?.jobs[0].state).toBe(step === 'final' ? 'running' : 'failed'));
    expect(fault.failed).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(step === 'running' ? 0 : 1);
    expect((await store.read())?.audit).not.toContainEqual(expect.objectContaining({ reason: 'awaiting_owner' }));
    if (step === 'final') {
      const reopened = await open(root, { run });
      await expect(reopened.invoke('bots:snapshot')).resolves.toMatchObject({ value: { jobs: [{ state: 'interrupted', checkRequired: true }] } });
    }
  } finally { gate.resolve(); fault.restore(); }
});

it.each(['setPreview', 'revokeGrant'] as const)('%s reports failed follow-up without rolling back the already-saved stop', async (channel) => {
  const root = await rootDir();
  const gate = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async () => { await gate.promise; });
  const { invoke } = await open(root, { run, projects: new Map([['extra', 'fixture']]) });
  const botId = await createBot(invoke);
  const { value: { job: { sessionId, grants } } } = await invoke('bots:start', {
    draft: { ...draft(botId), grants: [{ projectId: 'extra', access: 'read' }] }, actionId: 'stop-write'
  }) as { value: { job: { sessionId: string; grants: [{ id: string }] } } };
  const request = channel === 'setPreview' ? { enabled: false } : { sessionId, grantId: grants[0].id, expectedVersion: 1 };
  const store = new BotStore(root);
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    if (channel === 'revokeGrant') {
      const firstWrite = failBotWrite(1);
      try {
        await expect(invoke('bots:revokeGrant', request)).resolves.toMatchObject({ ok: false, error: { code: 'write_failed' } });
        expect(firstWrite.failed).toHaveBeenCalledOnce();
        expect((await store.read())?.jobs[0]).toMatchObject({ grantsVersion: 1, grants: [{ revokedAt: null }] });
        expect(run.mock.calls[0][2].aborted).toBe(false);
      } finally { firstWrite.restore(); }
    }
    const fault = failBotWrite(2);
    try {
      await expect(invoke(`bots:${channel}`, request)).resolves.toMatchObject({ ok: false, error: { code: 'follow_up_failed' } });
      expect(fault.failed).toHaveBeenCalledOnce();
      const saved = await store.read();
      if (channel === 'setPreview') expect(saved).toMatchObject({ previewEnabled: false, jobs: [{ stopReason: 'preview_disabled' }] });
      else expect(saved?.jobs[0]).toMatchObject({ stopReason: 'grant_revoked', grantsVersion: 2, grants: [{ revokedAt: expect.any(Number) }] });
      expect(run.mock.calls[0][2].aborted).toBe(true);
    } finally { fault.restore(); }
  } finally { gate.resolve(); }
  await vi.waitFor(async () => expect((await store.read())?.jobs[0].state).toBe('cancelled'));
});

it('keeps a check on failed clear and clears it without replay after recovery', async () => {
  const root = await rootDir();
  const run = vi.fn(scriptedBotRunner.run);
  const { invoke } = await open(root, { run });
  const botId = await createBot(invoke);
  const { value: { job: { sessionId } } } = await invoke('bots:start', { draft: draft(botId), actionId: 'clear-write' }) as { value: { job: { sessionId: string } } };
  const store = new BotStore(root);
  await vi.waitFor(async () => expect((await store.read())?.jobs[0].state).toBe('completed'));
  await store.transact((state) => { Object.assign(state.jobs[0], { state: 'interrupted', checkRequired: true }); });
  const fault = failBotWrite(1);
  try {
    await expect(invoke('bots:clearCheck', { sessionId })).resolves.toMatchObject({ ok: false, error: { code: 'write_failed' } });
    expect(fault.failed).toHaveBeenCalledOnce();
    expect((await store.read())?.jobs[0].checkRequired).toBe(true);
  } finally { fault.restore(); }
  await expect(invoke('bots:clearCheck', { sessionId })).resolves.toMatchObject({ ok: true, value: { checkRequired: false, state: 'interrupted' } });
  expect(run).toHaveBeenCalledOnce();
});

it.each(['clearCheck', 'stop'] as const)('%s reports a saved change when the next queued claim fails', async (channel) => {
  const root = await rootDir();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const run = vi.fn<ScriptedBotRunner['run']>(async (input) => {
    if (input.text === 'running') { entered.resolve(); await gate.promise; }
  });
  const { invoke } = await open(root, { run });
  const botId = await createBot(invoke);
  const start = async (actionId: string) => (await invoke('bots:start', { draft: { ...draft(botId), brief: actionId }, actionId }) as { value: { job: { sessionId: string } } }).value.job.sessionId;
  const store = new BotStore(root);
  const completed = await start('finished');
  await vi.waitFor(async () => expect((await store.read())?.jobs[0].state).toBe('completed'));
  await start('running');
  try {
    await entered.promise;
    const cancelling = channel === 'stop' ? await start('queued-to-cancel') : null;
    await start('next-claim');
    // Model the host release before its dispatch, with an older check for the clear case.
    await store.transact((state) => {
      Object.assign(state.jobs[1], { state: 'interrupted', checkRequired: false });
      if (channel === 'clearCheck') Object.assign(state.jobs[0], { state: 'interrupted', checkRequired: true });
    });
    const fault = failBotWrite(2);
    try {
      await expect(invoke(`bots:${channel}`, { sessionId: cancelling ?? completed })).resolves.toMatchObject({ ok: false, error: { code: 'follow_up_failed' } });
      expect(fault.failed).toHaveBeenCalledOnce();
      const jobs = (await store.read())!.jobs;
      expect(jobs.at(-1)?.state).toBe('queued');
      if (channel === 'clearCheck') expect(jobs[0].checkRequired).toBe(false);
      else expect(jobs[2].state).toBe('cancelled');
    } finally { fault.restore(); }
  } finally {
    gate.resolve();
    await vi.waitFor(async () => expect(await invoke('bots:start', { draft: { ...draft(botId), brief: 'probe' }, actionId: 'probe' })).toMatchObject({ ok: true }));
    await vi.waitFor(async () => expect((await store.read())?.jobs.at(-1)?.state).toBe('completed'));
  }
  expect(run.mock.calls.map(([input]) => input.text)).toEqual(['finished', 'running', 'probe']);
});

it('races Start across stores, publishes one session, and observes cancellation', async () => {
  const root = await rootDir();
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const run = vi.fn<ScriptedBotRunner['run']>(async (_input, _emit, current) => { signal = current; await gate; });
  const first = await open(root, { run });
  const second = await open(root, { run });
  const botId = await createBot(first.invoke);
  const req = { draft: draft(botId), actionId: 'concurrent' };
  const pending = first.invoke('bots:start', req);
  try {
    const replay = await second.invoke('bots:start', req);
    expect(replay).toMatchObject({ ok: true, value: { status: 'accepted', job: { binding: { runner: 'scripted' } } } });
    const { receipt, job } = (replay as { value: { job: { id: string; sessionId: string }; receipt: { sessionId: string; jobId: string } } }).value;
    expect(receipt).toMatchObject({ sessionId: job.sessionId, jobId: job.id });
    await vi.waitFor(() => expect(signal).toBeDefined());
    const stop = first.invoke('bots:stop', { sessionId: job.sessionId });
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await expect(second.invoke('bots:start', { ...req, draft: { ...req.draft, brief: 'Changed' } })).resolves.toMatchObject({ ok: false, error: { code: 'action_conflict' } });
    release();
    await expect(stop).resolves.toEqual({ ok: true, value: { status: 'cancelled' } });
    await expect(pending).resolves.toMatchObject({ ok: true, value: { receipt } });
    expect(run).toHaveBeenCalledOnce();
    const normal = await open(root);
    await expect(normal.invoke('bots:start', req)).resolves.toMatchObject({ ok: true, value: { receipt, job: { state: 'cancelled' } } });
    await expect(normal.invoke('bots:start', { ...req, actionId: 'new-normal' })).resolves.toMatchObject({ ok: true, value: { status: 'blocked', receipt: { sessionId: null } } });
    await expect(normal.invoke('bots:chat', { botId, expectedVersion: 1, text: 'Fixture' })).resolves.toMatchObject({ ok: true, value: { status: 'blocked' } });
    await expect(normal.invoke('bots:start', { ...req, runner: 'scripted' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(normal.store.list()).toMatchObject([{ id: job.sessionId, managed: { botId, jobId: job.id, runner: 'scripted' } }]);
  } finally {
    release();
    await pending;
  }
});

it('gates registered desktop routes on managed provenance both before and after disabling preview', async () => {
  const root = await rootDir();
  const first = await open(root, scriptedBotRunner);
  const botId = await createBot(first.invoke);
  const start = await first.invoke('bots:start', { draft: draft(botId), actionId: 'gating' });
  expect(start).toMatchObject({ ok: true, value: { status: 'accepted' } });
  const id = (start as { value: { job: { sessionId: string } } }).value.job.sessionId;
  const assertGated = async ({ sessions, settings, log }: Awaited<ReturnType<typeof open>>) => {
    const frame = { url: 'file:///fixture.html', detached: false };
    const contents = { mainFrame: frame };
    electron.root = root;
    registerIpc({ sessions, settings, log, localControlDocument: frame.url, getWindow: () => ({ webContents: contents }) } as unknown as IpcDeps);
    const call = async (channel: string, input?: unknown) => electron.handlers.get(channel)!({ sender: contents, senderFrame: frame }, input);
    const routes: [string, Record<string, unknown>?][] = [
      ['sessions:get'], ['sessions:transcript'], ['sessions:transcriptPage'], ['sessions:export'],
      ['sessions:send', { input: { text: 'no' } }], ['sessions:editAndResend', { userItemId: 'fixture', input: { text: 'no' } }],
      ['sessions:interrupt'], ['sessions:stop'], ['sessions:setModel', { model: { provider: 'test', model: 'test' } }],
      ['sessions:setEffort', { effort: 'high' }], ['sessions:setFastMode', { enabled: true }], ['sessions:setPermissionMode', { mode: 'ask' }],
      ['sessions:fork'], ['sessions:switchHarness', { harness: 'native' }], ['sessions:discardHandoff'], ['sessions:moveTo', { cwd: root }],
      ['sessions:archive', { archived: true }], ['sessions:delete'], ['sessions:pin', { pinned: true }], ['sessions:markViewed'],
      ['sessions:rename', { title: 'no' }], ['sessions:label', { label: 'no' }], ['sessions:compact'], ['sessions:clearTranscript'],
      ['sessions:goal', { action: 'clear' }], ['sharedSkills:invoke', { text: '/skill review' }],
      ['subagents:list'], ['subagents:get', { runId: 'fixture' }], ['subagents:stop', { runId: 'fixture' }],
      ['subagents:steer', { runId: 'fixture', message: 'no' }], ['agents:list'], ['claude-agents:list']
    ];
    for (const [channel, input] of routes) await expect(call(channel, { id, ...input }), channel).rejects.toThrow(/managed by Vocs Bots/i);
    await expect(call('sessions:pinOrder', { ids: [id] })).rejects.toThrow(/managed by Vocs Bots/i);
    await expect(call('approvals:respond', { sessionId: id, requestId: 'fixture', decision: 'allow' })).rejects.toThrow(/managed by Vocs Bots/i);
    await expect(call('sessions:list')).resolves.toEqual([]);
    expect(sessions.routineState(id)).toBe('unsupported');
    await expect(sessions.deliverRoutine(id, { id: 'fixture', name: 'Fixture', prompt: 'no' }, 'now')).rejects.toThrow(/managed by Vocs Bots/i);
    await expect((sessions as unknown as { ensureActive(id: string): Promise<unknown> }).ensureActive(id)).rejects.toThrow(/managed by Vocs Bots/i);
    expect(() => createAdapter('native', { sessionId: id } as HarnessContext)).toThrow(/managed by Vocs Bots/i);
    await expect(call('terminal:create', { sessionId: id })).rejects.toThrow(/managed by Vocs Bots/i);
    for (const channel of ['bots:history', 'bots:stop', 'bots:clearCheck', 'bots:revokeGrant']) {
      expect(() => electron.handlers.get(channel)!({ sender: contents, senderFrame: { ...frame } }, { sessionId: id })).toThrow(/trusted desktop page/i);
    }
    return call;
  };
  await vi.waitFor(async () => expect(await first.invoke('bots:snapshot')).toMatchObject({ value: { jobs: [{ state: 'completed' }] } }));
  const call = await assertGated(first);
  await expect(call('bots:history', { sessionId: id })).resolves.toMatchObject({ ok: true });
  await expect(call('bots:stop', { sessionId: id })).resolves.toEqual({ ok: true, value: { status: 'not_running' } });
  await first.invoke('bots:setPreview', { enabled: false });
  const restored = await assertGated(await open(root));
  await expect(restored('bots:history', { sessionId: id })).resolves.toMatchObject({ ok: false, error: { code: 'preview_off' } });
});

it.each([true, false])('gates actual managed chat-import collisions (repairOnly=%s)', async (repairOnly) => {
  const root = await rootDir();
  const sourceSessionId = 'synthetic-conversation';
  const candidate = { id: `claude-${createHash('sha256').update(sourceSessionId).digest('hex').slice(0, 32)}`,
    source: 'claude' as const, sourceSessionId, title: 'Fixture', projectRoot: root, createdAt: 1, updatedAt: 2, messageCount: 1 };
  // Candidate IDs are not session IDs. A marker on a legacy/corrupt row with this ID must not
  // short-circuit discovery; importChats must refuse the actual source identity collision.
  const row = { id: candidate.id, importedFrom: { source: candidate.source, sessionId: sourceSessionId },
    title: 'Managed fixture', status: 'idle', cwd: '', config: { projectRoot: root }, managed: { version: 1 } };
  await fs.writeFile(path.join(root, 'sessions.json'), JSON.stringify([row]));
  const { sessions, store, invoke } = await open(root);
  const scan = vi.spyOn(chatImports, 'discoverChatImports').mockResolvedValue({ sessions: [{ candidate, items: [] }],
    skippedFiles: 0, skippedReasons: {}, scanErrors: 0, malformedLines: 0, truncated: false });
  const dispatchImport = vi.spyOn(sessions, 'importChats');
  const persist = vi.spyOn(store, 'importSession');
  try {
    await expect(invoke('sessions:import', { source: candidate.source, ids: [candidate.id], repairOnly })).rejects.toThrow(/managed by Vocs Bots/i);
    expect(dispatchImport).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
    expect(store.list()).toMatchObject([row]);
  } finally { scan.mockRestore(); }
});

it('refuses generic history for a reserved identity with missing provenance after restart', async () => {
  const root = await rootDir();
  const id = 'managed_4bb2478e-93ce-4d5a-aee1-98042184f994';
  // Write a deliberately incomplete on-disk row, not an ordinary creation request.
  await fs.writeFile(path.join(root, 'sessions.json'), JSON.stringify([{ id, title: 'Fixture', status: 'idle' } satisfies Partial<SessionMeta>]));
  const { invoke } = await open(root);
  await expect(invoke('bots:status')).resolves.toEqual({ enabled: false });
  await expect(invoke('sessions:transcript', { id })).rejects.toThrow(/managed by Vocs Bots/i);
});
