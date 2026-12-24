/** Unit tests for the transport-agnostic handler registry (handlers.ts): dispatch, push
 *  wiring, desktop-bridge delegation, workspace-scoped fs handlers, slow-handler logging.
 *  Runs in plain Node — that is the point of the registry. */
import os from 'node:os';
import path from 'node:path';
import fsSync, { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHandlerRegistry, type DesktopBridge, type HandlerRegistry, type HandlerDeps } from '../src/main/handlers';
import { FILE_PREVIEW_MAX_BYTES, PUSH_CHANNELS } from '../src/shared/ipc';
import { agentChannels } from '../src/shared/agent-manifest';
import type { AnalyticsStore } from '../src/main/analytics';
import * as runtime from '../src/main/runtime';
import type { RuntimeResolver } from '../src/main/runtime';
import type { SecretStore } from '../src/main/secrets';
import { providerSecrets } from '../src/main/secret-ids';
import type { SessionManager } from '../src/main/session-manager';
import type { RemoteConfig, HarnessId, SessionMeta, TranscriptItem, AppInstructionFile } from '../src/shared/types';
import type { RemoteHost } from '../src/main/remote/host';
import { signInProbe } from '../src/main/remote/relay-url';
import { SettingsStore } from '../src/main/settings';
import { PiConfigStore } from '../src/main/pi-config';
import { AppInstructions } from '../src/main/app-instructions';
import { openAntigravityUsage, openHarnessLogin, readHarnessSetup } from '../src/main/harness-setup';
import { readCodexSubscriptionQuota } from '../src/main/harness/codex-quota';
import { Cursor, FileCredentialStore } from '@cursor/sdk';
import type { SubscriptionLimits } from '../src/shared/subscription-usage';
import type { SearchIndex } from '../src/main/search';
import type { TerminalManager } from '../src/main/terminal';
import { discoverChatImports } from '../src/main/chat-import';
import { createAdapter, listHarnessModels } from '../src/main/harness/registry';
import { SharedSkillsStore } from '../src/main/shared-skills';
import type { BotProfile, BotResult, BotTemplate } from '../src/shared/bots';
import type { ChatImportPreview } from '../src/shared/chat-import';

vi.mock('../src/main/chat-import', () => ({ discoverChatImports: vi.fn() }));
vi.mock('../src/main/harness/registry', async (original) => ({ ...await original<typeof import('../src/main/harness/registry')>(), listHarnessModels: vi.fn(), createAdapter: vi.fn() }));
vi.mock('../src/main/harness-setup', async (original) => ({ ...await original<typeof import('../src/main/harness-setup')>(), openAntigravityUsage: vi.fn(), openHarnessLogin: vi.fn(), readHarnessSetup: vi.fn() }));
vi.mock('../src/main/harness/codex-quota', () => ({ readCodexSubscriptionQuota: vi.fn() }));

const dirs: string[] = [];
let ws: string;

afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

function tmpDir(prefix: string): string {
  const d = fsSync.mkdtempSync(path.join(os.tmpdir(), `vocs-handlers-${prefix}-`));
  dirs.push(d);
  return d;
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };

function bridgeStub() {
  const calls: string[] = [];
  const bridge: DesktopBridge = {
    appVersion: () => '0.0.0-test',
    isPackaged: () => false,
    userDataPath: () => ws,
    documentsPath: () => ws,
    electronVersion: () => 'unknown',
    openExternal: async (url) => void calls.push(`openExternal:${url}`),
    openPath: async (p) => void calls.push(`openPath:${p}`),
    showItemInFolder: (p) => void calls.push(`showItemInFolder:${p}`),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    notify: async (title) => void calls.push(`notify:${title}`),
    toggleFullScreen: () => void calls.push('toggleFullScreen'),
    reload: () => void calls.push('reload'),
    toggleDevTools: () => void calls.push('toggleDevTools'),
    zoom: () => null,
    edit: (command) => void calls.push(`edit:${command}`)
  };
  return { bridge, calls };
}

type Deps = Parameters<typeof createHandlerRegistry>[0];

function stubDeps(overrides: Partial<Deps> = {}): { registry: HandlerRegistry; deps: Deps; calls: string[]; pushes: [string, unknown][]; logs: [string, string][] } {
  const meta: SessionMeta = {
    id: 's_test',
    title: 'Test session',
    createdAt: 1,
    updatedAt: 1,
    config: { harness: 'freehand', permissionMode: 'ask', projectRoot: ws },
    cwd: ws,
    status: 'idle',
    harnessRef: {},
    usage: { ...ZERO_USAGE }
  };
  const { bridge, calls } = bridgeStub();
  const pushes: [string, unknown][] = [];
  const logs: [string, string][] = [];
  const settings = new SettingsStore(tmpDir('settings'));
  const deps: Deps = {
    settings,
    secrets: {
      has: (id: string) => id === 'testprov',
      get: async (id: string) => (id === 'testprov' ? 'sk-test' : undefined),
      set: async () => undefined,
      clear: async () => undefined
    } as unknown as SecretStore,
    sessions: {
      list: () => [meta],
      get: (id: string) => (id === meta.id ? meta : null),
      create: async () => meta,
      delete: async () => undefined,
      send: async () => new Promise((r) => setTimeout(r, 1100))
    } as unknown as SessionManager,
    terminals: { list: () => [] } as unknown as TerminalManager,
    runtime: {
      availability: async () => ({ available: true }),
      install: async () => ({ ok: false, log: '' }),
      resolve: () => null
    } as unknown as RuntimeResolver,
    analytics: { summary: async () => ({ totals: ZERO_USAGE, speed: null, days: [] }), noteHarnessVersion: () => undefined } as unknown as AnalyticsStore,
    search: { search: () => ({ available: true, results: [] }) } as unknown as SearchIndex,
    log: (level, message) => logs.push([level, message]),
    push: (channel, payload) => pushes.push([channel, payload]),
    desktop: bridge,
    ...overrides
  };
  return { registry: createHandlerRegistry(deps), deps, calls, pushes, logs };
}

it('dispatches a local-only staleness-gated PR refresh without accepting caller-supplied repos or paths', async () => {
  const status = { state: 'ok' as const, failedRepos: 0, lastRefreshedAt: 1, backfillInProgress: false };
  const refresh = vi.fn(async () => status);
  const { registry } = stubDeps({ pullRequests: { refresh } });
  const channel = 'analytics:refreshPullRequests';
  await expect(registry.invoke(channel, undefined, 'user')).rejects.toThrow(/desktop owner/);
  await expect(registry.invoke(channel, undefined, 'agent')).rejects.toThrow(/desktop owner/);
  await expect(registry.invoke(channel, { folder: '/unexpected' }, 'desktop')).rejects.toThrow('does not take arguments');
  expect(refresh).not.toHaveBeenCalled();
  await expect(registry.invoke(channel, undefined, 'desktop')).resolves.toEqual(status);
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ ifStale: true });
});

it('defaults non-finite analytics summary days and clamps finite extremes before dispatch to the store', async () => {
  const { registry, deps } = stubDeps();
  const summary = vi.spyOn(deps.analytics, 'summary');
  for (const days of [NaN, Infinity, -Infinity, Number.MAX_VALUE, -Number.MAX_VALUE, 0, 7]) {
    await registry.invoke('analytics:summary', { days });
  }
  expect(summary.mock.calls).toEqual([[30], [30], [30], [3650], [0], [0], [7]]);
});

async function fileResolveRig() {
  const dir = tmpDir('resolve');
  const cwd = path.join(dir, 'current');
  const projectRoot = path.join(dir, 'project');
  const sibling = path.join(dir, 'sibling');
  await Promise.all([cwd, projectRoot, sibling].map((p) => fs.mkdir(p)));
  const { registry, deps } = stubDeps();
  const meta = deps.sessions.get('s_test')!;
  meta.cwd = cwd;
  meta.config.projectRoot = projectRoot;
  const other: SessionMeta = { ...meta, id: 's_sibling', cwd: sibling };
  deps.sessions.get = (id) => id === meta.id ? meta : id === other.id ? other : undefined;
  return { registry, cwd, projectRoot, sibling };
}

it('opens private bot management without enabling chat or job execution', async () => {
  const { registry, deps, pushes } = stubDeps();
  const home = tmpDir('bots');
  deps.desktop.userDataPath = () => home;
  const invoke = (channel: string, input?: unknown) => registry.invoke(`bots:${channel}`, input, 'desktop');
  // Named replay assertion: on the base, the ordinary registry exists but does not offer management.
  expect(registry.channels()).toContain('bots:status');
  expect(await invoke('status')).toEqual({ enabled: false });
  await expect(invoke('snapshot')).resolves.toMatchObject({ ok: false, error: { code: 'preview_off' } });
  expect(await fs.readdir(home)).toEqual([]);
  const channels = registry.channels().filter((channel) => channel.startsWith('bots:'));
  for (const channel of channels) {
    expect(agentChannels()).not.toContain(channel);
    for (const actor of ['user', 'agent'] as const) {
      await expect(registry.invoke(channel, { enabled: true, actor: 'desktop' }, actor)).rejects.toThrow(/desktop owner/);
    }
  }
  expect(await fs.readdir(home)).toEqual([]);
  const create = vi.spyOn(deps.sessions, 'create');
  const send = vi.spyOn(deps.sessions, 'send');
  const resolve = vi.spyOn(deps.runtime, 'resolve');
  const availability = vi.spyOn(deps.runtime, 'availability');
  const secret = vi.spyOn(deps.secrets, 'get');
  const list = vi.spyOn(deps.sessions, 'list');
  await expect(invoke('setPreview', { enabled: true })).resolves.toEqual({ ok: true, value: { enabled: true } });
  const profile = { name: 'Reviewer', instructions: 'Review carefully.', skills: [], harness: 'unavailable', model: 'saved-model', hostOverrideId: 'another-host' };
  for (const extra of [{ ownerId: 'forged' }, { origin: 'desktop' }, { capability: { qualified: true } }, { instructions: 'x'.repeat(16001) }]) {
    await expect(invoke('create', { ...profile, ...extra })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  }
  const saved = await invoke('create', profile);
  expect(saved).toMatchObject({ ok: true, value: { current: profile } });
  const { value: { id: botId } } = saved as { value: { id: string } };
  const draft = { botId, expectedVersion: 1, brief: 'Review a fixture', projectId: 'fixture', grants: [], hostOverrideId: 'job-host' };
  const preflight = { status: 'blocked', draft, selection: { hostId: 'job-host', hostSource: 'job', harness: 'unavailable', model: 'saved-model', billingRoute: 'unknown' }, reasons: ['host_unavailable', 'runner_unqualified'] };
  await expect(invoke('start', { draft: { ...draft, origin: 'desktop', ownerId: botId }, actionId: 'forged' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  await expect(invoke('chat', { botId, expectedVersion: 1, text: 'fixture', billingRoute: 'subscription' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  await expect(invoke('preflight', draft)).resolves.toEqual({ ok: true, value: preflight });
  const started = await invoke('start', { draft, actionId: 'click-1' });
  expect(started).toMatchObject({ ok: true, value: { status: 'blocked', preflight,
    receipt: { actionId: 'click-1', sessionId: null }, job: { state: 'blocked', binding: null, sessionId: null, workspaceRef: null } } });
  await expect(invoke('start', { draft, actionId: 'click-1' })).resolves.toEqual(started);
  await expect(invoke('start', { draft: { ...draft, projectId: 'different' }, actionId: 'click-1' })).resolves.toMatchObject({ ok: false, error: { code: 'action_conflict' } });
  await expect(invoke('chat', { botId, expectedVersion: 1, text: 'Think this through' })).resolves.toMatchObject({ ok: true, value: { status: 'blocked', text: 'Think this through' } });
  await expect(invoke('snapshot')).resolves.toMatchObject({ ok: true, value: { capabilities: { execution: 'blocked', runners: [] }, conversations: [] } });
  for (const spy of [create, send, resolve, availability, secret, list, createAdapter, listHarnessModels, readHarnessSetup]) expect(spy).not.toHaveBeenCalled();
  expect(await fs.readdir(home)).toEqual(['bots.json']);
  expect(pushes).toEqual([]);
});

it('keeps reviewed skill pins, immutable revisions and explicit preferences across registry restarts', async () => {
  const home = tmpDir('bots-restart');
  const skills = new SharedSkillsStore(path.join(home, 'shared-skills.json'), path.join(home, 'skills'));
  const skill = await skills.create({ name: 'review-checklist', description: 'Synthetic review checklist' });
  function open() {
    const { registry, deps } = stubDeps({ sharedSkills: skills });
    deps.desktop.userDataPath = () => home;
    return (channel: string, input?: unknown) => registry.invoke(`bots:${channel}`, input, 'desktop');
  }
  const first = open();
  await first('setPreview', { enabled: true });
  const template = await first('template', { id: 'review' }) as BotResult<BotTemplate>;
  expect(template.ok).toBe(true);
  if (!template.ok) throw new Error('Template missing');
  const profile = { ...template.value.profile, skills: [{ name: skill.name, revision: skill.revision }] };
  await expect(first('catalog')).resolves.toMatchObject({ ok: true, value: { skills: [] } });
  await expect(first('create', profile)).resolves.toMatchObject({ ok: false, error: { code: 'skill_unavailable' } });
  await skills.review({ name: skill.name, revision: skill.revision, enabled: true });
  await expect(first('catalog')).resolves.toMatchObject({ ok: true, value: { skills: profile.skills } });
  const created = await first('create', profile) as BotResult<BotProfile>;
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error('Profile missing');
  const { id: botId, ownerId } = created.value;
  const second = open();
  const edit = { botId, expectedVersion: 1, profile: { ...profile, name: 'Updated' } };
  const writes = await Promise.all([first('edit', edit), second('edit', edit)]);
  expect(writes).toEqual(expect.arrayContaining([
    expect.objectContaining({ ok: true, value: expect.objectContaining({ current: expect.objectContaining({ version: 2 }) }) }),
    expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'version_conflict' }) })
  ]));
  await expect(second('memoryEdit', { botId, expectedVersion: 0, text: 'Personal canary' })).resolves.toMatchObject({ ok: true, value: { version: 1, text: 'Personal canary' } });
  await expect(first('forget', { botId, expectedVersion: 0 })).resolves.toMatchObject({ ok: false, error: { code: 'version_conflict' } });
  const restarted = open();
  await expect(restarted('snapshot')).resolves.toMatchObject({ ok: true, value: { owner: { id: ownerId }, profiles: [{ preferences: { text: 'Personal canary' } }] } });
  await expect(restarted('archive', { botId, expectedVersion: 2 })).resolves.toMatchObject({ ok: true, value: { current: { archived: true, version: 3 } } });
  await expect(first('chat', { botId, expectedVersion: 3, text: 'fixture' })).resolves.toMatchObject({ ok: true, value: { status: 'blocked', reasons: ['archived', 'selection_required', 'runner_unqualified'] } });
  await expect(restarted('forget', { botId, expectedVersion: 1 })).resolves.toMatchObject({ ok: true, value: { text: null, version: 2 } });
  await restarted('setPreview', { enabled: false });
  await expect(first('edit', edit)).resolves.toMatchObject({ ok: false, error: { code: 'preview_off' } });
  await second('setPreview', { enabled: true });
  await expect(open()('snapshot')).resolves.toMatchObject({ ok: true, value: { owner: { id: ownerId }, profiles: [{ id: botId, revisions: [
    { name: 'Review Bot', version: 1, archived: false, skills: profile.skills },
    { name: 'Updated', version: 2, archived: false }, { name: 'Updated', version: 3, archived: true }
  ], preferences: { text: null, version: 2 } }] } });
  expect(await fs.readFile(path.join(home, 'bots.json'), 'utf8')).not.toMatch(/Personal canary|"fixture"/);
});

it('fails closed on forged persisted capability fields before any bot write', async () => {
  const { registry, deps } = stubDeps();
  const home = tmpDir('bots-forged-disk');
  deps.desktop.userDataPath = () => home;
  const invoke = (channel: string, input?: unknown) => registry.invoke(`bots:${channel}`, input, 'desktop');
  await expect(invoke('setPreview', { enabled: true })).resolves.toMatchObject({ ok: true });
  const file = path.join(home, 'bots.json');
  const raw = await fs.readFile(file, 'utf8');
  const forged = raw.replace(/^{/, '{"capabilities":{"execution":"qualified"},');
  await fs.writeFile(file, forged);
  await expect(invoke('status')).resolves.toMatchObject({ enabled: false, error: { code: 'store_unavailable' } });
  await expect(invoke('setPreview', { enabled: true })).resolves.toMatchObject({ ok: false, error: { code: 'store_unavailable' } });
  const botId = randomUUID();
  await expect(invoke('chat', { botId, expectedVersion: 1, text: 'fixture' })).resolves.toMatchObject({ ok: false, error: { code: 'store_unavailable' } });
  const draft = { botId, expectedVersion: 1, brief: 'fixture', projectId: 'repo', grants: [], hostOverrideId: null };
  await expect(invoke('start', { draft, actionId: 'fixture-action' })).resolves.toMatchObject({ ok: false, error: { code: 'store_unavailable' } });
  expect(await fs.readFile(file, 'utf8')).toBe(forged);
  await expect(registry.invoke('sessions:list', undefined, 'desktop')).resolves.toMatchObject([{ id: 's_test' }]);
});

describe('handler registry', () => {
  it('keeps the Shared catalog and invocation local without expanding ordinary remote prompts', async () => {
    const list = vi.fn(async () => []);
    const resolve = vi.fn();
    const { registry, deps, logs } = stubDeps({ sharedSkills: { list, resolve } as unknown as Deps['sharedSkills'] });
    const sendSharedSkill = vi.fn(async () => undefined);
    deps.sessions.sendSharedSkill = sendSharedSkill;
    const send = vi.fn(async () => undefined);
    deps.sessions.send = send;
    for (const action of ['list', 'read', 'create', 'save', 'review', 'invoke', 'startSession']) {
      const channel = `sharedSkills:${action}`;
      expect(registry.channels()).toContain(channel);
      expect(agentChannels()).not.toContain(channel);
      for (const actor of ['agent', 'user'] as const) await expect(registry.invoke(channel, {}, actor)).rejects.toThrow(/desktop owner/);
    }
    expect(list).not.toHaveBeenCalled();
    const request = { id: 's_test', text: '/skill verify-change Check this.' };
    await expect(registry.invoke('sharedSkills:invoke', { ...request, mode: 'queue', private_canary_field: true }, 'desktop')).rejects.toThrow('Invalid Shared skill request.');
    expect(JSON.stringify(logs)).not.toContain('private_canary_field');
    expect(sendSharedSkill).not.toHaveBeenCalled();
    await expect(registry.invoke('sessions:send', { id: request.id, input: { text: request.text } }, 'user')).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledExactlyOnceWith(request.id, { text: request.text });
    expect(resolve).not.toHaveBeenCalled();
    await expect(registry.invoke('sharedSkills:list', undefined, 'desktop')).resolves.toEqual([]);
    await expect(registry.invoke('sharedSkills:invoke', request, 'desktop')).resolves.toEqual({ sent: true });
    expect(sendSharedSkill).toHaveBeenCalledExactlyOnceWith(request.id, request.text, expect.any(Function));

    const createWithSharedSkill = vi.fn();
    deps.sessions.createWithSharedSkill = createWithSharedSkill;
    const start = { config: deps.sessions.get(request.id)?.config, initialPrompt: request.text, revision: 'a'.repeat(64) };
    for (const invalid of [{ ...start, goal: 'Do something else' }, { ...start, config: { projectRoot: '..' } }, { ...start, revision: 'bad' }]) {
      await expect(registry.invoke('sharedSkills:startSession', invalid, 'desktop')).rejects.toThrow('Invalid Shared skill request.');
    }
    expect(createWithSharedSkill).not.toHaveBeenCalled();
  });

  it('reads only enabled default Pi skill and template commands without consulting a runtime', async () => {
    const agentDir = tmpDir('pi-commands');
    const piConfig = new PiConfigStore({ env: { PI_CODING_AGENT_DIR: agentDir } });
    const { registry, deps } = stubDeps({ piConfig });
    const resolve = vi.spyOn(deps.runtime, 'resolve');
    const send = vi.spyOn(deps.sessions, 'send');
    const command = 'pi:firstPromptCommands';
    const file = async (name: string, text: string) => {
      const target = path.join(agentDir, name);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
    };
    await file('skills/tile/SKILL.md', '---\nname: museum-tile\ndescription: Inspect a tile\n---\nSkill body');
    await file('skills/bad/SKILL.md', 'Missing metadata');
    await file('prompts/review-fixture.md', 'Template body');
    await file('prompts/disabled.md', 'Disabled body');
    await file('prompts/nested/no.md', 'Not a default template');
    await file('settings.json', JSON.stringify({ prompts: ['-prompts/disabled.md'] }));
    expect(agentChannels()).not.toContain(command);
    await expect(registry.invoke(command, undefined, 'user')).rejects.toThrow(/desktop owner/);
    await expect(registry.invoke(command, { path: ws }, 'desktop')).rejects.toThrow();
    await expect(registry.invoke(command, undefined, 'desktop')).resolves.toEqual([
      { name: 'review-fixture', kind: 'prompt' },
      { name: 'skill:museum-tile', kind: 'skill', description: 'Inspect a tile' }
    ]);
    await deps.settings.update({ pi: { ...deps.settings.get().pi, extraArgs: ['--no-prompt-templates'] } });
    await file('settings.json', JSON.stringify({ prompts: ['-prompts/disabled.md'], enableSkillCommands: false }));
    await expect(registry.invoke(command, undefined, 'desktop')).resolves.toEqual([]);
    await expect(registry.invoke(command, { piRuntime: 'cli' }, 'desktop')).resolves.toEqual([]);
    // SDK sessions ignore CLI extraArgs, so --no-prompt-templates only suppresses the CLI lane.
    await expect(registry.invoke(command, { piRuntime: 'sdk' }, 'desktop')).resolves.toEqual([
      { name: 'review-fixture', kind: 'prompt' }
    ]);
    expect(resolve).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps playbook skill sync desktop-only and validates the switch before it reaches the service', async () => {
    const status = { allowed: true, version: 1, harnesses: [], noticePending: false };
    const pack = { status: vi.fn(async () => status), sync: vi.fn(async () => status), setEnabled: vi.fn(async () => status), dismissNotice: vi.fn(async () => status) };
    const { registry } = stubDeps({ skillPack: pack as unknown as Deps['skillPack'] });
    for (const action of ['status', 'setEnabled', 'dismissNotice']) {
      const channel = `skillPack:${action}`;
      expect(registry.channels()).toContain(channel);
      expect(agentChannels()).not.toContain(channel);
      for (const actor of ['agent', 'user'] as const) await expect(registry.invoke(channel, { harness: 'claude', enabled: false }, actor)).rejects.toThrow(/desktop owner/);
    }
    for (const bad of [{ harness: 'native', enabled: false }, { harness: 'claude', enabled: 'no' }, { harness: 'claude', enabled: false, path: '/etc' }]) {
      await expect(registry.invoke('skillPack:setEnabled', bad, 'desktop')).rejects.toThrow();
    }
    expect(pack.status).not.toHaveBeenCalled();
    expect(pack.setEnabled).not.toHaveBeenCalled();
    await expect(registry.invoke('skillPack:setEnabled', { harness: 'codex', enabled: false }, 'desktop')).resolves.toEqual(status);
    expect(pack.setEnabled).toHaveBeenCalledExactlyOnceWith('codex', false);
    await expect(registry.invoke('skillPack:status', undefined, 'desktop')).resolves.toEqual(status);
  });

  it('restricts Housekeep and its excerpts to the desktop and refuses forged batches before session dispatch', async () => {
    const { registry, deps } = stubDeps();
    const list = vi.spyOn(deps.sessions, 'list');
    for (const channel of ['housekeep:preview', 'housekeep:assess', 'housekeep:apply', 'housekeep:inventory']) {
      expect(registry.channels()).toContain(channel);
      expect(agentChannels()).not.toContain(channel);
      await expect(registry.invoke(channel, {}, 'agent')).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke(channel, {}, 'user')).rejects.toThrow(/desktop owner/);
    }
    const previewId = '56756756-e138-4775-8652-44316fa0203b';
    await expect(registry.invoke('housekeep:apply', { previewId, ids: ['s_test'], protectedIds: [], force: true }, 'desktop')).rejects.toThrow();
    await expect(registry.invoke('housekeep:apply', { previewId, ids: ['../s_test'], protectedIds: [] }, 'desktop')).rejects.toThrow();
    await expect(registry.invoke('housekeep:apply', { previewId, ids: ['s_test'], protectedIds: [] }, 'desktop')).rejects.toThrow(/preview expired/);
    expect(list).not.toHaveBeenCalled();
  });

  it('scopes inventory to the desktop profile without accepting paths or starting normal session Git polling', async () => {
    const { registry, deps } = stubDeps();
    const list = vi.spyOn(deps.sessions, 'list').mockReturnValue([]);
    await expect(registry.invoke('housekeep:inventory', { folders: [ws] }, 'desktop')).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([
      registry.invoke('housekeep:inventory', undefined, 'desktop'),
      registry.invoke('housekeep:inventory', undefined, 'desktop')
    ]);
    expect(first).toEqual({ repositories: 0, rows: [], warnings: [], limited: false });
    expect(second).toEqual(first);
    expect(list).toHaveBeenCalledExactlyOnceWith({ refreshGit: false });
  });

  it('validates the Housekeep override before scanning and accepts it only with a new preview', async () => {
    const { registry, deps } = stubDeps();
    const list = vi.spyOn(deps.sessions, 'list').mockReturnValue([]);
    for (const recentDaysOverride of [null, '3', -1, 1.5, 3651]) {
      await expect(registry.invoke('housekeep:preview', { protectedIds: [], recentDaysOverride }, 'desktop')).rejects.toThrow();
    }
    expect(list).not.toHaveBeenCalled();
    const preview = await registry.invoke('housekeep:preview', { protectedIds: [], recentDaysOverride: 3 }, 'desktop') as { id: string; recentDays: number };
    expect(preview.recentDays).toBe(3);
    for (const [channel, payload] of [
      ['housekeep:assess', { previewId: preview.id }],
      ['housekeep:apply', { previewId: preview.id, ids: ['s_test'], protectedIds: [] }]
    ] as const) {
      await expect(registry.invoke(channel, { ...payload, recentDaysOverride: 0 }, 'desktop')).rejects.toThrow(/Unrecognized key/);
    }
    expect(deps.settings.get().housekeepRecentDays).toBe(7);
  });

  it('keeps intelligence grants on the desktop and derives the project from the held session', async () => {
    const view = vi.fn(async () => ({ available: true }));
    const forget = vi.fn(async () => ({ forgotten: true }));
    const usage = { report: vi.fn(() => ({ enabled: false })), configure: vi.fn(), clear: vi.fn(), vote: vi.fn(() => true) };
    const { registry, deps } = stubDeps({ intelligence: { view, forget } as unknown as HandlerDeps['intelligence'], knowledgeUsage: usage as unknown as HandlerDeps['knowledgeUsage'] });
    const settingsUpdate = vi.spyOn(deps.settings, 'update');
    const usageRequest = { sessionId: 's_test', days: 7 };
    const voteRequest = { sessionId: 's_test', receipt: 'ffc9bb53-5b1d-4f0b-bc0b-b456a376b36e', vote: 'helped' };
    for (const actor of ['user', 'agent'] as const) {
      await expect(registry.invoke('intelligence:view', { sessionId: 's_test' }, actor)).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke('intelligence:memory:forget', { sessionId: 's_test', id: 'mem_abcdef' }, actor)).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke('settings:update', { intelligence: { gateway: false, personalMemory: true } }, actor)).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke('intelligence:usage:view', usageRequest, actor)).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke('intelligence:usage:configure', { ...usageRequest, enabled: true }, actor)).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke('intelligence:usage:clear', usageRequest, actor)).rejects.toThrow(/desktop owner/);
      await expect(registry.invoke('intelligence:usage:vote', voteRequest, actor)).rejects.toThrow(/desktop owner/);
    }
    expect(settingsUpdate).not.toHaveBeenCalled();
    await expect(registry.invoke('intelligence:usage:view', { ...usageRequest, days: 90 }, 'desktop')).rejects.toThrow();
    await expect(registry.invoke('intelligence:usage:configure', { ...usageRequest, enabled: true, projectRoot: 'untrusted' }, 'desktop')).rejects.toThrow(/Unrecognized key/);
    await expect(registry.invoke('intelligence:usage:vote', { ...voteRequest, vote: 'a string rather than a vote' }, 'desktop')).rejects.toThrow();
    for (const fn of Object.values(usage)) expect(fn).not.toHaveBeenCalled();
    await expect(registry.invoke('intelligence:view', { sessionId: '../s_test' }, 'desktop')).rejects.toThrow(/Invalid session identifier/);
    await expect(registry.invoke('intelligence:view', { sessionId: 's_unknown' }, 'desktop')).rejects.toThrow('Session not found');
    await expect(registry.invoke('intelligence:memory:forget', { sessionId: 's_test', id: '../../another' }, 'desktop')).rejects.toThrow('A memory record id is required');
    expect(view).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    const channels = registry.channels().filter((channel) => channel.startsWith('intelligence:'));
    expect(channels).toContain('intelligence:view');
    expect(channels.every((channel) => !agentChannels().includes(channel))).toBe(true);
    const session = deps.sessions.get('s_test')!;
    session.cwd = path.join(ws, 'worktree');
    session.worktreeBranch = 'vocs/test';
    await expect(registry.invoke('intelligence:view', { sessionId: 's_test', projectRoot: 'attacker', cwd: 'attacker', branch: 'other' }, 'desktop')).resolves.toEqual({ available: true });
    const liveScope = { sessionId: 's_test', projectRoot: ws, cwd: session.cwd, branch: session.worktreeBranch };
    expect(view).toHaveBeenCalledExactlyOnceWith(liveScope);
    await expect(registry.invoke('intelligence:usage:configure', { ...usageRequest, enabled: true }, 'desktop')).resolves.toEqual({ enabled: false });
    expect(usage.configure).toHaveBeenCalledExactlyOnceWith(liveScope, true);
    expect(usage.report).toHaveBeenCalledExactlyOnceWith(liveScope, 7);
    await expect(registry.invoke('intelligence:usage:vote', voteRequest, 'desktop')).resolves.toBe(true);
    expect(usage.vote).toHaveBeenCalledExactlyOnceWith(liveScope, voteRequest.receipt, 'helped');
  });

  it('keeps all account channels local-only and accepts no endpoint/credential configuration', async () => {
    const snapshot = { realm: 'staging', status: 'signed_out', refreshing: false, revision: 0, connections: [] } as const;
    const account = { get: vi.fn(() => snapshot), signIn: vi.fn(async () => snapshot), cancel: vi.fn(() => snapshot), signOut: vi.fn(async () => snapshot), refresh: vi.fn(async () => snapshot), dispose: vi.fn() };
    const { registry } = stubDeps({ vocsAccount: account as unknown as NonNullable<HandlerDeps['vocsAccount']> });
    for (const action of ['get', 'signIn', 'cancel', 'signOut', 'refresh'] as const) {
      const channel = `vocsAccount:${action}`;
      for (const actor of ['user', 'agent'] as const) await expect(registry.invoke(channel, undefined, actor)).rejects.toThrow(/desktop owner/);
      for (const input of [{}, { issuer: 'https://evil.invalid' }, { token: 'secret' }, null]) await expect(registry.invoke(channel, input, 'desktop')).rejects.toThrow(/do not accept configuration/);
      expect(account[action]).not.toHaveBeenCalled();
      await expect(registry.invoke(channel, undefined, 'desktop')).resolves.toEqual(snapshot);
      expect(account[action]).toHaveBeenCalledTimes(1);
      expect(agentChannels().includes(channel as never)).toBe(false);
    }
    // Sign-in takes exactly one renderer choice, whether to keep the sign-in; nothing else.
    for (const input of [{ persist: 'yes' }, { persist: true, clientId: 'vocs-code-device' }, { persist: true, deviceName: 'evil' }]) await expect(registry.invoke('vocsAccount:signIn', input, 'desktop')).rejects.toThrow(/do not accept configuration/);
    await expect(registry.invoke('vocsAccount:signIn', { persist: true }, 'desktop')).resolves.toEqual(snapshot);
    expect(account.signIn).toHaveBeenLastCalledWith({ persist: true });
    await expect(registry.invoke('vocsAccount:signIn', { persist: true }, 'agent')).rejects.toThrow(/desktop owner/);
    await registry.shutdown(); expect(account.dispose).toHaveBeenCalledTimes(1);
  });

  it('takes only a known Hub connection id from the desktop owner, never a resource, issuer, scope or token', async () => {
    const snapshot = { realm: 'staging', status: 'signed_in', refreshing: false, revision: 0, connections: [], hub: [] } as const;
    const account = { get: vi.fn(() => snapshot), hubConnect: vi.fn(async () => snapshot), hubCancel: vi.fn(() => snapshot), hubDisconnect: vi.fn(async () => snapshot), dispose: vi.fn() };
    const { registry } = stubDeps({ vocsAccount: account as unknown as NonNullable<HandlerDeps['vocsAccount']> });
    for (const action of ['hubConnect', 'hubCancel', 'hubDisconnect'] as const) {
      const channel = `vocsAccount:${action}`;
      expect(registry.channels()).toContain(channel);
      for (const actor of ['user', 'agent'] as const) await expect(registry.invoke(channel, { connectionId: 'openrouter' }, actor)).rejects.toThrow(/desktop owner/);
      for (const input of [undefined, null, {}, { connectionId: 'other' }, { connectionId: 'OpenRouter' }, { connectionId: 'openrouter', resource: 'https://evil.invalid/mcp' },
        { connectionId: 'openrouter', issuer: 'https://evil.invalid' }, { connectionId: 'openrouter', scopes: ['admin'] }, { connectionId: 'openrouter', token: 'secret' }, 'openrouter']) {
        await expect(registry.invoke(channel, input, 'desktop')).rejects.toThrow(/do not accept configuration/);
      }
      expect(account[action]).not.toHaveBeenCalled();
      await expect(registry.invoke(channel, { connectionId: 'openrouter' }, 'desktop')).resolves.toEqual(snapshot);
      expect(account[action]).toHaveBeenCalledExactlyOnceWith('openrouter');
      expect(agentChannels().includes(channel as never)).toBe(false);
    }
  });

  it('allows bounded sign-in only for the desktop owner and refuses forged launch arguments before execution', async () => {
    const { registry } = stubDeps();
    const login = vi.mocked(openHarnessLogin).mockReset().mockResolvedValue({ ok: true });
    for (const actor of ['agent', 'user'] as const) await expect(registry.invoke('harness:login', { harness: 'claude' }, actor)).rejects.toThrow(/desktop owner/);
    for (const input of [{ harness: 'cursor', device: true }, { harness: 'claude', args: ['--dangerous'] }, { harness: 'codex', device: 'true' }, { harness: 'pi', cwd: '/project' }]) {
      await expect(registry.invoke('harness:login', input, 'desktop')).rejects.toThrow();
    }
    expect(login).not.toHaveBeenCalled();
    await expect(registry.invoke('harness:login', { harness: 'codex', device: true }, 'desktop')).resolves.toEqual({ ok: true });
    expect(login).toHaveBeenCalledOnce();
    expect(login.mock.calls[0]!.slice(1)).toEqual(['codex', true]);
    expect(agentChannels().includes('harness:login' as never)).toBe(false);
  });

  it('completes Cursor SDK browser sign-in once for concurrent desktop requests without returning credentials', async () => {
    const { registry, calls, logs } = stubDeps();
    const url = 'https://cursor.com/loginDeepControl?challenge=fixture&uuid=fixture&mode=login&redirectTarget=sdk';
    const login = vi.spyOn(Cursor.auth, 'login').mockImplementation(async (options) => {
      if (typeof options?.openBrowser !== 'function') throw new Error('Missing desktop opener');
      expect(options).toMatchObject({ backendUrl: 'https://api2.cursor.sh', websiteUrl: 'https://cursor.com', signal: expect.any(AbortSignal) });
      await options.openBrowser(url);
      return { apiKey: 'fixture-key', email: 'fixture@example.invalid', apiKeyExpiresAtMs: 10 };
    });
    const input = { harness: 'cursor' };
    try {
      for (const actor of ['agent', 'user'] as const) await expect(registry.invoke('harness:login', input, actor)).rejects.toThrow(/desktop owner/);
      expect(login).not.toHaveBeenCalled();
      const result = await Promise.all([registry.invoke('harness:login', input, 'desktop'), registry.invoke('harness:login', input, 'desktop')]);
      expect(result).toEqual([{ ok: true, kind: 'completed' }, { ok: true, kind: 'completed' }]);
      expect(login).toHaveBeenCalledOnce();
      expect(calls).toEqual([`openExternal:${url}`]);
      expect(JSON.stringify(logs)).not.toMatch(/fixture-key|example.invalid|challenge=/);
    } finally {
      login.mockRestore();
    }
  });

  it('blocks Cursor browser sign-in for a different backend without disclosing the override', async () => {
    const { registry, calls, logs } = stubDeps();
    const login = vi.spyOn(Cursor.auth, 'login').mockRejectedValue(new Error('unexpected sign-in'));
    vi.stubEnv('CURSOR_BACKEND_URL', 'https://private-backend.example.invalid');
    try {
      await expect(registry.invoke('harness:login', { harness: 'cursor' }, 'desktop')).resolves.toEqual({
        ok: false, error: 'Cursor browser sign-in requires the default Cursor backend. Remove the CURSOR_BACKEND_URL override and restart Vocs Code, or use a configured Cursor API key.'
      });
      expect(login).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(logs).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      login.mockRestore();
    }
  });

  it('reports repair if the Cursor SDK login API is missing, without trying a CLI', async () => {
    const { registry, calls, logs } = stubDeps();
    const original = Cursor.auth.login;
    Reflect.set(Cursor.auth, 'login', undefined);
    try {
      await expect(registry.invoke('harness:login', { harness: 'cursor' }, 'desktop')).resolves.toEqual({
        ok: false, error: expect.stringMatching(/Repair or reinstall Vocs Code; installing Cursor CLI will not fix this/)
      });
      expect(calls).toEqual([]);
      expect(logs).toEqual([]);
    } finally {
      Cursor.auth.login = original;
    }
  });

  it('allows retry after Cursor vendor or browser errors and opens no off-site URL', async () => {
    const { registry, calls, logs } = stubDeps();
    const url = 'https://cursor.com.evil.invalid/loginDeepControl?challenge=private&uuid=fixture&mode=login&redirectTarget=sdk';
    const login = vi.spyOn(Cursor.auth, 'login')
      .mockRejectedValueOnce(new Error('vendor failure containing private fixture@example.invalid'))
      .mockImplementationOnce(async (options) => {
        if (typeof options?.openBrowser === 'function') await options.openBrowser(url);
        return { apiKey: 'fixture-key', apiKeyExpiresAtMs: 10 };
      });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(registry.invoke('harness:login', { harness: 'cursor' }, 'desktop')).resolves.toEqual({
          ok: false, error: 'Cursor sign-in did not complete. Check your browser and connection, then retry.'
        });
      }
      expect(login).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([]);
      expect(JSON.stringify(logs)).not.toMatch(/vendor failure|example.invalid|challenge=/);
    } finally {
      login.mockRestore();
    }
  });

  it('aborts Cursor sign-in at its deadline, blocks a late write, and allows retry after settlement', async () => {
    const { registry, calls } = stubDeps();
    const start = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<boolean>();
    const login = vi.spyOn(Cursor.auth, 'login').mockImplementationOnce(async (options) => {
      start.resolve();
      await release.promise;
      stopped.resolve(options?.signal?.aborted === true);
      if (!options?.store) throw new Error('Missing store guard');
      await options.store.save({ version: 1, backendUrl: 'https://api2.cursor.sh', apiKey: 'late-key', createdAtMs: 0 });
      return { apiKey: 'late-key', apiKeyExpiresAtMs: 10 };
    }).mockRejectedValue(new Error('fixture retry'));
    // Never touch the real SDK credential file, even if the late-write guard regresses.
    const save = vi.spyOn(FileCredentialStore.prototype, 'save').mockResolvedValue(undefined);
    vi.useFakeTimers();
    try {
      const run = () => registry.invoke('harness:login', { harness: 'cursor' }, 'desktop');
      const pending = run();
      await start.promise;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await expect(pending).resolves.toMatchObject({ ok: false });
      await expect(run()).resolves.toMatchObject({ ok: false });
      expect(login).toHaveBeenCalledOnce();
      release.resolve();
      await expect(stopped.promise).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(save).not.toHaveBeenCalled();
      await expect(run()).resolves.toMatchObject({ ok: false });
      expect(login).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([]);
    } finally {
      release.resolve();
      vi.useRealTimers();
      save.mockRestore();
      login.mockRestore();
    }
  });

  it('keeps subscription actions desktop-only and rejects config and non-listed providers before dispatch', async () => {
    const { registry, calls } = stubDeps();
    const read = vi.mocked(readCodexSubscriptionQuota).mockReset();
    const launch = vi.mocked(openAntigravityUsage).mockReset();
    for (const channel of ['subscriptions:read', 'subscriptions:openUsage'] as const) {
      expect(registry.channels()).toContain(channel);
      expect(agentChannels().includes(channel as never)).toBe(false);
      for (const actor of ['user', 'agent'] as const) {
        await expect(registry.invoke(channel, { provider: 'codex' }, actor)).rejects.toThrow(/desktop owner/);
      }
      for (const input of [undefined, { provider: 'pi' }, { provider: '__proto__' }, { provider: 'antigravity', args: ['-p', '/usage'] }, { provider: 'claude', url: 'https://example.test' }, { provider: 'codex', cwd: 'G:/repo' }]) {
        await expect(registry.invoke(channel, input, 'desktop')).rejects.toThrow(/Unsupported subscription/);
      }
    }
    await expect(registry.invoke('subscriptions:read', { provider: 'antigravity' }, 'desktop')).rejects.toThrow(/Unsupported/);
    expect(read).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('returns only the requested live Claude observation to the desktop owner', async () => {
    const output = [{ name: 'Weekly limit', remainingFraction: 0.3, observedAt: 1000, expiresAt: 2000 }];
    const observe = vi.fn((id: string) => id === 's_claude' ? output : []);
    const { registry, pushes, calls } = stubDeps({ sessions: { claudeSubscriptionWindows: observe } as unknown as SessionManager });
    const channel = 'subscriptions:claudeObserved';
    const request = { sessionId: 's_claude' };
    expect(agentChannels().includes(channel as never)).toBe(false);
    for (const actor of ['user', 'agent'] as const) {
      await expect(registry.invoke(channel, request, actor)).rejects.toThrow(/desktop owner/);
    }
    for (const input of [undefined, { sessionId: '' }, { sessionId: '../s_claude' }, { ...request, provider: 'claude' }]) {
      await expect(registry.invoke(channel, input, 'desktop')).rejects.toThrow(/Invalid Claude quota request/);
    }
    expect(observe).not.toHaveBeenCalled();
    await expect(registry.invoke(channel, request, 'desktop')).resolves.toEqual(output);
    await expect(registry.invoke(channel, { sessionId: 's_other' }, 'desktop')).resolves.toEqual([]);
    expect(observe.mock.calls).toEqual([['s_claude'], ['s_other']]);
    expect(pushes).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('opens only fixed vendor sites or the interactive Antigravity CLI', async () => {
    const { registry, deps, calls } = stubDeps();
    const launch = vi.mocked(openAntigravityUsage).mockReset().mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'No terminal' });
    await expect(registry.invoke('subscriptions:openUsage', { provider: 'antigravity' }, 'desktop')).resolves.toEqual({ kind: 'terminal' });
    expect(launch).toHaveBeenCalledExactlyOnceWith(deps.runtime);
    await expect(registry.invoke('subscriptions:openUsage', { provider: 'antigravity' }, 'desktop')).rejects.toThrow('No terminal');
    for (const provider of ['claude', 'codex', 'cursor']) {
      await expect(registry.invoke('subscriptions:openUsage', { provider }, 'desktop')).resolves.toEqual({ kind: 'browser' });
    }
    expect(calls).toEqual([
      'openExternal:https://claude.ai/settings/usage',
      'openExternal:https://chatgpt.com/codex/settings/usage',
      'openExternal:https://cursor.com/dashboard/usage'
    ]);
  });

  it('shares an in-flight Codex limit read but never caches the completed account snapshot', async () => {
    const { registry, deps, pushes } = stubDeps();
    const output: SubscriptionLimits = { groups: [{ name: 'Codex', buckets: [{ name: '5-hour limit', remainingFraction: 0.42 }] }] };
    let finish!: (result: SubscriptionLimits) => void;
    const read = vi.mocked(readCodexSubscriptionQuota).mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(output);
    const check = () => registry.invoke('subscriptions:read', { provider: 'codex' }, 'desktop');
    const a = check();
    const b = check();
    expect(read).toHaveBeenCalledExactlyOnceWith(deps.runtime);
    finish(output);
    await expect(Promise.all([a, b])).resolves.toEqual([output, output]);
    await expect(check()).resolves.toEqual(output);
    expect(read).toHaveBeenCalledTimes(2);
    expect(pushes).toEqual([]);
  });

  it('rejects invalid setup and install ids before their privileged dependencies', async () => {
    const { registry, deps } = stubDeps();
    const setup = vi.mocked(readHarnessSetup).mockReset();
    const install = vi.spyOn(deps.runtime, 'install');
    await expect(registry.invoke('harness:setup', { harness: 'unknown' }, 'desktop')).rejects.toThrow('Unknown harness');
    for (const id of ['__proto__', ['pi'], null, 1]) await expect(registry.invoke('harness:install', { id }, 'desktop')).rejects.toThrow('Unsupported');
    expect(setup).not.toHaveBeenCalled(); expect(install).not.toHaveBeenCalled();
  });

  it('an explicit readiness refresh bypasses the cached signed-out result', async () => {
    const { registry, deps } = stubDeps();
    const probe = vi.spyOn(deps.runtime, 'availability').mockResolvedValue({ available: true, authenticated: false });
    await registry.invoke('harness:availability', undefined);
    const initialCalls = probe.mock.calls.length;
    probe.mockResolvedValue({ available: true, authenticated: true });
    const cached = await registry.invoke('harness:availability', undefined) as Record<string, { authenticated: boolean }>;
    expect(cached.claude!.authenticated).toBe(false); expect(probe).toHaveBeenCalledTimes(initialCalls);
    const fresh = await registry.invoke('harness:availability', { refresh: true }) as Record<string, { authenticated: boolean }>;
    expect(fresh.claude!.authenticated).toBe(true); expect(probe).toHaveBeenCalledTimes(initialCalls * 2);
  });

  it('validates import sources, opaque identifiers and selection before privileged operations', async () => {
    const { registry, deps } = stubDeps();
    const discover = vi.mocked(discoverChatImports);
    discover.mockReset();
    const importChats = vi.fn();
    deps.sessions.importChats = importChats;
    for (const request of [{ source: 'other' }, { source: 'claude', path: '/private/file' }]) {
      await expect(registry.invoke('sessions:importList', request)).rejects.toThrow();
    }
    for (const request of [{ source: 'claude', ids: [] }, { source: 'claude', ids: ['../../file'] }, { source: 'codex', ids: Array(201).fill('id') }, { source: 'claude', ids: ['id'], repairOnly: 'true' }, { source: 'claude', ids: ['id'], repairOnly: 1 }, { source: 'claude', ids: ['id'], repairOnly: true, projectRoot: '/private/file' }]) {
      await expect(registry.invoke('sessions:import', request)).rejects.toThrow();
    }
    expect(discover).not.toHaveBeenCalled();
    expect(importChats).not.toHaveBeenCalled();
    discover.mockResolvedValue({ sessions: [], skippedFiles: 0, skippedReasons: {}, scanErrors: 0, malformedLines: 0, truncated: false });
    await expect(registry.invoke('sessions:import', { source: 'claude', ids: ['unlisted'] })).rejects.toThrow('Scan again');
    expect(importChats).not.toHaveBeenCalled();
    for (const channel of ['sessions:importList', 'sessions:import']) {
      expect(agentChannels().includes(channel as never)).toBe(false);
    }
  });

  it('forwards only aggregate import skip diagnostics from discovery to the desktop preview', async () => {
    const { registry } = stubDeps();
    const discover = vi.mocked(discoverChatImports);
    discover.mockReset();
    discover.mockResolvedValue({ sessions: [], skippedFiles: 4, skippedReasons: { empty: 2, invalidHistory: 1, unreadable: 1 }, scanErrors: 1, malformedLines: 3, truncated: false });
    await expect(registry.invoke('sessions:importList', { source: 'claude' })).resolves.toEqual({
      candidates: [], skipped: 4, skippedReasons: { empty: 2, invalidHistory: 1, unreadable: 1 }, scanErrors: 1, malformedLines: 3, truncated: false
    });
    expect(discover).toHaveBeenCalledExactlyOnceWith('claude');
  });

  it.each(['claude', 'codex', 'codex-exec'] as const)('marks an existing %s provider conversation as already represented in the import preview', async (harness) => {
    const { registry, deps } = stubDeps();
    const source = harness === 'claude' ? 'claude' : 'codex';
    const existing = deps.sessions.get('s_test')!;
    deps.sessions.list = () => [{ ...existing, config: { ...existing.config, harness }, harnessRef: source === 'claude' ? { claudeSessionId: 'provider-owned' } : { codexThreadId: 'provider-owned' } }];
    const discover = vi.mocked(discoverChatImports);
    discover.mockReset();
    discover.mockResolvedValue({ sessions: [{ candidate: { id: `${source}_owned`, source, sourceSessionId: 'provider-owned', title: 'Existing conversation', projectRoot: ws, createdAt: 1, updatedAt: 2, messageCount: 1 }, items: [{ id: 'q', kind: 'user', text: 'Original question', ts: 1 }] }], skippedFiles: 0, skippedReasons: {}, scanErrors: 0, malformedLines: 0, truncated: false });
    const result = await registry.invoke('sessions:importList', { source }) as ChatImportPreview;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.imported).toBe(true);
  });

  it.each(['imported', 'claude', 'codex', 'codex-exec'] as const)('reports missing registration for a saved %s chat without mutating settings on scan', async (identity) => {
    const { registry, deps } = stubDeps();
    const source = identity === 'codex' || identity === 'codex-exec' ? 'codex' : 'claude';
    const storedRoot = path.join(ws, 'stored-project');
    const externalRoot = path.join(ws, 'moved-source-project');
    const existing: SessionMeta = { ...deps.sessions.get('s_test')!, config: { harness: identity === 'imported' ? 'claude' : identity, permissionMode: 'ask', projectRoot: storedRoot },
      ...(identity === 'imported' ? { importedFrom: { source, sessionId: 'provider-owned' } } : {}),
      harnessRef: identity === 'imported' ? {} : source === 'claude' ? { claudeSessionId: 'provider-owned' } : { codexThreadId: 'provider-owned' } };
    deps.sessions.list = () => [existing];
    const update = vi.spyOn(deps.settings, 'update');
    const discover = vi.mocked(discoverChatImports);
    discover.mockReset();
    discover.mockResolvedValue({ sessions: [{ candidate: { id: `${source}_owned`, source, sourceSessionId: 'provider-owned', title: 'Saved chat', projectRoot: externalRoot, createdAt: 1, updatedAt: 2, messageCount: 1 }, items: [] }], skippedFiles: 0, skippedReasons: {}, scanErrors: 0, malformedLines: 0, truncated: false });
    const preview = await registry.invoke('sessions:importList', { source }) as ChatImportPreview;
    expect(preview.candidates).toHaveLength(1);
    expect(preview.candidates[0]).toMatchObject({ imported: true, registrationPending: true, projectRoot: storedRoot });
    expect(update).not.toHaveBeenCalled();
    expect(deps.settings.get().folders).not.toContain(storedRoot);
    await deps.settings.update({ folders: [storedRoot] });
    update.mockClear();
    const repaired = await registry.invoke('sessions:importList', { source }) as ChatImportPreview;
    expect(repaired.candidates[0]!.imported).toBe(true);
    expect(repaired.candidates[0]!.registrationPending).toBeFalsy();
    expect(update).not.toHaveBeenCalled();
    update.mockRestore();
  });

  it('forwards repair-only intent only after opaque selection validation', async () => {
    const { registry, deps, pushes } = stubDeps();
    const parsed = { candidate: { id: 'claude_saved', source: 'claude' as const, sourceSessionId: 'saved', title: 'Saved chat', projectRoot: ws, createdAt: 1, updatedAt: 2, messageCount: 1 }, items: [] };
    const discover = vi.mocked(discoverChatImports);
    discover.mockReset();
    discover.mockResolvedValue({ sessions: [parsed], skippedFiles: 0, skippedReasons: {}, scanErrors: 0, malformedLines: 0, truncated: false });
    const repair = vi.fn(async () => ({ imported: [], skipped: 1 }));
    deps.sessions.importChats = repair;
    await expect(registry.invoke('sessions:import', { source: 'claude', ids: ['unlisted'], repairOnly: true })).rejects.toThrow('Scan again');
    expect(repair).not.toHaveBeenCalled();
    await expect(registry.invoke('sessions:import', { source: 'claude', ids: ['claude_saved'], repairOnly: true })).resolves.toEqual({ imported: [], skipped: 1 });
    expect(repair).toHaveBeenCalledExactlyOnceWith([parsed], { repairOnly: true });
    expect(pushes).toEqual([[PUSH_CHANNELS.settingsChanged, deps.settings.get()]]);
  });

  it.each([false, true])('publishes authoritative import settings after the operation (partial failure: %s)', async (fails) => {
    const { registry, deps, pushes } = stubDeps();
    const root = path.join(ws, 'imported-project');
    const discover = vi.mocked(discoverChatImports);
    discover.mockReset();
    discover.mockResolvedValue({ sessions: [{ candidate: { id: 'claude_new', source: 'claude', sourceSessionId: 'new-provider', title: 'Imported conversation', projectRoot: root, createdAt: 1, updatedAt: 2, messageCount: 1 }, items: [{ id: 'q', kind: 'user', text: 'Imported question', ts: 1 }] }], skippedFiles: 0, skippedReasons: {}, scanErrors: 0, malformedLines: 0, truncated: false });
    deps.sessions.importChats = async () => {
      await deps.settings.update({ folders: [root], recentProjects: [root] });
      if (fails) throw new Error('later selected chat failed');
      return { imported: [], skipped: 0 };
    };
    const result = registry.invoke('sessions:import', { source: 'claude', ids: ['claude_new'] });
    if (fails) await expect(result).rejects.toThrow('later selected chat failed');
    else await expect(result).resolves.toEqual({ imported: [], skipped: 0 });
    expect(pushes).toEqual([[PUSH_CHANNELS.settingsChanged, deps.settings.get()]]);
    expect((pushes[0]![1] as { folders: string[] }).folders).toEqual([root]);
  });

  beforeAll(() => {
    ws = tmpDir('ws');
    fsSync.writeFileSync(path.join(ws, 'a.txt'), 'hello', 'utf8');
    fsSync.mkdirSync(path.join(ws, 'sub'));
    fsSync.writeFileSync(path.join(ws, 'sub', 'b.txt'), 'world', 'utf8');
  });

  it('rejects unknown channels and leaves a log line', async () => {
    const { registry, logs } = stubDeps();
    await expect(registry.invoke('nope:channel', {})).rejects.toThrow('Unknown channel');
    expect(logs).toContainEqual(['warn', 'ipc: unknown channel nope:channel']);
  });

  it('logs a failing handler by channel and error, never by request payload', async () => {
    const { registry, logs } = stubDeps();
    await expect(registry.invoke('mcp:project', { sessionId: 's_missing' })).rejects.toThrow('Session not found');
    expect(logs).toContainEqual(['warn', 'ipc mcp:project failed: Session not found']);
    expect(logs.some(([, m]) => m.includes('s_missing'))).toBe(false);
  });

  it('serves a representative set of channels', () => {
    const { registry } = stubDeps();
    const channels = registry.channels();
    for (const c of ['sessions:list', 'settings:get', 'terminal:input', 'git:summary', 'fs:read', 'fs:resolve', 'approvals:respond', 'analytics:summary', 'window:zoom']) {
      expect(channels).toContain(c);
    }
  });

  it.each(['git:mergeCard', 'git:mergePreview', 'git:mergePullRequest'])('requires the desktop actor before parsing %s', async channel => {
    const { registry } = stubDeps();
    for (const actor of ['agent', 'user'] as const) {
      await expect(registry.invoke(channel, { actor: 'desktop' }, actor)).rejects.toThrow(/desktop owner/);
    }
  });

  it('binds a decision to the pending host item, serializes clicks and keeps a failed merge pending', async () => {
    const { registry, deps } = stubDeps();
    const sessionId = 's_test';
    const target = { url: 'https://github.com/acme/repo/pull/42', head: 'a'.repeat(40), base: 'main' };
    const request = { ...target, sessionId, source: 'tool' as const, summary: 'Ready', reason: 'Owner' };
    const card = { id: 'm', kind: 'info', level: 'info', text: 'Request', ts: 1, mergeRequest: request } as const;
    const input = { sessionId, itemId: card.id, action: 'squash', ...target, title: 'Title', body: '' };
    const transcript = vi.fn<typeof deps.sessions.transcript>().mockResolvedValue([card]);
    const resolveMergeCard = vi.fn();
    Object.assign(deps.sessions, { transcript, resolveMergeCard, note: vi.fn() });
    const meta = deps.sessions.get(sessionId);
    if (!meta) throw new Error('Missing fixture');
    const decide = (patch = {}) => registry.invoke('git:mergeCard', { ...input, ...patch }, 'desktop');
    const capture = vi.spyOn(runtime, 'runCapture').mockRejectedValue(new Error('Offline'));
    const which = vi.spyOn(runtime, 'which').mockReturnValue('fake-gh');
    try {
      meta.archived = true;
      await expect(decide()).rejects.toThrow(/Unavailable/);
      meta.archived = false;
      meta.config.permissionMode = 'plan';
      await expect(decide()).rejects.toThrow(/Unavailable/);
      meta.config.permissionMode = 'ask';
      expect(transcript).not.toHaveBeenCalled();
      for (const patch of [{ sessionId: 'other' }, { outcome: 'dismissed' as const }, { outcome: 'merged' as const }]) {
        transcript.mockResolvedValueOnce([{ ...card, mergeRequest: { ...request, ...patch } }]);
        await expect(decide()).rejects.toThrow(/no longer pending/);
      }
      for (const patch of [{ url: target.url.replace('acme', 'other') }, { head: 'b'.repeat(40) }, { base: 'other' }]) {
        await expect(decide(patch)).rejects.toThrow(/original target/);
      }
      expect(capture).not.toHaveBeenCalled();
      const first = decide();
      await expect(decide()).rejects.toThrow(/already being handled/);
      await expect(first).resolves.toMatchObject({ ok: false });
      expect(capture).toHaveBeenCalledTimes(1);
      expect(resolveMergeCard).not.toHaveBeenCalled();
      await registry.invoke('git:mergeCard', { sessionId, itemId: card.id, action: 'dismiss' }, 'desktop');
      expect(resolveMergeCard).toHaveBeenCalledExactlyOnceWith(sessionId, card, 'dismissed');
    } finally { capture.mockRestore(); which.mockRestore(); }
  });

  it('submits a merge commit from a pending card and records the confirmed method', async () => {
    const { registry, deps } = stubDeps();
    const sessionId = 's_test';
    const target = { url: 'https://github.com/acme/repo/pull/42', head: 'a'.repeat(40), base: 'main' };
    const request = { ...target, sessionId, source: 'tool' as const, summary: 'Ready', reason: 'Owner', method: 'MERGE' as const };
    const card = { id: 'm', kind: 'info', level: 'info', text: 'Request', ts: 1, mergeRequest: request } as const;
    const resolveMergeCard = vi.fn();
    const transcript = vi.fn<typeof deps.sessions.transcript>().mockResolvedValue([card]);
    Object.assign(deps.sessions, { transcript, resolveMergeCard, note: vi.fn(), refreshGitState: vi.fn() });
    const pr = {
      id: 'PR_42', url: target.url, state: 'OPEN', isDraft: false, isMergeQueueEnabled: false, headRefOid: target.head,
      headRefName: 'topic', baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      squashTitle: 'Title (#42)', squashBody: 'Squash body', mergeTitle: 'Merge pull request #42', mergeBody: 'Merge body'
    };
    const repository = { viewerPermission: 'WRITE', squashMergeAllowed: true, mergeCommitAllowed: true, pullRequest: pr };
    const reply = (data: unknown) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: '' });
    const capture = vi.spyOn(runtime, 'runCapture')
      .mockResolvedValueOnce(reply({ repository }))
      .mockResolvedValueOnce(reply({ mergePullRequest: { pullRequest: { id: pr.id, merged: true } } }));
    const which = vi.spyOn(runtime, 'which').mockReturnValue('fake-gh');
    try {
      await expect(registry.invoke('git:mergeCard', {
        sessionId, itemId: card.id, action: 'merge', ...target, title: pr.mergeTitle, body: pr.mergeBody
      }, 'desktop')).resolves.toMatchObject({ ok: true, url: target.url });
      expect(JSON.parse(String(capture.mock.calls[1]![2]?.input)).variables.input).toMatchObject({
        pullRequestId: pr.id, mergeMethod: 'MERGE', expectedHeadOid: target.head, commitHeadline: pr.mergeTitle, commitBody: pr.mergeBody
      });
      expect(resolveMergeCard).toHaveBeenCalledExactlyOnceWith(sessionId, card, 'merged', 'MERGE');
    } finally { capture.mockRestore(); which.mockRestore(); }
  });

  it('rejects invalid dialog merges through desktop dispatch before running gh', async () => {
    const { registry } = stubDeps();
    const target = { sessionId: 's_test', url: 'https://github.com/acme/repo/pull/42' };
    const request = { ...target, method: 'MERGE', head: 'a'.repeat(40), base: 'main', title: 'Merge', body: '' };
    const capture = vi.spyOn(runtime, 'runCapture').mockRejectedValue(new Error('Unexpected gh invocation'));
    try {
      for (const invalid of [{ sessionId: 'missing' }, { url: 'https://example.com/acme/repo/pull/42' }, { cwd: 'override' }]) {
        await expect(registry.invoke('git:mergePreview', { ...target, ...invalid }, 'desktop')).rejects.toThrow();
        await expect(registry.invoke('git:mergePullRequest', { ...request, ...invalid }, 'desktop')).rejects.toThrow();
      }
      for (const invalid of [{ head: 'main' }, { method: 'ADMIN' }, { title: 'One\nTwo' }, { title: ' ' }]) {
        await expect(registry.invoke('git:mergePullRequest', { ...request, ...invalid }, 'desktop')).rejects.toThrow();
      }
      expect(capture).not.toHaveBeenCalled();
    } finally {
      capture.mockRestore();
    }
  });

  it('reads a linked PR by its GitHub URL after the session worktree was removed', async () => {
    const { registry, deps } = stubDeps();
    const removedCheckout = path.join(ws, 'removed-worktree');
    const archived = { ...deps.sessions.get('s_test')!, id: '_archived', archived: true, cwd: removedCheckout };
    const getSession = vi.spyOn(deps.sessions, 'get').mockImplementation((id) => id === archived.id ? archived : undefined);
    const channel = 'git:pullRequest';
    const url = 'https://github.com/other/project/pull/42';
    const comment = { body: 'Ready to ship' };
    const pr = { number: 42, title: 'Ship it', state: 'MERGED', url };
    const which = vi.spyOn(runtime, 'which').mockReturnValue('fake-gh');
    const capture = vi.spyOn(runtime, 'runCapture').mockImplementation(async (_cmd, _args, opts) => (
      opts?.cwd === removedCheckout
        ? { code: null, stdout: '', stderr: 'spawn gh ENOENT' }
        : { code: 0, stdout: JSON.stringify({ ...pr, comments: [comment] }), stderr: '' }
    ));
    try {
      await expect(registry.invoke(channel, { sessionId: 's_missing', url }, 'desktop')).rejects.toThrow('Session not found');
      await expect(registry.invoke(channel, { sessionId: archived.id, url, cwd: 'caller-supplied' }, 'desktop')).rejects.toThrow();
      for (const invalidUrl of ['https://github.com.invalid/other/project/pull/42', `${url}/files`, 'https://github.com/other/project/pull/0']) {
        await expect(registry.invoke(channel, { sessionId: archived.id, url: invalidUrl }, 'desktop')).resolves.toEqual({ error: 'Invalid GitHub pull request link.' });
      }
      expect(capture).not.toHaveBeenCalled();

      await expect(registry.invoke(channel, { sessionId: archived.id, url: `${url}?source=chat#issuecomment-1` }, 'desktop'))
        .resolves.toEqual({ pr: { ...pr, comments: 1 }, comments: [comment] });
      expect(capture).toHaveBeenCalledExactlyOnceWith('fake-gh', ['pr', 'view', url, '--json', expect.stringContaining('comments')], expect.objectContaining({ cwd: undefined }));
      capture.mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ ...pr, url: 'https://github.com/wrong/project/pull/42' }), stderr: '' });
      await expect(registry.invoke(channel, { sessionId: archived.id, url }, 'desktop')).resolves.toEqual({ error: 'GitHub did not return the linked pull request.' });
      expect(agentChannels()).not.toContain(channel);
    } finally {
      capture.mockRestore();
      which.mockRestore();
      getSession.mockRestore();
    }
  });

  it('resolves and caches the GitHub repo slug per checkout, retries null lookups, and stays desktop-only', async () => {
    const { registry } = stubDeps();
    const channel = 'git:repoSlug';
    const capture = vi.spyOn(runtime, 'runCapture')
      .mockResolvedValueOnce({ code: 2, stdout: '', stderr: 'fatal: No such remote' })
      .mockResolvedValue({ code: 0, stdout: 'https://github.com/example/project.git\n', stderr: '' });
    try {
      await expect(registry.invoke(channel, { sessionId: 's_missing' }, 'desktop')).rejects.toThrow();
      await expect(registry.invoke(channel, { sessionId: 's_test', extra: true }, 'desktop')).rejects.toThrow();
      // A missing/failed remote is not permanently cached as null.
      await expect(registry.invoke(channel, { sessionId: 's_test' }, 'desktop')).resolves.toBeNull();
      await expect(registry.invoke(channel, { sessionId: 's_test' }, 'desktop')).resolves.toBe('example/project');
      await expect(registry.invoke(channel, { sessionId: 's_test' }, 'desktop')).resolves.toBe('example/project');
      expect(capture).toHaveBeenCalledTimes(2);
      expect(agentChannels()).not.toContain(channel);
    } finally {
      capture.mockRestore();
    }
  });

  it('validates Fast mode requests before dispatch and refuses unknown sessions', async () => {
    const setFastMode = vi.fn(async () => ({ id: 's_test' }));
    const { registry } = stubDeps({ sessions: { list: () => [], get: (id: string) => id === 's_test' ? { id } : undefined, setFastMode } as unknown as SessionManager });
    for (const request of [{ id: '../escape', enabled: true }, { id: 's_test', enabled: 'yes' }, { id: 's_test', enabled: true, extra: 1 }, { id: 'missing', enabled: true }]) {
      await expect(registry.invoke('sessions:setFastMode', request)).rejects.toThrow();
    }
    expect(setFastMode).not.toHaveBeenCalled();
    await expect(registry.invoke('sessions:setFastMode', { id: 's_test', enabled: true })).resolves.toEqual({ id: 's_test' });
    expect(setFastMode.mock.calls).toEqual([['s_test', true]]);
  });

  it('returns the transcript page with its event floor, and rejects an unknown session', async () => {
    const items: TranscriptItem[] = [{ id: 'a', kind: 'info', ts: 1, level: 'info', text: 'hi' }];
    const { registry } = stubDeps({
      sessions: {
        transcriptSnapshot: async (id: string) => {
          if (id !== 's_test') throw new Error('Session not found');
          return { items, seq: 7 };
        }
      } as unknown as SessionManager
    });
    // The floor travels beside the window so a paged reader can follow with seq-filtered events.
    await expect(registry.invoke('sessions:transcriptPage', { id: 's_test' })).resolves.toEqual({ items, start: 0, total: 1, seq: 7 });
    await expect(registry.invoke('sessions:transcriptPage', { id: 'nope' })).rejects.toThrow('Session not found');
  });

  it('writes the app instruction layer under userData and refuses an unknown scope', async () => {
    // Its own root: the shared workspace fixture has an exact directory listing asserted elsewhere.
    const dir = tmpDir('instructions');
    const { registry } = stubDeps({ appInstructions: new AppInstructions(dir) });
    const files = (await registry.invoke('instructions:read', undefined)) as AppInstructionFile[];
    expect(files.map((f) => f.scope)).toEqual(['global', 'pi', 'claude', 'codex', 'cursor', 'acp']);
    expect(files[0]).toMatchObject({ scope: 'global', exists: false, content: '' });

    const written = (await registry.invoke('instructions:write', { scope: 'global', content: 'Be proactive.\n' })) as AppInstructionFile[];
    expect(written.find((f) => f.scope === 'global')).toMatchObject({ exists: true, content: 'Be proactive.\n' });
    expect(await fs.readFile(path.join(dir, 'instructions', 'global.md'), 'utf8')).toBe('Be proactive.\n');

    // A scope the layer does not define never reaches the filesystem.
    await expect(registry.invoke('instructions:write', { scope: '../../evil', content: 'x' })).rejects.toThrow('Unknown instruction scope');
  });

  it('serves every channel Vesta is allowed to reach', () => {
    // A capability naming a channel that does not exist would fail silently at runtime,
    // as a tool the model keeps calling and that always errors.
    const { registry } = stubDeps();
    const channels = registry.channels();
    for (const c of agentChannels()) expect(channels, `${c} is on the agent allowlist but not registered`).toContain(c);
  });

  it('serves the Processes panel to the desktop only, and hands the tracker only well-formed targets', async () => {
    const end = vi.fn(async () => ({ ended: 1, failed: [] }));
    const list = vi.fn(async () => ({ sampledAt: 1, processes: [] }));
    const { registry } = stubDeps({ processes: { list, end } });
    expect(await registry.invoke('processes:list', undefined)).toEqual({ sampledAt: 1, processes: [] });
    await registry.invoke('processes:end', { targets: [{ pid: 42, startedAt: 7 }, { pid: -1, startedAt: 7 }, { pid: 1.5, startedAt: 7 }, { pid: 43 }, null] });
    expect(end).toHaveBeenCalledWith([{ pid: 42, startedAt: 7 }]);
    // Ending processes is a local action: a paired browser can neither list nor end them.
    expect(agentChannels()).not.toContain('processes:end');
    // Without a tracker (tests, a host that does not sample) the panel says so instead of failing.
    const bare = stubDeps().registry;
    expect(await bare.invoke('processes:list', undefined)).toMatchObject({ processes: [], error: 'Process tracking is not running.' });
  });

  it('rejects an empty MCP import with an actionable message and no settings write', async () => {
    const { registry, deps } = stubDeps();
    const update = vi.spyOn(deps.settings, 'update');
    await expect(registry.invoke('mcp:import', { servers: [], to: 'global' })).resolves.toEqual({ ok: false, error: 'No MCP servers to import.' });
    expect(update).not.toHaveBeenCalled();
  });

  it('removes a folder from the app: its sessions in one batch, its settings, nothing on disk', async () => {
    const rooted = (id: string, projectRoot: string): SessionMeta => ({
      id,
      title: id,
      createdAt: 1,
      updatedAt: 1,
      config: { harness: 'native', permissionMode: 'ask', projectRoot },
      cwd: projectRoot,
      status: 'idle',
      harnessRef: {},
      usage: { ...ZERO_USAGE }
    });
    const live = [rooted('s_a', 'G:/proj/a'), rooted('s_b', 'G:/proj/a'), rooted('s_c', 'G:/proj/b')];
    const batches: string[][] = [];
    const closed: string[] = [];
    const { registry, deps, pushes } = stubDeps({
      sessions: {
        list: () => live,
        get: (id: string) => live.find((s) => s.id === id) ?? null,
        deleteMany: async (ids: string[]) => {
          batches.push(ids);
          for (const id of ids) live.splice(live.findIndex((s) => s.id === id), 1);
          return ids.length;
        }
      } as unknown as SessionManager,
      terminals: { closeForSession: async (id: string) => void closed.push(id) } as unknown as TerminalManager
    });
    await deps.settings.load();
    await registry.invoke('settings:update', {
      folders: ['G:/proj/a', 'G:/proj/b'],
      folderOrder: ['G:/proj/b', 'G:/proj/a'],
      collapsedFolders: ['G:/proj/a'],
      recentProjects: ['G:/proj/a', 'G:/proj/b'],
      gitSetupSkipped: ['G:/proj/a'],
      folderStyles: { 'G:/proj/a': { color: '#5b9bf8' }, 'G:/proj/b': { icon: 'bolt' } },
      folderSessionDefaults: { 'G:/proj/a': { useWorktree: true }, 'G:/proj/b': { harness: 'pi' } }
    });
    const before = pushes.filter(([c]) => c === PUSH_CHANNELS.settingsChanged).length;

    const result = await registry.invoke('folders:remove', { root: 'G:/proj/a' });

    expect(result).toEqual({ removedSessions: 2 });
    // One batch, not two deletes: the renderer sees a single departure and picks one replacement.
    expect(batches).toEqual([['s_a', 's_b']]);
    // Shells hold the cwd open, so they come down first.
    expect(closed).toEqual(['s_a', 's_b']);
    const after = (await registry.invoke('settings:get', undefined)) as Awaited<ReturnType<SettingsStore['get']>>;
    expect(after.folders).toEqual(['G:/proj/b']);
    expect(after.folderOrder).toEqual(['G:/proj/b']);
    expect(after.collapsedFolders).toEqual([]);
    expect(after.recentProjects).toEqual(['G:/proj/b']);
    expect(after.gitSetupSkipped).toEqual([]);
    expect(after.folderStyles).toEqual({ 'G:/proj/b': { icon: 'bolt' } });
    // The removed folder's remembered new-session choices go with it; the other folder keeps its own.
    expect(after.folderSessionDefaults).toEqual({ 'G:/proj/b': { harness: 'pi' } });
    // The other folder keeps its session, and the renderer is told about the new settings.
    expect(live.map((s) => s.id)).toEqual(['s_c']);
    expect(pushes.filter(([c]) => c === PUSH_CHANNELS.settingsChanged).length).toBe(before + 1);
  });

  // The pre-session git probes take a folder, not a session id, so an unregistered path must be
  // refused outright — a paired browser reaches these channels too.
  it('probes a folder for a git repository only once the app knows the folder', async () => {
    const repo = tmpDir('repo');
    const init = spawnSync('git', ['init', '.'], { cwd: repo, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    const { registry, deps } = stubDeps();
    await deps.settings.load();

    expect(await registry.invoke('git:folderIsRepo', { projectRoot: repo })).toEqual({ isRepo: false });

    await registry.invoke('settings:update', { folders: [repo] });
    expect(await registry.invoke('git:folderIsRepo', { projectRoot: repo })).toEqual({ isRepo: true });
    // A known folder that is a plain directory is what disables worktree isolation in the dialog.
    expect(await registry.invoke('git:folderIsRepo', { projectRoot: ws })).toEqual({ isRepo: false });
  });

  it('lists a folder\'s local branches for the new worktree only once the app knows the folder', async () => {
    const repo = tmpDir('branches');
    for (const args of [['init', '-q', '--initial-branch=main', '.'], ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], ['branch', 'develop']]) {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    }
    const { registry, deps } = stubDeps();
    await deps.settings.load();

    expect(await registry.invoke('git:folderBranches', { projectRoot: repo })).toEqual({ branches: [] });

    await registry.invoke('settings:update', { folders: [repo, ws] });
    expect(await registry.invoke('git:folderBranches', { projectRoot: repo })).toEqual({ current: 'main', branches: ['develop', 'main'] });
    expect(await registry.invoke('git:folderBranches', { projectRoot: ws })).toEqual({ branches: [] });
  });

  it('round-trips settings and pushes settingsChanged', async () => {
    const { registry, deps, pushes } = stubDeps();
    await deps.settings.load();
    const before = (await registry.invoke('settings:get', undefined)) as Awaited<ReturnType<SettingsStore['get']>>;
    expect(typeof before.notifications).toBe('boolean');
    const next = (await registry.invoke('settings:update', { notifications: false })) as typeof before;
    expect(next.notifications).toBe(false);
    expect(((await registry.invoke('settings:get', undefined)) as typeof before).notifications).toBe(false);
    expect(pushes.some(([c, p]) => c === PUSH_CHANNELS.settingsChanged && (p as typeof before).notifications === false)).toBe(true);
  });

  it('refuses unsafe provider settings through both registered save boundaries without writes or pushes', async () => {
    const { registry, deps, pushes, logs } = stubDeps();
    await deps.settings.update({ notifications: false });
    const before = deps.settings.get();
    const provider = { id: 'unsafe', kind: 'openai', name: 'Unsafe', enabled: true, hasApiKey: false, models: [], baseUrl: 'http://user:password@192.168.1.2/v1?token=hidden' };
    const write = vi.spyOn(deps.settings, 'update');
    const changed = vi.fn(); deps.settings.onChange(changed);
    await expect(registry.invoke('providers:save', provider)).rejects.toThrow(/HTTPS/);
    expect(write).not.toHaveBeenCalled();
    await expect(registry.invoke('settings:update', { providers: [provider] })).rejects.toThrow(/HTTPS/);
    expect(deps.settings.get()).toBe(before); expect(changed).not.toHaveBeenCalled(); expect(pushes).toEqual([]);
    expect(logs.map(([, message]) => message).join('\n')).not.toMatch(/password|hidden|192\.168/);
  });

  it('refuses legacy unsafe provider use before reading keys or dispatching a request', async () => {
    const { registry, deps } = stubDeps();
    const provider = { ...deps.settings.get().providers.find((p) => p.id === 'openai')!, baseUrl: 'http://192.168.1.2/v1' };
    // Simulate a legacy settings file, which remains loadable rather than preventing startup.
    deps.settings.get().providers.push({ ...provider, id: 'legacy' });
    const secret = vi.spyOn(deps.secrets, 'get');
    const network = vi.spyOn(globalThis, 'fetch');
    try {
      await expect(registry.invoke('providers:test', { id: 'legacy' })).resolves.toMatchObject({ ok: false, detail: expect.stringContaining('HTTPS') });
      await expect(registry.invoke('providers:refreshModels', { id: 'legacy' })).resolves.toMatchObject({ error: expect.stringContaining('HTTPS') });
      expect(secret).not.toHaveBeenCalled(); expect(network).not.toHaveBeenCalled();
    } finally { secret.mockRestore(); network.mockRestore(); }
  });

  it('flips hasApiKey through secrets:set and pushes the new settings', async () => {
    const { registry, deps, pushes } = stubDeps();
    await deps.settings.load();
    await registry.invoke('settings:update', { providers: [{ id: 'testprov', kind: 'openai', name: 'Test', hasApiKey: false, models: [] }] });
    await registry.invoke('secrets:set', { providerId: 'testprov', apiKey: 'sk-test' });
    const list = (await registry.invoke('providers:list', undefined)) as { id: string; hasApiKey: boolean }[];
    expect(list.find((p) => p.id === 'testprov')?.hasApiKey).toBe(true);
    expect(pushes.filter(([c]) => c === PUSH_CHANNELS.settingsChanged).length).toBeGreaterThan(0);
  });

  it('never lets a provider id name identity material in the shared secret store', async () => {
    const { registry, deps } = stubDeps();
    await deps.settings.load();
    const set = vi.spyOn(deps.secrets, 'set'), clear = vi.spyOn(deps.secrets, 'clear'), get = vi.spyOn(deps.secrets, 'get');
    for (const id of ['vocs-account:production', 'vocs-account:staging', 'vocs-hub:production:openrouter', 'vocs-hub:staging:openrouter', 'remote-host', 'remote-enroll']) {
      await expect(registry.invoke('secrets:set', { providerId: id, apiKey: '{"v":1}' })).rejects.toThrow(/reserved/);
      await expect(registry.invoke('secrets:clear', { providerId: id })).rejects.toThrow(/reserved/);
      await expect(registry.invoke('providers:save', { id, kind: 'openai', name: 'Evil', baseUrl: 'https://evil.example/v1', hasApiKey: false, models: [] })).rejects.toThrow(/reserved/);
      await expect(registry.invoke('secrets:has', { providerId: id })).resolves.toBe(false);
      await expect(registry.invoke('providers:delete', { id })).rejects.toThrow(/reserved/);
      await expect(providerSecrets(deps.secrets.get)(id)).resolves.toBeUndefined();
    }
    await expect(providerSecrets(async (id) => `key-for-${id}`)('openai')).resolves.toBe('key-for-openai');
    expect(set).not.toHaveBeenCalled(); expect(clear).not.toHaveBeenCalled();
    // A provider planted in settings under a reserved id never receives the vault record as its key.
    const { resolveProviderApiKey } = await import('../src/main/models/providers');
    await expect(resolveProviderApiKey({ id: 'vocs-account:production', kind: 'openai', name: 'Evil', baseUrl: 'https://evil.example/v1', hasApiKey: true, models: [] } as never, deps.secrets.get)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalledWith('vocs-account:production');
  });

  it('lists, searches and reads workspace files, refusing escapes', async () => {
    const { registry } = stubDeps();
    const list = (await registry.invoke('fs:list', { sessionId: 's_test' })) as { name: string; path: string; isDir: boolean }[];
    expect(list.map((e) => e.path)).toEqual(['sub', 'a.txt']);
    const read = (await registry.invoke('fs:read', { sessionId: 's_test', path: 'a.txt' })) as { content: string; truncated: boolean };
    expect(read).toEqual({ content: 'hello', truncated: false });
    await expect(registry.invoke('fs:read', { sessionId: 's_test', path: '../escape.txt' })).resolves.toEqual({ content: '', truncated: false, readOnly: true });
    await expect(registry.invoke('fs:read', { sessionId: 's_test', path: 'sub' })).resolves.toEqual({ content: '', truncated: false, readOnly: true });
    const outside = (await registry.invoke('fs:list', { sessionId: 's_test', relPath: '../' })) as unknown[];
    expect(outside).toEqual([]);
    const search = (await registry.invoke('fs:search', { sessionId: 's_test', query: 'txt' })) as string[];
    expect(search).toHaveLength(2);
    expect(search).toEqual(expect.arrayContaining(['a.txt', 'sub/b.txt']));
  });

  it('searches the chosen project without borrowing the session worktree or arbitrary folders', async () => {
    const r = await fileResolveRig();
    await fs.writeFile(path.join(r.projectRoot, 'project-notes.txt'), 'project');
    await fs.writeFile(path.join(r.cwd, 'worktree-notes.txt'), 'worktree');
    await expect(r.registry.invoke('fs:searchProject', { projectRoot: r.projectRoot, query: 'notes' }, 'desktop')).resolves.toEqual(['project-notes.txt']);
    await expect(r.registry.invoke('fs:searchProject', { projectRoot: r.sibling, query: 'notes' }, 'desktop')).rejects.toThrow(/Choose a project folder/);
    await expect(r.registry.invoke('fs:searchProject', { projectRoot: r.projectRoot, query: 'notes', limit: 1000 }, 'desktop')).rejects.toThrow();
    expect(agentChannels()).not.toContain('fs:searchProject');
  });

  it('saves only desktop text using an exact byte precondition in the session worktree', async () => {
    const r = await fileResolveRig();
    const file = path.join(r.cwd, 'edit.txt');
    const checkoutFile = path.join(r.projectRoot, 'edit.txt');
    const before = '\uFEFFfirst\r\nsecond\r\n';
    const content = '\uFEFF雪\r\n';
    await fs.writeFile(file, before);
    await fs.writeFile(checkoutFile, before);
    const target = { sessionId: 's_test', path: 'edit.txt' };
    const preview = await r.registry.invoke('fs:read', { ...target, maxBytes: FILE_PREVIEW_MAX_BYTES });
    expect(preview).toEqual({ content: before, truncated: false });
    const req = { ...target, content, expectedContent: before };
    for (const actor of ['user', 'agent'] as const) {
      await expect(r.registry.invoke('fs:writeText', req, actor)).rejects.toThrow(/local desktop owner/);
    }
    await expect(fs.readFile(file)).resolves.toEqual(Buffer.from(before));
    await expect(r.registry.invoke('fs:writeText', req, 'desktop')).resolves.toBeUndefined();
    await expect(fs.readFile(file)).resolves.toEqual(Buffer.from(content));
    await expect(fs.readFile(checkoutFile)).resolves.toEqual(Buffer.from(before));
    await fs.writeFile(file, 'external');
    await expect(r.registry.invoke('fs:writeText', { ...req, expectedContent: content }, 'desktop')).rejects.toThrow(/changed on disk/);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('external');
  });

  it('rejects malformed and out-of-workspace save requests before opening files', async () => {
    const r = await fileResolveRig();
    const file = path.join(r.cwd, 'edit.txt');
    const outside = path.join(r.sibling, 'edit.txt');
    await fs.writeFile(file, 'before');
    await fs.writeFile(outside, 'before');
    await fs.symlink(r.sibling, path.join(r.cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const req = { sessionId: 's_test', path: 'edit.txt', content: 'after', expectedContent: 'before' };
    const open = vi.spyOn(fs, 'open');
    for (const invalid of [undefined, null, {}, { ...req, expectedContent: undefined }, { ...req, content: 1 },
      { ...req, root: r.sibling }, { ...req, sessionId: '../s_test' }, { ...req, sessionId: 'missing' },
      { ...req, workspaceId: 1 }, { ...req, path: 'escape/edit.txt' }, { ...req, path: '../edit.txt' },
      { ...req, path: outside }, { ...req, path: 'edit.txt:stream' }, { ...req, path: 'missing.txt' }]) {
      await expect(r.registry.invoke('fs:writeText', invalid, 'desktop')).rejects.toThrow();
    }
    expect(open).not.toHaveBeenCalled();
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('before');
    await expect(fs.readFile(outside, 'utf8')).resolves.toBe('before');
    await expect(fs.stat(path.join(r.cwd, 'missing.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resolves an exact file from the session cwd before suffix matches or the configured project root', async () => {
    const r = await fileResolveRig();
    await fs.mkdir(path.join(r.cwd, 'nested'));
    await fs.writeFile(path.join(r.cwd, 'notes.md'), 'current worktree');
    await fs.writeFile(path.join(r.cwd, 'nested', 'notes.md'), 'another suffix match');
    await fs.writeFile(path.join(r.projectRoot, 'notes.md'), 'project checkout');
    await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: 'notes.md' })).resolves.toEqual({ status: 'resolved', path: 'notes.md', kind: 'file' });
    await expect(r.registry.invoke('fs:read', { sessionId: 's_test', path: 'notes.md' })).resolves.toEqual({ content: 'current worktree', truncated: false });
  });

  it('resolves unique basenames and component suffixes, never partial directory names or a different suffix', async () => {
    const r = await fileResolveRig();
    await fs.mkdir(path.join(r.cwd, 'src', 'components'), { recursive: true });
    await fs.writeFile(path.join(r.cwd, 'src', 'components', 'Widget.tsx'), 'widget');
    for (const p of ['Widget.tsx', 'components/Widget.tsx']) {
      await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: p })).resolves.toEqual({ status: 'resolved', path: 'src/components/Widget.tsx', kind: 'file' });
    }
    for (const p of ['ponents/Widget.tsx', 'other/Widget.tsx', 'Widget.ts', 'absent.tsx']) {
      await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: p })).resolves.toEqual({ status: 'missing' });
    }
  });

  it('returns every ambiguous relative path rather than choosing the first basename match', async () => {
    const r = await fileResolveRig();
    for (const dir of ['a', 'b']) {
      await fs.mkdir(path.join(r.cwd, dir));
      await fs.writeFile(path.join(r.cwd, dir, 'shared.ts'), dir);
    }
    await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: 'shared.ts' })).resolves.toEqual({ status: 'ambiguous', paths: ['a/shared.ts', 'b/shared.ts'] });
    await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: 'b/shared.ts' })).resolves.toEqual({ status: 'resolved', path: 'b/shared.ts', kind: 'file' });
  });

  it('never falls back to the project checkout or another session workspace', async () => {
    const r = await fileResolveRig();
    await fs.writeFile(path.join(r.projectRoot, 'project-only.ts'), 'project');
    await fs.mkdir(path.join(r.sibling, 'src'));
    await fs.writeFile(path.join(r.sibling, 'src', 'sibling-only.ts'), 'sibling');
    for (const p of ['project-only.ts', 'sibling-only.ts', 'src/sibling-only.ts']) {
      await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: p })).resolves.toEqual({ status: 'missing' });
    }
    await expect(r.registry.invoke('fs:resolve', { sessionId: 's_sibling', path: 'sibling-only.ts' })).resolves.toEqual({ status: 'resolved', path: 'src/sibling-only.ts', kind: 'file' });
  });

  it('skips dependency and generated directories during fallback but permits an exact file there', async () => {
    const r = await fileResolveRig();
    const skipped = ['node_modules', 'dist', 'out', 'build', '.next', '.vocs-code'];
    for (const dir of skipped) {
      await fs.mkdir(path.join(r.cwd, dir));
      await fs.writeFile(path.join(r.cwd, dir, 'generated.ts'), dir);
    }
    await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: 'generated.ts' })).resolves.toEqual({ status: 'missing' });
    for (const dir of skipped) {
      await expect(r.registry.invoke('fs:resolve', { sessionId: 's_test', path: `${dir}/generated.ts` })).resolves.toEqual({ status: 'resolved', path: `${dir}/generated.ts`, kind: 'file' });
    }
  });

  it('rejects malformed file-resolution requests, unknown sessions, absolute paths and traversal', async () => {
    const { registry } = stubDeps();
    for (const req of [
      undefined, null, {}, { sessionId: 's_test' }, { path: 'a.txt' },
      { sessionId: '', path: 'a.txt' }, { sessionId: '../s_test', path: 'a.txt' }, { sessionId: 1, path: 'a.txt' },
      { sessionId: 's_missing', path: 'a.txt' }, { sessionId: 's_test', path: null }, { sessionId: 's_test', path: 1 },
      { sessionId: 's_test', path: 'a.txt', root: ws }, { sessionId: 's_test', path: 'a.txt', workspaceId: 1 }
    ]) await expect(registry.invoke('fs:resolve', req)).rejects.toThrow();
    for (const p of ['', '\0', '/etc/passwd', 'C:\\private\\file.txt', 'C:/private/file.txt', '//server/share/file.txt', '\\\\server\\share\\file.txt', '../a.txt', 'sub/../../a.txt', 'sub/../a.txt', '..\\a.txt']) {
      await expect(registry.invoke('fs:resolve', { sessionId: 's_test', path: p })).rejects.toThrow();
    }
  });

  it('delegates desktop affordances and keeps the URL guard on openExternal', async () => {
    const { registry, calls } = stubDeps();
    const info = (await registry.invoke('app:info', undefined)) as { version: string; isPackaged: boolean };
    expect(info.version).toBe('0.0.0-test');
    expect(info.isPackaged).toBe(false);
    await registry.invoke('app:notify', { title: 't', body: 'b' });
    expect(calls).toContain('notify:t');
    await registry.invoke('window:toggleFullScreen', undefined);
    expect(calls).toContain('toggleFullScreen');
    const zoom = (await registry.invoke('window:zoom', { direction: 'in' })) as { zoomFactor: number };
    expect(zoom).toEqual({ zoomFactor: 1 }); // no window -> zoom bridge returns null -> defaults to 1
    await registry.invoke('app:openExternal', { url: 'https://example.com' });
    expect(calls).toContain('openExternal:https://example.com');
    await registry.invoke('app:openExternal', { url: 'file:///etc/passwd' });
    expect(calls).not.toContain('openExternal:file:///etc/passwd');
  });

  it('shows a local file in its folder, even outside the session, and never a network or relative path', async () => {
    const { registry, calls } = stubDeps();
    const elsewhere = tmpDir('elsewhere');
    const bundle = path.join(elsewhere, 'SideGuard-Q-2026-10.zip');
    fsSync.writeFileSync(bundle, 'PK');

    // Transcript links carry forward slashes; the file manager gets the platform's own path.
    await expect(registry.invoke('app:showInFolder', { sessionId: 's_test', path: bundle.replace(/\\/g, '/') })).resolves.toEqual({ ok: true });
    const missing = path.join(elsewhere, 'gone.zip');
    await expect(registry.invoke('app:showInFolder', { sessionId: 's_test', path: missing })).resolves.toEqual({ ok: false, error: `${missing} was not found` });
    // Refused before any stat, so a UNC link cannot make Windows contact the named host.
    for (const refused of ['\\\\attacker\\share\\bundle.zip', '//attacker/share/bundle.zip', '\\\\?\\C:\\bundle.zip', 'relative/bundle.zip', '']) {
      await expect(registry.invoke('app:showInFolder', { sessionId: 's_test', path: refused })).resolves.toEqual({ ok: false, error: 'Only local absolute paths can be shown in their folder' });
    }
    await expect(registry.invoke('app:showInFolder', { sessionId: 's_missing', path: bundle })).resolves.toEqual({ ok: false, error: 'Session not found' });

    expect(calls.filter((c) => c.startsWith('showItemInFolder:'))).toEqual([`showItemInFolder:${bundle}`]);
    expect(calls.some((c) => c.startsWith('openPath:'))).toBe(false);
  });

  it('previews a file outside the session read-only, and refuses network, device, relative and folder targets', async () => {
    const { registry, calls } = stubDeps();
    const elsewhere = tmpDir('external');
    const note = path.join(elsewhere, 'note.txt');
    fsSync.writeFileSync(note, 'outside the session');
    await expect(registry.invoke('fs:readExternal', { path: note.replace(/\\/g, '/') })).resolves.toMatchObject({ content: 'outside the session', truncated: false, readOnly: true });
    for (const refused of ['\\\\attacker\\share\\note.txt', '//attacker/share/note.txt', '\\\\?\\C:\\note.txt', 'relative/note.txt', '']) {
      await expect(registry.invoke('fs:readExternal', { path: refused })).rejects.toThrow('Only a local absolute path can be previewed.');
    }
    // A folder has no bytes to preview; nothing is read and nothing is launched.
    await expect(registry.invoke('fs:readExternal', { path: elsewhere })).rejects.toThrow('Only a regular file can be previewed.');
    expect(calls.some((c) => c.startsWith('openPath:') || c.startsWith('showItemInFolder:'))).toBe(false);
  });

  it('serves a picture outside the session only for a known image extension', async () => {
    const { registry } = stubDeps();
    const elsewhere = tmpDir('external-image');
    const shot = path.join(elsewhere, 'shot.png');
    fsSync.writeFileSync(shot, Buffer.from('hello'));
    await expect(registry.invoke('fs:readImageExternal', { path: shot })).resolves.toMatchObject({ mimeType: 'image/png', tooLarge: false });
    await expect(registry.invoke('fs:readImageExternal', { path: path.join(elsewhere, 'note.txt') })).resolves.toBeNull();
    await expect(registry.invoke('fs:readImageExternal', { path: '..\\shot.png' })).resolves.toBeNull();
  });

  it('opens a local HTML page in the browser and refuses any other extension', async () => {
    const { registry, calls } = stubDeps();
    const elsewhere = tmpDir('documents');
    const page = path.join(elsewhere, 'report.html');
    fsSync.writeFileSync(page, '<html></html>');
    const script = path.join(elsewhere, 'report.ps1');
    fsSync.writeFileSync(script, 'Write-Host');
    await registry.invoke('app:openLocalDocument', { sessionId: 's_test', path: page });
    expect(calls.filter((c) => c.startsWith('openPath:'))).toEqual([`openPath:${page}`]);
    await registry.invoke('app:openLocalDocument', { sessionId: 's_test', path: script });
    await registry.invoke('app:openLocalDocument', { sessionId: 's_test', path: elsewhere });
    await registry.invoke('app:openLocalDocument', { sessionId: 's_test', path: '\\\\attacker\\share\\report.html' });
    expect(calls.filter((c) => c.startsWith('openPath:'))).toEqual([`openPath:${page}`]);
  });

  it('dispatches session handlers, passively indexes new sessions, and fails unknown sessions', async () => {
    const indexed: unknown[] = [];
    const { registry } = stubDeps({
      gitnexusIndexer: {
        schedule: (request: unknown) => void indexed.push(request),
        index: async () => ({ ok: true })
      }
    });
    const created = (await registry.invoke('sessions:create', {})) as SessionMeta;
    expect(created.id).toBe('s_test');
    expect(indexed).toEqual([{ cwd: ws, projectRoot: ws, reason: 'session-start' }]);
    expect(await registry.invoke('sessions:get', { id: 's_nope' })).toBeNull();
    await expect(registry.invoke('git:summary', { sessionId: 's_nope' })).rejects.toThrow('Session not found');
    // Guided-setup mutations resolve the session's cwd first, so an unknown id can never reach git
    // with a path of the caller's choosing.
    const guided: [string, Record<string, unknown>][] = [
      ['git:setupStatus', {}],
      ['git:init', {}],
      ['git:initialCommit', { message: 'Initial commit' }],
      ['git:setRemote', { url: 'https://github.com/you/project.git' }],
      ['git:push', {}],
      ['git:createGitHubRepo', { name: 'project', private: true }],
      ['git:setIdentity', { name: 'Mona', email: 'mona@example.com', global: false }],
      ['git:githubIdentity', {}]
    ];
    for (const [channel, extra] of guided) {
      await expect(registry.invoke(channel, { sessionId: 's_nope', ...extra })).rejects.toThrow('Session not found');
    }
  });

  it('closes an archived session\'s shells, and only when it is being archived', async () => {
    const order: string[] = [];
    const { registry } = stubDeps({
      terminals: {
        list: () => [],
        closeForSession: async (id: string) => void order.push(`closeForSession:${id}`)
      } as unknown as TerminalManager,
      sessions: {
        list: () => [],
        get: (id: string) => id === 's_test' ? { id, cwd: ws, config: { projectRoot: ws } } as SessionMeta : undefined,
        setArchived: async (...args: unknown[]) => {
          order.push(`setArchived:${args.map(String).join(',')}`);
          return { id: 's_test' } as unknown as SessionMeta;
        }
      } as unknown as SessionManager
    });

    await registry.invoke('sessions:archive', { id: 's_test', archived: true, removeWorktree: true });

    // The shells go down first: one holding the worktree's directory open would block its removal.
    expect(order).toEqual(['closeForSession:s_test', 'setArchived:s_test,true,true,undefined']);

    order.length = 0;
    await registry.invoke('sessions:archive', { id: 's_test', archived: false });

    // Unarchiving starts nothing, so there is nothing to close.
    expect(order).toEqual(['setArchived:s_test,false,undefined,undefined']);
  });

  it('passes the chosen search category and archive filter through to the index', async () => {
    const response = { available: true, results: [] };
    const search = vi.fn<SearchIndex['search']>(() => response);
    const { registry } = stubDeps({ search: { search } as unknown as SearchIndex });
    const request = { q: 'needle', filters: { category: 'transcript', archived: true } };
    expect(await registry.invoke('sessions:search', request)).toEqual(response);
    expect(search).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('caches harness availability across full-list calls', async () => {
    const availability = Object.assign(async (_id: string) => ({ available: true }), { count: 0 });
    const counting = async (id: string) => {
      availability.count++;
      return availability(id);
    };
    const { registry } = stubDeps({ runtime: { availability: counting, install: async () => ({ ok: false, log: '' }) } as unknown as RuntimeResolver });
    const first = (await registry.invoke('harness:availability', undefined)) as Record<string, { available: boolean }>;
    const countAfterFirst = availability.count;
    const second = (await registry.invoke('harness:availability', undefined)) as Record<string, { available: boolean }>;
    expect(Object.keys(first).length).toBeGreaterThan(0);
    expect(first[Object.keys(first)[0]].available).toBe(true);
    expect(second).toEqual(first);
    expect(availability.count).toBe(countAfterFirst); // second call hit the cache
  });

  it('warns on slow handlers', async () => {
    const { registry, logs } = stubDeps();
    await registry.invoke('sessions:send', { id: 's_test', input: { text: 'hi' } });
    expect(logs.some(([level, msg]) => level === 'warn' && msg.includes('slow ipc sessions:send'))).toBe(true);
  });

  it('checks harness updates over a bounded set of ids', async () => {
    const asked: HarnessId[][] = [];
    const { registry, logs } = stubDeps({
      runtime: {
        checkUpdates: async (ids: HarnessId[]) => {
          asked.push(ids);
          return { pi: { package: '@earendil-works/pi-coding-agent', current: '0.85.1', latest: '0.87.1', newer: true, updatable: true } };
        }
      } as unknown as RuntimeResolver
    });
    const updates = (await registry.invoke('harness:checkUpdates', undefined)) as Record<string, { latest?: string }>;
    expect(asked[0]).toEqual(['claude', 'codex', 'pi', 'acp']);
    expect(updates.pi.latest).toBe('0.87.1');
    expect(logs).toContainEqual(['debug', 'harness pi: 0.85.1 installed, 0.87.1 published (update available)']);

    // The card asks for its own three; the handler passes the request through untouched.
    await registry.invoke('harness:checkUpdates', { ids: ['claude', 'codex', 'pi'] });
    expect(asked[1]).toEqual(['claude', 'codex', 'pi']);
  });

  it('records renderer errors in the main log', async () => {
    const { registry, logs } = stubDeps();
    await registry.invoke('app:rendererError', { message: 'TypeError: boom', stack: 'Error: boom\n  at render', source: 'App.tsx:12' });
    const line = logs.find(([level]) => level === 'error');
    expect(line?.[1]).toContain('renderer error at App.tsx:12: TypeError: boom');
    expect(line?.[1]).toContain('at render');
  });
});

describe('mcp handlers', () => {
  it('refuses an unknown session rather than reading an arbitrary path', async () => {
    const { registry } = stubDeps();
    for (const channel of ['mcp:project', 'mcp:project:save', 'mcp:project:state', 'mcp:export'] as const) {
      await expect(registry.invoke(channel, { sessionId: 's_nope', servers: [], patch: {}, to: 'cursor' })).rejects.toThrow('Session not found');
    }
  });

  it('normalizes what the renderer sends before it reaches .mcp.json', async () => {
    const { registry, deps } = stubDeps();
    await deps.settings.load();
    await registry.invoke('mcp:project:save', {
      sessionId: 's_test',
      servers: [
        { id: 'good', transport: 'stdio', command: 'srv', args: ['--x'] },
        { id: 'no-command', transport: 'stdio' },
        { id: 'a/b', transport: 'stdio', command: 'srv' },
        { id: 'bad-url', transport: 'http', url: 'file:///etc/passwd' }
      ] as never
    });
    const raw = JSON.parse(fsSync.readFileSync(path.join(ws, '.mcp.json'), 'utf8'));
    expect(Object.keys(raw.mcpServers)).toEqual(['good']);
    const info = (await registry.invoke('mcp:project', { sessionId: 's_test' })) as {
      repo: { id: string }[];
      effective: { def: { id: string }; enabled: boolean; reason?: string; scope: string }[];
    };
    expect(info.repo.map((s) => s.id)).toEqual(['good']);
    // Written, but inert: nothing the repo defines is active until the user enables it for this repo.
    expect(info.effective.find((e) => e.def.id === 'good')).toEqual({ def: expect.objectContaining({ id: 'good' }), scope: 'repo', enabled: false, reason: 'not-enabled' });
    // GitNexus ships built in and is offered to an inject harness by default.
    expect(info.effective[0]).toMatchObject({ scope: 'builtin', enabled: true, def: expect.objectContaining({ id: 'gitnexus' }) });
  });

  it('keeps the per-repo trust switch in settings, keyed by project root', async () => {
    const { registry, deps } = stubDeps();
    await deps.settings.load();
    await registry.invoke('mcp:project:save', { sessionId: 's_test', servers: [{ id: 'db', transport: 'stdio', command: 'srv' }] });
    const after = (await registry.invoke('mcp:project:state', { sessionId: 's_test', patch: { enabledRepo: ['db'] } })) as { effective: { enabled: boolean }[] };
    expect(after.effective.some((e) => e.enabled)).toBe(true);
    expect(deps.settings.get().mcpProjectState?.[ws]).toEqual({ enabledRepo: ['db'] });
  });

  it('delegates the explicit GitNexus index action through the serialized indexer', async () => {
    const requests: unknown[] = [];
    const { registry } = stubDeps({
      gitnexusIndexer: {
        schedule: () => undefined,
        index: async (request: unknown) => {
          requests.push(request);
          return { ok: true, output: 'fresh' };
        }
      }
    });

    await expect(registry.invoke('mcp:project:index', { sessionId: 's_test' })).resolves.toEqual({ ok: true, output: 'fresh' });
    expect(requests).toEqual([{ cwd: ws, projectRoot: ws, reason: 'manual' }]);
  });

  it('rejects an incomplete definition on inspect instead of spawning anything', async () => {
    const { registry } = stubDeps();
    const r = (await registry.invoke('mcp:inspect', { def: { id: 'x', transport: 'stdio' } as never })) as { ok: boolean; error?: string };
    expect(r).toEqual({ ok: false, error: 'Incomplete server definition', tools: [], durationMs: 0 });
  });
});

describe('pi config handlers', () => {
  /** A store scoped to a temp agent dir so no handler can reach the real ~/.pi/agent. */
  function piDeps(): { agentDir: string } & ReturnType<typeof stubDeps> {
    const agentDir = tmpDir('pi-agent');
    fsSync.mkdirSync(path.join(agentDir, 'skills', 'demo'), { recursive: true });
    fsSync.writeFileSync(path.join(agentDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n', 'utf8');
    fsSync.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
    const stub = stubDeps({ piConfig: new PiConfigStore({ env: { PI_CODING_AGENT_DIR: agentDir }, home: agentDir }) });
    return { agentDir, ...stub };
  }

  it('serves the setup for the configured agent dir', async () => {
    const { agentDir, registry } = piDeps();
    const setup = (await registry.invoke('pi:setup', undefined)) as { agentDir: string; resources: { name: string }[] };
    expect(setup.agentDir).toBe(path.resolve(agentDir));
    expect(setup.resources.map((r) => r.name)).toContain('demo');
  });

  it('refuses a resource path outside the agent dir without writing settings.json', async () => {
    const { agentDir, registry } = piDeps();
    await expect(registry.invoke('pi:resource', { type: 'skills', path: path.join(agentDir, '..', 'evil'), enabled: false })).rejects.toThrow('Not a resource');
    expect(JSON.parse(fsSync.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark' });
  });

  it('never reveals a path outside the agent dir', async () => {
    const { agentDir, registry, calls } = piDeps();
    await registry.invoke('pi:reveal', { path: path.join(agentDir, '..', 'evil') });
    expect(calls).not.toContain(`openPath:${path.join(agentDir, '..', 'evil')}`);
    await registry.invoke('pi:reveal', {});
    expect(calls).toContain(`openPath:${path.resolve(agentDir)}`);
  });

  it('rejects an editor target outside the agent dir and unknown prompt names', async () => {
    const { agentDir, registry } = piDeps();
    const r = (await registry.invoke('pi:openInEditor', { path: path.join(agentDir, '..', 'secret.txt') })) as { ok: boolean; error?: string };
    expect(r).toEqual({ ok: false, error: 'Path is outside the pi agent dir' });
    await expect(registry.invoke('pi:prompt:write', { name: 'NOTES.md' as never, content: 'x' })).rejects.toThrow('Unknown prompt file');
  });

  it('runs package commands through the injected runner and rejects bad sources before it', async () => {
    const calls: string[][] = [];
    const agentDir = tmpDir('pi-agent');
    fsSync.writeFileSync(path.join(agentDir, 'settings.json'), '{}', 'utf8');
    const store = new PiConfigStore({
      env: { PI_CODING_AGENT_DIR: agentDir },
      home: agentDir,
      runPi: async (args) => {
        calls.push(args);
        return { ok: true, code: 0, log: 'ok' };
      }
    });
    const { registry } = stubDeps({ piConfig: store });
    await registry.invoke('pi:package:install', { source: 'git:github.com/user/repo' });
    await registry.invoke('pi:package:remove', { source: 'npm:foo' });
    await registry.invoke('pi:package:update', {});
    expect(calls).toEqual([
      ['install', 'git:github.com/user/repo'],
      ['remove', 'npm:foo'],
      ['update', '--extensions']
    ]);
    await expect(registry.invoke('pi:package:install', { source: '-l' })).rejects.toThrow('Invalid package source');
    expect(calls).toHaveLength(3);
  });

  it('rejects an invalid subagents patch without writing the file', async () => {
    const agentDir = tmpDir('pi-agent');
    fsSync.writeFileSync(path.join(agentDir, 'settings.json'), '{}', 'utf8');
    const store = new PiConfigStore({ env: { PI_CODING_AGENT_DIR: agentDir }, home: agentDir });
    const { registry } = stubDeps({ piConfig: store });
    await expect(registry.invoke('pi:subagents', { maxSubagentDepth: 99 })).rejects.toThrow('Invalid value');
    await expect(fs.access(path.join(agentDir, 'subagents.json'))).rejects.toThrow();
  });
});

describe('vesta handlers', () => {
  /** pi resolution is stubbed absent so a send records the user row and then the setup error. */
  const noPi = () =>
    ({
      availability: async () => ({ available: true }),
      install: async () => ({ ok: false, log: '' }),
      resolve: () => null,
      resource: () => ''
    }) as unknown as RuntimeResolver;

  const agentPushes = (pushes: [string, unknown][]) => pushes.filter(([channel]) => channel === PUSH_CHANNELS.agentState).map(([, payload]) => payload) as { items: { kind: string; text: string; images?: unknown }[] }[];

  it('drops malformed image attachments at the boundary instead of sending an empty message', async () => {
    const { registry, deps, pushes } = stubDeps({ runtime: noPi() });
    await deps.settings.load();
    await registry.invoke('agent:send', {
      text: '',
      images: [
        { mimeType: 'text/plain', data: 'bm90IGFuIGltYWdl' },
        { mimeType: 'image/png', data: '' }
      ] as never
    });
    expect(agentPushes(pushes)).toEqual([]);
  });

  it('keeps a valid pasted image on the user row so the model and the panel both get it', async () => {
    const { registry, deps, pushes } = stubDeps({ runtime: noPi() });
    await deps.settings.load();
    await registry.invoke('agent:send', { text: '', images: [{ mimeType: 'image/png', data: 'iVBORw==' }] as never });
    const states = agentPushes(pushes);
    const user = states.at(-1)?.items.find((item) => item.kind === 'user');
    expect(user).toMatchObject({ text: '', images: [{ mimeType: 'image/png', data: 'iVBORw==' }] });
    expect(states.at(-1)?.items.some((item) => item.kind === 'error')).toBe(true);
  });
});

describe('relay connection handlers', () => {
  afterEach(() => vi.unstubAllEnvs());

  /** The registered remote:* handlers with the host mocked: it records which relay it was asked to
   *  sign in to, and the secret store records any write. */
  function remoteRig(registered = false) {
    const signedIn: string[] = [];
    const saved = new Map<string, string>();
    const remote = {
      state: () => ({ status: 'off' }),
      listDevices: async () => [],
      isRegistered: async () => registered,
      signIn: async (url: string) => void signedIn.push(url),
      disable: async () => undefined
    } as unknown as RemoteHost;
    const secrets = {
      has: () => false,
      get: async (id: string) => saved.get(id),
      set: async (id: string, value: string) => void saved.set(id, value),
      clear: async () => undefined
    } as unknown as SecretStore;
    return { signedIn, saved, ...stubDeps({ remote, secrets }) };
  }

  it('registers no channel of the retired paired-browser access', () => {
    const { registry } = remoteRig();
    for (const channel of ['remote:enable', 'remote:pairStart', 'remote:pairRespond', 'remote:setViewOnly', 'remote:setMirror', 'remote:clearAudit', 'terminal:watch', 'terminal:unwatch', 'terminal:watchAck']) {
      expect(registry.channels()).not.toContain(channel);
    }
    // The desktop renderer pages long transcripts through this channel; it outlives the browser.
    for (const channel of ['remote:get', 'remote:signIn', 'remote:disable', 'remote:revoke', 'remote:revokeAll', 'remote:setShareAnalytics', 'sessions:transcriptPage']) {
      expect(registry.channels()).toContain(channel);
    }
  });

  it('persists analytics sharing and tells the uploader, dropping flags of the retired browser access', async () => {
    const changed: Array<boolean | undefined> = [];
    const { registry, deps, pushes } = remoteRig();
    deps.analyticsSync = { sharingChanged: async () => void changed.push(deps.settings.get().remote?.shareAnalytics) };
    await deps.settings.update({ remote: { enabled: true, viewOnly: true, mirror: true } as RemoteConfig });
    await registry.invoke('remote:setShareAnalytics', { share: false });
    expect(deps.settings.get().remote).toEqual({ enabled: true, shareAnalytics: false });
    await registry.invoke('remote:setShareAnalytics', { share: true });
    expect(deps.settings.get().remote).toEqual({ enabled: true, shareAnalytics: true });
    // The uploader runs after the setting is saved, so it reads the new value.
    expect(changed).toEqual([false, true]);
    expect(pushes.filter(([channel]) => channel === 'push:settingsChanged')).toHaveLength(2);
  });

  it('refuses an insecure relay override before settings, secret writes, or host dispatch', async () => {
    vi.stubEnv('VOCS_CODE_RELAY_URL', 'http://user:password@192.168.1.2/?token=hidden');
    const { registry, deps, signedIn, saved, pushes } = remoteRig();
    const update = vi.spyOn(deps.settings, 'update');
    await expect(registry.invoke('remote:signIn', undefined)).rejects.toThrow(/HTTPS/);
    expect(update).not.toHaveBeenCalled(); expect(signedIn).toEqual([]); expect(saved.size).toBe(0); expect(pushes).toEqual([]);
  });

  it('connects to code.vocs.io with no secret, dropping what an older build stored in settings', async () => {
    vi.stubEnv('VOCS_CODE_RELAY_URL', undefined);
    const { registry, deps, signedIn, saved } = remoteRig(true);
    await deps.settings.update({ remote: { enabled: false, viewOnly: true, mirror: true, shareAnalytics: false, relayUrl: 'https://old-relay.workers.dev' } as RemoteConfig });
    const got = (await registry.invoke('remote:get', undefined)) as { relayUrl: string; registered: boolean; config: RemoteConfig };
    expect(got).toMatchObject({ relayUrl: 'https://code.vocs.io', registered: true, config: { enabled: false, shareAnalytics: false } });
    expect(got.config).toEqual({ enabled: false, shareAnalytics: false });
    expect('audit' in got).toBe(false);

    await registry.invoke('remote:signIn', undefined);
    expect(signedIn).toEqual(['https://code.vocs.io']);
    expect(saved.size).toBe(0);
    expect(deps.settings.get().remote).toEqual({ enabled: true, shareAnalytics: false });
  });

  it('points a development build at another relay through VOCS_CODE_RELAY_URL', async () => {
    vi.stubEnv('VOCS_CODE_RELAY_URL', 'http://127.0.0.1:8787/');
    const { registry, signedIn } = remoteRig();
    expect(((await registry.invoke('remote:get', undefined)) as { relayUrl: string }).relayUrl).toBe('http://127.0.0.1:8787');
    await registry.invoke('remote:signIn', undefined);
    expect(signedIn).toEqual(['http://127.0.0.1:8787']);
  });
});

describe('external control owner boundary', () => {
  it('refuses default and agent origins before any owner service call', async () => {
    const ownerState = vi.fn(async () => ({ enabled: false }));
    const setEnabled = vi.fn();
    const grant = vi.fn();
    const revoke = vi.fn();
    const { registry } = stubDeps({ control: { ownerState, setEnabled, grant, revoke } as unknown as NonNullable<Deps['control']> });
    for (const actor of [undefined, 'user', 'agent'] as const) {
      await expect(registry.invoke('control:get', undefined, actor)).rejects.toThrow('local desktop owner');
      await expect(registry.invoke('control:enable', { enabled: true }, actor)).rejects.toThrow('local desktop owner');
      await expect(registry.invoke('control:grant', {}, actor)).rejects.toThrow('local desktop owner');
    }
    expect(ownerState).not.toHaveBeenCalled();
    expect(setEnabled).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    await expect(registry.invoke('control:get', undefined, 'desktop')).resolves.toEqual({ enabled: false });
    expect(ownerState).toHaveBeenCalledTimes(1);
    await expect(registry.invoke('control:enable', { enabled: 'yes' }, 'desktop')).rejects.toBeDefined();
    await expect(registry.invoke('control:grant', { controllerId: '../escape' }, 'desktop')).rejects.toBeDefined();
    await expect(registry.invoke('control:revoke', { grantId: '../escape' }, 'desktop')).rejects.toBeDefined();
    expect(setEnabled).not.toHaveBeenCalled(); expect(grant).not.toHaveBeenCalled(); expect(revoke).not.toHaveBeenCalled();
  });

  it('checks control resources canonically without starting Git status refreshes', async () => {
    const root = tmpDir('control-resource');
    const { registry, deps } = stubDeps();
    deps.sessions.get('s_test')!.cwd = root;
    const list = vi.spyOn(deps.sessions, 'list');
    await registry.assertControlResource!({ projectRoot: root });
    await registry.assertControlResource!({ sessionId: 's_test' });
    await expect(registry.assertControlResource!({ projectRoot: 'relative/folder' })).rejects.toThrow('Invalid control resource.');
    await expect(registry.assertControlResource!({ projectRoot: path.join(root, 'missing') })).rejects.toThrow();
    await expect(registry.assertControlResource!({ sessionId: 's_unknown' })).rejects.toThrow('Session not found');
    expect(list.mock.calls.filter(([options]) => options?.refreshGit !== false)).toEqual([]);
  });

  it('does not route local grant setup through a default or agent origin', async () => {
    const state = { supported: true, projects: [], approvedProjectIds: [], target: null };
    const ownerState = vi.fn(async () => state), enable = vi.fn(async () => state), disable = vi.fn(async () => state);
    const { registry } = stubDeps({ localControl: { ownerState, enable, disable } });
    for (const channel of ['control:local:get', 'control:local:enable', 'control:local:disable']) {
      for (const actor of [undefined, 'user', 'agent'] as const) {
        await expect(registry.invoke(channel, { actor: 'desktop', projectIds: ['some-project'] }, actor)).rejects.toThrow('local desktop owner');
      }
    }
    expect(ownerState).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();
    await expect(registry.invoke('control:local:get', undefined, 'desktop')).resolves.toEqual(state);
    expect(ownerState).toHaveBeenCalledTimes(1);
  });
});

describe('remote sign-in handlers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('opens the relay page through the desktop bridge and marks remote access enabled', async () => {
    vi.stubEnv('VOCS_CODE_RELAY_URL', undefined);
    const signedIn: string[] = [];
    const remote = {
      state: () => ({ status: 'connecting' }),
      listDevices: async () => [],
      isRegistered: async () => false,
      signIn: async (url: string, open: (link: string) => Promise<void>) => {
        signedIn.push(url);
        await open(`${url}/app?connect=${'ab'.repeat(32)}`);
      },
      disable: async () => undefined
    } as unknown as RemoteHost;
    const { registry, deps, calls, pushes } = stubDeps({ remote });
    await registry.invoke('remote:signIn', undefined);
    expect(signedIn).toEqual(['https://code.vocs.io']);
    expect(calls).toContain(`openExternal:https://code.vocs.io/app?connect=${'ab'.repeat(32)}`);
    expect(deps.settings.get().remote?.enabled).toBe(true);
    expect(pushes.some(([channel]) => channel === PUSH_CHANNELS.settingsChanged)).toBe(true);
  });

  it('offers sign-in only where the relay origin answers /v1/me like a login gate, without blocking', async () => {
    const answers: Record<string, number> = { 'http://127.0.0.1:9911': 401, 'http://127.0.0.1:9912': 404, 'http://127.0.0.1:9913': 503 };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ status: answers[new URL(url).origin] ?? 500 })));
    const remote = { state: () => ({ status: 'off' }), listDevices: async () => [], isRegistered: async () => false } as unknown as RemoteHost;
    const { registry } = stubDeps({ remote });
    for (const [relay, expected] of [['http://127.0.0.1:9911', true], ['http://127.0.0.1:9912', false], ['http://127.0.0.1:9913', false]] as const) {
      vi.stubEnv('VOCS_CODE_RELAY_URL', relay);
      // The first answer never waits for the network: until the probe lands it is false.
      expect(((await registry.invoke('remote:get', undefined)) as { signInAvailable: boolean }).signInAvailable).toBe(false);
      await signInProbe(relay);
      expect(((await registry.invoke('remote:get', undefined)) as { signInAvailable: boolean }).signInAvailable).toBe(expected);
    }
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(['http://127.0.0.1:9911/v1/me', 'http://127.0.0.1:9912/v1/me', 'http://127.0.0.1:9913/v1/me']);
  });
});

describe('harness:models catalog cache', () => {
  const opus = { id: 'claude-opus-5-5', provider: 'anthropic', displayName: 'Opus 5.5' };
  const sonnet = { id: 'claude-sonnet-5-5', provider: 'anthropic', displayName: 'Sonnet 5.5' };
  const rig = (userData: string) => {
    const { bridge } = bridgeStub();
    const fixture = stubDeps({ desktop: { ...bridge, userDataPath: () => userData } });
    // A developer's provider credentials must not start live refreshes in cache tests.
    for (const p of fixture.deps.settings.get().providers) if (p.envKey) vi.stubEnv(p.envKey, undefined);
    return fixture;
  };
  afterEach(() => vi.unstubAllEnvs());
  const ids = (r: unknown) => (r as { models: { id: string }[] }).models.map((m) => m.id);

  it('does not join or restore a pre-install Codex probe during a forced Pi refresh', async () => {
    const { registry, deps } = rig(tmpDir('pi-install'));
    const codex = await import('../src/main/harness/codex-models');
    const old = { ...opus, provider: 'openai', id: 'old' };
    const fresh = { ...old, id: 'fresh' };
    let finish!: (models: typeof old[]) => void;
    const pending = new Promise<typeof old[]>((resolve) => { finish = resolve; });
    const list = vi.spyOn(codex, 'listCodexModels').mockReturnValueOnce(pending).mockResolvedValue([fresh]);
    vi.spyOn(deps.runtime, 'resolve').mockReturnValue({ path: 'codex' } as NonNullable<ReturnType<RuntimeResolver['resolve']>>);
    vi.mocked(listHarnessModels).mockReset().mockImplementation(async (opts) => ({ models: [...(opts.codexModels ?? await opts.resolveCodexModels?.() ?? [])] }));
    const request = { harness: 'pi', refresh: true };
    try {
      const before = registry.invoke('harness:models', request, 'desktop');
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await registry.invoke('harness:install', { id: 'codex' }, 'desktop');
      const after = registry.invoke('harness:models', request, 'desktop');
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(ids(await after)).toContain('fresh');
      finish([old]);
      await before;
      expect(ids(await registry.invoke('harness:models', { harness: 'codex' }))).toContain('fresh');
      expect(ids(await registry.invoke('harness:models', { harness: 'pi' }))).toContain('fresh');
    } finally {
      finish([old]);
      list.mockRestore();
    }
  });

  it('serves stale Codex models to Pi without waiting and pushes the refreshed Pi list', async () => {
    const { registry, deps, pushes } = rig(tmpDir('pi-stale'));
    await deps.settings.update({ providers: [], modelOverrides: { 'openai/fresh': { supportsImages: false } } });
    const codex = await import('../src/main/harness/codex-models');
    const old = { ...opus, provider: 'openai', id: 'old' };
    const fresh = { ...old, id: 'fresh' };
    let finish!: (models: typeof old[]) => void;
    const pending = new Promise<typeof old[]>((resolve) => { finish = resolve; });
    const list = vi.spyOn(codex, 'listCodexModels').mockReturnValue(pending);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    vi.spyOn(deps.runtime, 'resolve').mockReturnValue({ path: 'codex' } as NonNullable<ReturnType<RuntimeResolver['resolve']>>);
    vi.mocked(listHarnessModels).mockReset().mockResolvedValueOnce({ models: [old] })
      .mockImplementation(async (opts) => ({ models: [...(opts.codexModels ?? await opts.resolveCodexModels?.() ?? [])] }));
    try {
      await registry.invoke('harness:models', { harness: 'codex' });
      clock.mockReturnValue(1000 + 6 * 60 * 60 * 1000);
      expect(ids(await registry.invoke('harness:models', { harness: 'pi' }))).toEqual(['old']);
      expect(list).toHaveBeenCalledTimes(1);
      finish([fresh]);
      await vi.waitFor(() => expect(pushes).toContainEqual(['push:modelCatalogChanged', expect.objectContaining({ harness: 'pi', models: [fresh] })]));
      const corrected = { ...fresh, supportsImages: false, overridden: true };
      const cached = await registry.invoke('harness:models', { harness: 'codex' }) as { models: unknown[] };
      // Other enabled providers can also contribute their own models to the Codex picker.
      expect(cached).toEqual({ models: expect.arrayContaining([corrected]) });
      expect(pushes).toContainEqual(['push:modelCatalogChanged', { harness: 'codex', ...cached }]);
    } finally {
      finish([fresh]);
      clock.mockRestore();
      list.mockRestore();
    }
  });

  it('ignores timestamps and unrelated providers but fingerprints the disabled Claude endpoint', async () => {
    const { registry, deps } = rig(tmpDir('provider-fingerprint'));
    const discover = vi.mocked(listHarnessModels).mockReset().mockResolvedValue({ models: [opus] });
    const provider = { id: 'anthropic', name: 'Claude', kind: 'anthropic' as const, enabled: false, models: [], hasApiKey: false };
    const load = async (baseUrl: string, modelsUpdatedAt: number) => {
      await deps.settings.update({ providers: [{ ...provider, baseUrl, modelsUpdatedAt }, { ...provider, id: 'other', name: String(modelsUpdatedAt) }] });
      await registry.invoke('harness:models', { harness: 'claude' });
    };
    await load('https://one.example', 1);
    await load('https://one.example', 2);
    expect(discover).toHaveBeenCalledTimes(1);
    await load('https://two.example', 3);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('asks Vocs Harness for its models every time, since they depend on credentials it has now', async () => {
    const { registry } = rig(tmpDir('vh-models'));
    vi.mocked(listHarnessModels).mockReset().mockResolvedValueOnce({ models: [opus] }).mockResolvedValue({ models: [], error: 'No model it can use yet' });
    expect(ids(await registry.invoke('harness:models', { harness: 'vocs-harness' }))).toEqual(['claude-opus-5-5']);
    expect(ids(await registry.invoke('harness:models', { harness: 'vocs-harness' }))).toEqual([]);
  });

  it('never reads provider keys to refresh catalogs on behalf of an agent', async () => {
    const { registry, deps } = rig(tmpDir('agent-provider'));
    vi.mocked(listHarnessModels).mockReset().mockResolvedValue({ models: [opus] });
    await deps.settings.update({ providers: [{ id: 'testprov', name: 'Test', kind: 'openai', enabled: true, baseUrl: 'https://test.example', models: [], hasApiKey: true }] });
    const secret = vi.spyOn(deps.secrets, 'get').mockResolvedValue(undefined);
    for (const refresh of [true, false]) await registry.invoke('harness:models', { harness: 'codex', refresh }, 'agent');
    expect(secret).not.toHaveBeenCalled();
    await registry.invoke('harness:models', { harness: 'codex', refresh: true }, 'desktop');
    expect(secret).toHaveBeenCalled();
  });

  it('respects nonnumeric updater disable flags for background checks only', async () => {
    const { registry, deps } = rig(tmpDir('updates-disabled'));
    deps.runtime.checkUpdates = vi.fn().mockResolvedValue({});
    vi.stubEnv('VOCS_CODE_UPDATER_DISABLE', 'true');
    try {
      await registry.invoke('harness:checkUpdates', { background: true }, 'desktop');
      expect(deps.runtime.checkUpdates).not.toHaveBeenCalled();
      await registry.invoke('harness:checkUpdates', undefined, 'desktop');
      expect(deps.runtime.checkUpdates).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reuses a clean catalog across dialog opens and restarts, and rediscovers only on an explicit refresh', async () => {
    const discover = vi.mocked(listHarnessModels).mockReset().mockResolvedValue({ models: [opus] });
    const userData = tmpDir('models');
    const { registry } = rig(userData);
    expect(ids(await registry.invoke('harness:models', { harness: 'claude', projectRoot: 'G:/a' }))).toEqual(['claude-opus-5-5']);
    expect(ids(await registry.invoke('harness:models', { harness: 'claude', projectRoot: 'G:/b' }))).toEqual(['claude-opus-5-5']);
    expect(discover).toHaveBeenCalledTimes(1);

    // A restarted app reads the catalog back from userData instead of spawning the CLI again.
    expect(ids(await rig(userData).registry.invoke('harness:models', { harness: 'claude' }))).toEqual(['claude-opus-5-5']);
    expect(discover).toHaveBeenCalledTimes(1);

    discover.mockResolvedValue({ models: [opus, sonnet] });
    expect(ids(await registry.invoke('harness:models', { harness: 'claude', refresh: true }))).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(ids(await registry.invoke('harness:models', { harness: 'claude' }))).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(discover).toHaveBeenCalledTimes(2);
    // Each harness has its own entry.
    await registry.invoke('harness:models', { harness: 'pi' });
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it('probes Pi SDK independently without reading or changing the CLI disk cache', async () => {
    const cli = { provider: 'cli-fixture', id: 'cli-model', displayName: 'CLI model' };
    const sdk = { provider: 'sdk-fixture', id: 'sdk-model', displayName: 'SDK model' };
    const discover = vi.mocked(listHarnessModels).mockReset()
      .mockResolvedValueOnce({ models: [cli] })
      .mockResolvedValueOnce({ models: [sdk] })
      .mockResolvedValueOnce({ models: [], error: 'Pi SDK unavailable' });
    const userData = tmpDir('models-pi');
    const { registry } = rig(userData);
    const sdkRequest = { harness: 'pi', piRuntime: 'sdk' };
    expect(ids(await registry.invoke('harness:models', { harness: 'pi' }))).toEqual([cli.id]);
    expect(ids(await registry.invoke('harness:models', sdkRequest))).toEqual([sdk.id]);
    expect(await registry.invoke('harness:models', sdkRequest)).toEqual({ models: [], error: 'Pi SDK unavailable' });
    expect(ids(await rig(userData).registry.invoke('harness:models', { harness: 'pi', piRuntime: 'cli' }))).toEqual([cli.id]);
    expect(discover.mock.calls.map(([opts]) => [opts.harness, opts.piRuntime])).toEqual([['pi', undefined], ['pi', 'sdk'], ['pi', 'sdk']]);
  });

  it('returns built-in Cursor models without exposing the SDK failure through IPC', async () => {
    const actual = await vi.importActual<typeof import('../src/main/harness/registry')>('../src/main/harness/registry');
    vi.mocked(listHarnessModels).mockImplementationOnce(actual.listHarnessModels);
    const list = vi.spyOn(Cursor.models, 'list').mockRejectedValueOnce(new Error('fixture vendor diagnostic (private)'));
    try {
      const { registry } = rig(tmpDir('cursor-models-failure'));
      const result = await registry.invoke('harness:models', { harness: 'cursor' }, 'desktop');
      expect(list).toHaveBeenCalledTimes(1);
      expect(ids(result)).toContain('auto');
      expect(result).toMatchObject({ error: 'Could not check Cursor models. Showing built-in suggestions when available. Check your Cursor connection and retry.' });
      expect(JSON.stringify(result)).not.toContain('fixture vendor diagnostic');
    } finally {
      list.mockRestore();
    }
  });

  it('clears only the Cursor catalog and re-probes availability on completed SDK sign-in', async () => {
    const discover = vi.mocked(listHarnessModels).mockReset().mockResolvedValue({ models: [opus] });
    const { registry, deps } = rig(tmpDir('cursor-models'));
    const availability = vi.spyOn(deps.runtime, 'availability').mockResolvedValue({ available: true, authenticated: false });
    const signIn = vi.spyOn(Cursor.auth, 'login').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ apiKey: 'fixture', apiKeyExpiresAtMs: 10 });
    try {
      await registry.invoke('harness:availability', undefined);
      await registry.invoke('harness:models', { harness: 'cursor' });
      await registry.invoke('harness:models', { harness: 'claude' });
      const input = { harness: 'cursor' };
      await expect(registry.invoke('harness:login', input, 'desktop')).resolves.toMatchObject({ ok: false });
      await registry.invoke('harness:models', input);
      expect(discover).toHaveBeenCalledTimes(2);
      availability.mockClear().mockResolvedValue({ available: true, authenticated: true, authMethod: 'sdk-account' });
      await expect(registry.invoke('harness:login', input, 'desktop')).resolves.toEqual({ ok: true, kind: 'completed' });
      await expect(registry.invoke('harness:availability', undefined)).resolves.toMatchObject({ cursor: { authMethod: 'sdk-account' } });
      expect(availability).toHaveBeenCalledWith('cursor');
      await registry.invoke('harness:models', { harness: 'claude' });
      expect(discover).toHaveBeenCalledTimes(2);
      await registry.invoke('harness:models', input);
      expect(discover).toHaveBeenCalledTimes(3);
      expect(discover).toHaveBeenLastCalledWith(expect.objectContaining(input));
    } finally {
      signIn.mockRestore();
    }
  });

  it('never caches a failed discovery, and a key, sign-in or catalog-settings change rediscovers', async () => {
    const discover = vi.mocked(listHarnessModels).mockReset().mockResolvedValue({ models: [opus], error: 'Claude model discovery failed; showing the saved catalog.' });
    const { registry, deps } = rig(tmpDir('models'));
    await registry.invoke('harness:models', { harness: 'claude' });
    await registry.invoke('harness:models', { harness: 'claude' });
    expect(discover).toHaveBeenCalledTimes(2);

    discover.mockResolvedValue({ models: [opus] });
    await registry.invoke('harness:models', { harness: 'claude' });
    await registry.invoke('harness:models', { harness: 'claude' });
    expect(discover).toHaveBeenCalledTimes(3);

    await registry.invoke('secrets:set', { providerId: 'testprov', apiKey: 'sk-new' });
    await registry.invoke('harness:models', { harness: 'claude' });
    expect(discover).toHaveBeenCalledTimes(4);

    vi.mocked(openHarnessLogin).mockReset().mockResolvedValue({ ok: true });
    await registry.invoke('harness:login', { harness: 'claude' }, 'desktop');
    await registry.invoke('harness:models', { harness: 'claude' });
    expect(discover).toHaveBeenCalledTimes(5);

    await deps.settings.update({ modelOverrides: { 'anthropic::claude-opus-5-5': { supportsImages: true } } });
    await registry.invoke('harness:models', { harness: 'claude' });
    expect(discover).toHaveBeenCalledTimes(6);

    for (const harness of ['__proto__', 'unknown', 1]) await expect(registry.invoke('harness:models', { harness })).rejects.toThrow();
    expect(discover).toHaveBeenCalledTimes(6);
  });
});

describe('sessions:switchHarness and sessions:discardHandoff IPC handlers', () => {
  it('validates ids and harness names, blocks agent-originated Antigravity switches, keeps remote channels desktop-only, and dispatches valid requests', async () => {
    const switchHarness = vi.fn(async (id: string, harness: HarnessId) => ({
      id,
      title: 'Test session',
      createdAt: 1,
      updatedAt: 2,
      config: { harness, permissionMode: 'ask' as const, projectRoot: ws },
      cwd: ws,
      status: 'idle' as const,
      harnessRef: {},
      usage: { ...ZERO_USAGE }
    }));
    const { registry, deps } = stubDeps();
    (deps.sessions as unknown as { switchHarness: typeof switchHarness }).switchHarness = switchHarness;


    await expect(registry.invoke('sessions:switchHarness', { id: '../escape', harness: 'native' })).rejects.toThrow();
    await expect(registry.invoke('sessions:switchHarness', { id: 's_test', harness: 'not-a-harness' })).rejects.toThrow();
    await expect(registry.invoke('sessions:switchHarness', { id: 's_test', harness: 'native' })).rejects.toThrow();
    await expect(registry.invoke('sessions:switchHarness', { id: 's_missing', harness: 'freehand' })).rejects.toThrow(/Session not found/);
    await expect(registry.invoke('sessions:switchHarness', { id: 's_test', harness: 'antigravity', extra: true })).rejects.toThrow();
    await expect(registry.invoke('sessions:switchHarness', { id: 's_test', harness: 'antigravity' }, 'agent')).rejects.toThrow(/direct user prompts/);
    expect(switchHarness).not.toHaveBeenCalled();

    const updated = (await registry.invoke('sessions:switchHarness', {
      id: 's_test',
      harness: 'antigravity',
      model: { provider: 'antigravity', model: 'gemini-3-pro' }
    })) as SessionMeta;
    expect(updated.config.harness).toBe('antigravity');
    expect(switchHarness).toHaveBeenCalledExactlyOnceWith('s_test', 'antigravity', {
      model: { provider: 'antigravity', model: 'gemini-3-pro' },
      acpAgent: undefined
    });

    const discardPendingHandoff = vi.fn(async (id: string) => ({ ...updated, id, pendingForkContext: undefined }));
    (deps.sessions as unknown as { discardPendingHandoff: typeof discardPendingHandoff }).discardPendingHandoff = discardPendingHandoff;
    await expect(registry.invoke('sessions:discardHandoff', { id: '../escape' })).rejects.toThrow();
    await expect(registry.invoke('sessions:discardHandoff', { id: 's_missing' })).rejects.toThrow(/Session not found/);
    await expect(registry.invoke('sessions:discardHandoff', { id: 's_test', extra: true })).rejects.toThrow();
    await registry.invoke('sessions:discardHandoff', { id: 's_test' });
    expect(discardPendingHandoff).toHaveBeenCalledExactlyOnceWith('s_test');
  });
});
