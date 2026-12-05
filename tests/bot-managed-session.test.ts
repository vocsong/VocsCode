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
import { scriptedBotRunner } from './support/bots/scripted-runner';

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
  const registry = Reflect.apply(createHandlerRegistry, undefined, [{ settings, sessions, log, push: vi.fn(), desktop: { userDataPath: () => root } }, ...composition]) as ReturnType<typeof createHandlerRegistry>;
  const invoke = (channel: string, request?: unknown) => registry.invoke(channel, request, 'desktop');
  return { store, sessions, invoke, registry, pushEvent, settings, log };
}

const profile = { name: 'Fixture', instructions: 'Synthetic only', skills: [], harness: 'native', model: 'fixture', hostOverrideId: null };
const draft = (botId: string) => ({ botId, expectedVersion: 1, projectId: 'synthetic', brief: 'Fixture job', grants: [], hostOverrideId: null });
async function createBot(invoke: Awaited<ReturnType<typeof open>>['invoke']) {
  await invoke('bots:setPreview', { enabled: true });
  const result = await invoke('bots:create', profile) as { ok: true; value: { id: string } };
  expect(result.ok).toBe(true);
  return result.value.id;
}

it('admits a scripted conversation and reopens labelled owner history', async () => {
  const root = await rootDir();
  const run = vi.fn(scriptedBotRunner.run);
  const publish = vi.fn();
  const { invoke, pushEvent } = await open(root, { run }, publish);
  const botId = await createBot(invoke);
  const result = await invoke('bots:chat', { botId, expectedVersion: 1, text: 'Fixture chat' });
  expect(result).toMatchObject({ ok: true, value: { status: 'accepted', conversation: { botId, binding: { runner: 'scripted' } } } });
  const { id: conversationId, sessionId } = (result as { value: { conversation: { id: string; sessionId: string } } }).value.conversation;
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

it('commits a scripted reservation before materialization and never replays it', async () => {
  const root = await rootDir();
  const run = vi.fn(async () => undefined);
  const first = await open(root, { run });
  const botId = await createBot(first.invoke);
  const request = { draft: draft(botId), actionId: 'test-start' };
  // Simulate loss of sessions.json at the first write after the bot-store transaction.
  await fs.mkdir(path.join(root, 'sessions.json'));
  await expect(first.invoke('bots:start', request)).resolves.toMatchObject({ ok: false, error: { code: 'session_unavailable' } });
  await fs.rmdir(path.join(root, 'sessions.json'));
  const reopened = await open(root, { run });
  const replay = await reopened.invoke('bots:start', request);
  expect(replay).toMatchObject({ ok: true, value: { status: 'accepted', job: { sessionId: expect.stringMatching(/^managed_/), binding: { runner: 'scripted' } } } });
  expect(run).not.toHaveBeenCalled();
  expect(reopened.store.list()).toEqual([]);
});

it('races Start across stores, publishes one session, and exposes only a Stop request', async () => {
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
    await expect(first.invoke('bots:stop', { sessionId: job.sessionId })).resolves.toEqual({ ok: true, value: { status: 'requested' } });
    expect(signal?.aborted).toBe(true);
    await expect(second.invoke('bots:start', { ...req, draft: { ...req.draft, brief: 'Changed' } })).resolves.toMatchObject({ ok: false, error: { code: 'action_conflict' } });
    release();
    await expect(pending).resolves.toEqual(replay);
    expect(run).toHaveBeenCalledOnce();
    const normal = await open(root);
    await expect(normal.invoke('bots:start', req)).resolves.toEqual(replay);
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
    for (const repairOnly of [true, false]) await expect(call('sessions:import', { source: 'claude', ids: [id], repairOnly })).rejects.toThrow(/managed by Vocs Bots/i);
    await expect(call('sessions:pinOrder', { ids: [id] })).rejects.toThrow(/managed by Vocs Bots/i);
    await expect(call('approvals:respond', { sessionId: id, requestId: 'fixture', decision: 'allow' })).rejects.toThrow(/managed by Vocs Bots/i);
    await expect(call('sessions:list')).resolves.toEqual([]);
    expect(sessions.routineState(id)).toBe('unsupported');
    await expect(sessions.deliverRoutine(id, { id: 'fixture', name: 'Fixture', prompt: 'no' }, 'now')).rejects.toThrow(/managed by Vocs Bots/i);
    await expect((sessions as unknown as { ensureActive(id: string): Promise<unknown> }).ensureActive(id)).rejects.toThrow(/managed by Vocs Bots/i);
    expect(() => createAdapter('native', { sessionId: id } as HarnessContext)).toThrow(/managed by Vocs Bots/i);
    for (const channel of ['bots:history', 'bots:stop']) {
      expect(() => electron.handlers.get(channel)!({ sender: contents, senderFrame: { ...frame } }, { sessionId: id })).toThrow(/trusted desktop page/i);
    }
    return call;
  };
  const call = await assertGated(first);
  await expect(call('bots:history', { sessionId: id })).resolves.toMatchObject({ ok: true });
  await expect(call('bots:stop', { sessionId: id })).resolves.toEqual({ ok: true, value: { status: 'not_running' } });
  await first.invoke('bots:setPreview', { enabled: false });
  const restored = await assertGated(await open(root));
  await expect(restored('bots:history', { sessionId: id })).resolves.toMatchObject({ ok: false, error: { code: 'preview_off' } });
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
