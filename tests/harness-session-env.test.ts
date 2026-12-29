import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Options as ClaudeOptions } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveAcpLaunch } from '../src/main/harness/acp-launch';
import { checkAntigravityAccount, listAntigravityModels } from '../src/main/harness/antigravity';
import { ClaudeAdapter } from '../src/main/harness/claude';
import { CodexAppServerAdapter } from '../src/main/harness/codex-app-server';
import { CodexExecAdapter } from '../src/main/harness/codex-exec';
import { NativeAdapter } from '../src/main/harness/native';
import type { StepResult } from '../src/main/harness/native/drivers';
import { PiAdapter } from '../src/main/harness/pi';
import { retainAnswerImages } from '../src/main/message-files';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import { RuntimeResolver } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';
import type { HarnessId, SessionMeta } from '../src/shared/types';

const spawnTool = vi.hoisted(() => vi.fn<(bin: string, args: string[], options: SpawnOptions) => EventEmitter>());
vi.mock('../src/main/harness/spawn', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/harness/spawn')>(),
  spawnTool,
  shutdownChild: async (child: EventEmitter) => { child.emit('close', 0); }
}));

vi.mock('../src/main/pi-agents', () => ({ installPiAgentOverrides: async () => undefined }));

const nativeSpawn = vi.hoisted(() => vi.fn<(bin: string, args: string[], options: SpawnOptions) => ChildProcess>());
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: nativeSpawn
}));
const nativeStep = vi.hoisted(() => vi.fn<() => Promise<StepResult>>());
vi.mock('../src/main/harness/native/drivers', async (original) => ({
  ...await original<typeof import('../src/main/harness/native/drivers')>(), openaiStep: nativeStep
}));

const claudeQuery = vi.hoisted(() => vi.fn((_request: { options: ClaudeOptions }) => ({
  [Symbol.asyncIterator]: async function* () {}, close: () => undefined
})));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: claudeQuery }));

const codexOptions = vi.hoisted(() => vi.fn<(options: { env: Record<string, string> }) => void>());
vi.mock('@openai/codex-sdk', () => ({
  Codex: class {
    constructor(options: { env: Record<string, string> }) { codexOptions(options); }
    startThread() { return { id: 'exec-thread-id' }; }
  }
}));

function scriptedChild(respond: (message: Record<string, unknown>) => unknown[]) {
  const stdout = new PassThrough();
  const stdin = new Writable({ write(chunk, _encoding, done) {
    const messages = chunk.toString().trim().split('\n') as string[];
    for (const line of messages) {
      for (const response of respond(JSON.parse(line))) stdout.write(JSON.stringify(response) + '\n');
    }
    done();
  } });
  return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null });
}

const sessionId = 's_app_session';
const inheritedId = 's_parent_session';
let root: string;

beforeEach(async () => {
  vi.stubEnv('VOCS_CODE_SESSION_ID', inheritedId);
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-session-env-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function context(harness: HarnessId): HarnessContext {
  const meta: SessionMeta = {
    id: sessionId, title: 'Session env', cwd: root, status: 'idle', createdAt: 0, updatedAt: 0,
    config: { harness, projectRoot: root, permissionMode: 'ask', acpAgent: 'gemini' },
    harnessRef: { claudeSessionId: 'claude-resume-id', acpSessionId: 'acp-resume-id' },
    usage: emptyUsage()
  };
  const settings = defaultSettings();
  settings.binaries = { claude: process.execPath, pi: process.execPath, codex: process.execPath, agy: process.execPath, gemini: process.execPath };
  settings.claude.useProviderKey = false;
  return {
    sessionId, session: () => meta, settings: () => settings,
    runtime: new RuntimeResolver({ appRuntimeDir: root, resourcesDir: root, appRoot: root }, () => settings),
    sessionDir: root, permissionMode: () => meta.config.permissionMode, effort: () => undefined,
    getApiKey: async () => undefined, mcpServers: async () => [], ownedMcpIds: () => [],
    requestApproval: async () => ({ optionId: 'deny' }), emit: () => {}, log: () => {},
    updateRef: (patch) => Object.assign(meta.harnessRef, patch), updateMeta: (patch) => Object.assign(meta, patch),
    readJson: async () => null, writeJson: async () => undefined
  };
}

it('scrubs an inherited ID from the desktop process environment when called', async () => {
  const { scrubInheritedSessionId } = await import('../src/main/session-env');
  expect(process.env.VOCS_CODE_SESSION_ID).toBe(inheritedId);
  scrubInheritedSessionId();
  expect(process.env.VOCS_CODE_SESSION_ID).toBeUndefined();
});

it('passes the app session ID to the Claude SDK after scrubbing the launch env', async () => {
  const adapter = new ClaudeAdapter(context('claude'));
  try {
    await adapter.start();
    expect(claudeQuery.mock.calls[0]?.[0].options.env?.VOCS_CODE_SESSION_ID).toBe(sessionId);
  } finally {
    await adapter.dispose();
  }
});

it('passes the app session ID to the Codex app-server process', async () => {
  spawnTool.mockImplementation(() => scriptedChild(({ method, id }) => id === undefined ? [] : [{
    jsonrpc: '2.0', id,
    result: method === 'thread/start' ? { thread: { id: 'codex-thread-id' }, model: 'gpt-5', modelProvider: 'openai' } : { data: [] }
  }]));
  const adapter = new CodexAppServerAdapter(context('codex'));
  try {
    await adapter.start();
    expect(spawnTool.mock.calls[0]?.[2].env?.VOCS_CODE_SESSION_ID).toBe(sessionId);
  } finally {
    await adapter.dispose();
  }
});

it('keeps the app session ID in the Codex exec SDK and both helpers despite a conflicting MCP env', async () => {
  const ctx = context('codex-exec');
  ctx.mcpServers = async () => [{
    def: { id: 'test-stdio', transport: 'stdio', command: process.execPath, env: { VOCS_CODE_SESSION_ID: 'spoof' } },
    secretEnvKeys: ['VOCS_CODE_SESSION_ID'], secretHeaderKeys: [], missing: []
  }];
  ctx.ownedMcpIds = () => ['disabled-server']; // Force the native MCP config read for suppression.
  const helperIds = new Map<unknown, string | undefined>();
  spawnTool.mockImplementation((_bin, _args, { env }) => scriptedChild(({ method, id }) => {
    if (id === undefined) return [];
    helperIds.set(method, env?.VOCS_CODE_SESSION_ID);
    const result = method === 'config/read' ? { config: { mcp_servers: {} } } : {};
    return [{ jsonrpc: '2.0', id, result }];
  }));
  const adapter = new CodexExecAdapter(ctx);
  try {
    await adapter.start();
    await vi.waitFor(() => expect(helperIds.has('skills/list')).toBe(true));
    expect({ config: helperIds.get('config/read'), skills: helperIds.get('skills/list') }).toEqual({ config: sessionId, skills: sessionId });
    expect(spawnTool).toHaveBeenCalledTimes(2);
    expect(codexOptions.mock.calls[0]?.[0].env.VOCS_CODE_SESSION_ID).toBe(sessionId);
  } finally {
    await adapter.dispose();
  }
});

it('passes the app session ID and the attachment folder answers keep their pictures in to the Pi process', async () => {
  spawnTool.mockImplementation((_bin, _args, { env }) => scriptedChild(({ type, id }) => [
    ...(type === 'get_state' ? ['approvals', 'tools', 'subagents'].map((capability) => ({
      type: 'extension_ui_request', method: 'notify', message: 'VCODE_PI_READY::' + JSON.stringify({
        version: 1, nonce: env?.VOCS_CODE_PI_NONCE, capability
      })
    })) : []),
    { type: 'response', id, command: type, success: true, data: { models: [], commands: [] } }
  ]));
  const adapter = new PiAdapter(context('pi'));
  try {
    await adapter.start();
    expect(spawnTool.mock.calls[0]?.[2].env?.VOCS_CODE_SESSION_ID).toBe(sessionId);
    // The session's own folder, not the `pi` one inside it.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64');
    const [kept] = await retainAnswerImages(root, [{ mimeType: 'image/png', data: png.toString('base64') }]);
    expect(spawnTool.mock.calls[0]?.[2].env?.VOCS_CODE_ATTACHMENTS_DIR).toBe(path.dirname(kept!.path));
  } finally {
    await adapter.dispose();
  }
});

it.each(['acp', 'antigravity'] as const)('passes the app session ID to the %s session launch', async (harness) => {
  const ctx = context(harness);
  for (const preset of ctx.settings().acpAgents) {
    if (preset.id === 'gemini') preset.env = { VOCS_CODE_SESSION_ID: 'spoof' };
  }
  const launch = await resolveAcpLaunch(ctx, harness);
  expect(launch.preset.id).toBe(harness === 'acp' ? 'gemini' : 'antigravity');
  expect(launch.env.VOCS_CODE_SESSION_ID).toBe(sessionId);
});

it.each(['account', 'model'] as const)('omits the inherited session ID from the Antigravity %s probe', async (probe) => {
  spawnTool.mockImplementation(() => scriptedChild(({ method, id }) => id === undefined ? [] : [{
    jsonrpc: '2.0', id,
    result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } }
      : method === 'session/new' ? { sessionId: 'probe-session' } : { sessions: [] }
  }]));
  if (probe === 'account') expect(await checkAntigravityAccount(process.execPath, root)).toBe(true);
  else expect(await listAntigravityModels(process.execPath, root)).toEqual([]);
  expect(spawnTool).toHaveBeenCalledOnce();
  expect(spawnTool.mock.calls[0]?.[2].env?.VOCS_CODE_SESSION_ID).toBeUndefined();
  expect(process.env.VOCS_CODE_SESSION_ID).toBe(inheritedId);
});

it('passes the app session ID to the Native shell tool', async () => {
  const ctx = context('native');
  ctx.session().config.model = { provider: 'local', model: 'fixture' };
  ctx.settings().providers = [{ id: 'local', name: 'Local', kind: 'ollama', enabled: true, hasApiKey: false, models: [] }];
  ctx.permissionMode = () => 'full-auto';
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  nativeStep.mockResolvedValueOnce({ text: '', reasoning: '', usage, stopReason: 'tool_calls', toolCalls: [{ id: 'shell', name: 'bash', args: { command: 'echo fixture' } }] });
  nativeStep.mockResolvedValueOnce({ text: 'Done', reasoning: '', usage, stopReason: 'stop', toolCalls: [] });
  nativeSpawn.mockImplementation(() => {
    const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  const adapter = new NativeAdapter(ctx);
  try {
    await adapter.start();
    await adapter.send({ text: 'Run the fixture command', mode: 'now' });
    await vi.waitFor(() => expect(adapter.busy).toBe(false));
    expect(nativeSpawn).toHaveBeenCalledOnce();
    expect(nativeSpawn.mock.calls[0]?.[2].env?.VOCS_CODE_SESSION_ID).toBe(ctx.sessionId);
  } finally {
    await adapter.dispose();
  }
});

it('overrides the session ID on a copy of the input environment', async () => {
  const { withSessionId } = await import('../src/main/session-env');
  const input = { PATH: 'fixture', VOCS_CODE_SESSION_ID: inheritedId };
  expect(withSessionId(input, sessionId)).toEqual({ PATH: 'fixture', VOCS_CODE_SESSION_ID: sessionId });
  expect(input.VOCS_CODE_SESSION_ID).toBe(inheritedId);
});
