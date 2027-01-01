import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listPiModels, PiAdapter } from '../src/main/harness/pi';
import { piCliProfileProvidesBuilderWatch } from '../src/main/harness/pi-launch';
import { MEMORY_GATEWAY_TOKEN_ENV, MEMORY_GATEWAY_URL_ENV, vocsMemoryBaseDef } from '../src/main/mcp/memory';
import type { ResolvedServer } from '../src/main/mcp/effective';
import { installPiAgentOverrides } from '../src/main/pi-agents';
import type { AppSettings, SessionEvent, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';
// Include the shipped resource in normal strict typechecking without requiring Pi as a desktop dependency.
import type vocsCodeTools from '../resources/pi/vocs-code-tools';
export type ShippedToolsFactory = typeof vocsCodeTools;

const spawn = vi.hoisted(() => ({
  spawnTool: vi.fn(),
  shutdownChild: vi.fn(),
  usesWindowsCommandShim: (file: string) => /\.(cmd|bat)$/i.test(file)
}));
vi.mock('../src/main/harness/spawn', () => spawn);
vi.mock('../src/main/pi-agents', () => ({ installPiAgentOverrides: vi.fn() }));
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function setup(capabilities: string[], extensionError = false, options: { appendSystemPrompt?: string; piPath?: string; appInstructions?: string; mcpServers?: ResolvedServer[]; commands?: unknown[]; piRuntime?: 'sdk'; log?: (level: string, message: string) => void } = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vocs-pi-startup-'));
  roots.push(root);
  // Never read the real machine's Pi profile.
  vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'pi-agent'));
  const events: SessionEvent[] = [];
  const scriptedCommands = options.commands;
  const meta: Partial<SessionMeta> = { cwd: root, usage: {} as SessionMeta['usage'], harnessRef: {}, config: { harness: 'pi', projectRoot: root, permissionMode: 'ask', piRuntime: options.piRuntime, appendSystemPrompt: options.appendSystemPrompt ?? 'Keep my custom instructions.' } };
  const commands: Record<string, unknown>[] = [];
  const children: EventEmitter[] = [];
  let previousNonce: string | undefined;
  spawn.spawnTool.mockImplementation((_bin, _args, options) => {
    const child = new EventEmitter();
    children.push(child);
    const stdout = new PassThrough();
    const emit = (event: Record<string, unknown>) => stdout.write(JSON.stringify(event) + '\n');
    const nonce = options.env.VOCS_CODE_PI_NONCE;
    const stdin = new Writable({ write(chunk, _encoding, done) {
      const command = JSON.parse(chunk.toString());
      commands.push(command);
      queueMicrotask(() => {
        if (command.type === 'get_state') {
          for (const capability of capabilities) {
            const stale = capability.startsWith('stale-');
            emit({ type: 'extension_ui_request', method: 'notify', message: 'VCODE_PI_READY::' + JSON.stringify({ version: 1, nonce: stale ? previousNonce : nonce, capability: stale ? capability.slice('stale-'.length) : capability }) });
          }
          if (extensionError) emit({ type: 'extension_error', extensionPath: '/resources/pi/vocs-code-tools.ts', error: 'SDK import failed' });
          previousNonce = nonce;
        }
        const data = command.type === 'get_available_models' ? { models: [] } : command.type === 'get_commands' && scriptedCommands ? { commands: scriptedCommands } : {};
        emit({ type: 'response', id: command.id, command: command.type, success: true, data });
      });
      done();
    } });
    Object.assign(child, { stdout, stderr: new PassThrough(), stdin });
    return child;
  });
  spawn.shutdownChild.mockImplementation(async (child) => { child.emit('close', 0); });
  const getApiKey = vi.fn(async () => undefined);
  const ctx = makeTestHarnessContext({
    session: () => meta as SessionMeta,
    settings: () => ({ pi: { extraArgs: ['--no-skills'] } }) as AppSettings,
    runtime: { resolve: () => ({ path: options.piPath ?? '/fake/pi' }), resource: (...segments: string[]) => path.join(root, 'resources', ...segments) },
    sessionDir: root, permissionMode: () => 'ask', effort: () => undefined, getApiKey, mcpServers: async () => options.mcpServers ?? [], ownedMcpIds: () => [],
    ...(options.appInstructions ? { appInstructions: async () => options.appInstructions } : {}),
    emit: (event: SessionEvent) => events.push(event), log: options.log ?? (() => {}), updateRef: () => {}, updateMeta: (patch: Partial<SessionMeta>) => Object.assign(meta, patch),
  });
  return { adapter: new PiAdapter(ctx), events, commands, children, root, meta, getApiKey };
}

it('fails SDK resolution without launching the CLI, changing its profile or reading the app vault', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  const { adapter, commands, getApiKey } = await setup(['approvals', 'tools', 'subagents'], false, { piRuntime: 'sdk' });
  // The fixture has CLI extra arguments. The SDK must ignore them, then fail on the missing SDK.
  await expect(adapter.send({ text: 'must not reach the wrapper' })).rejects.toThrow(/SDK behind the selected Pi executable.*Install the Pi SDK/);
  expect(spawn.spawnTool).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  expect(installPiAgentOverrides).not.toHaveBeenCalled();
  expect(getApiKey).not.toHaveBeenCalled();
});

describe('Pi MCP credential handoff', () => {
  const gatewayEnv = { [MEMORY_GATEWAY_URL_ENV]: 'http://127.0.0.1:9/tools', [MEMORY_GATEWAY_TOKEN_ENV]: 'test-pi-gateway-capability' };
  const memory = { ...vocsMemoryBaseDef(), env: { VOCS_MEMORY_ROOT: 'test-wiki' } };
  const gatewayMemory = { ...memory, env: { ...memory.env, ...gatewayEnv } };
  const other = { id: 'other', transport: 'http' as const, url: 'https://mcp.example.test' };

  it.each([
    { label: 'mixed', defs: [gatewayMemory, other], persisted: [other], ephemeral: [gatewayMemory] },
    { label: 'gateway only', defs: [gatewayMemory], persisted: [], ephemeral: [gatewayMemory] },
    { label: 'standalone memory', defs: [memory], persisted: [memory], ephemeral: [] },
    { label: 'no servers', defs: [], persisted: [], ephemeral: [] }
  ])('keeps only gateway memory off disk and argv ($label)', async ({ defs, persisted, ephemeral }) => {
    vi.stubEnv('VOCS_CODE_MCP_EPHEMERAL', 'stale-other-session');
    vi.stubEnv('VOCS_CODE_MCP_CONFIG', 'stale-other-path');
    vi.stubEnv(MEMORY_GATEWAY_TOKEN_ENV, 'stale-ambient-token');
    const { adapter, root } = await setup(['approvals', 'tools', 'subagents'], false, {
      mcpServers: defs.map((def) => ({ def, missing: [], secretEnvKeys: [MEMORY_GATEWAY_TOKEN_ENV], secretHeaderKeys: [] }))
    });
    const file = path.join(root, 'pi', 'mcp.json');
    // A resumed or now-disabled session can still have the older adapter's plaintext artifact.
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, JSON.stringify({ servers: [gatewayMemory] }));
    try {
      await adapter.start();
      const [bin, args, { env }] = spawn.spawnTool.mock.calls[0];
      expect(JSON.stringify([bin, args])).not.toContain(gatewayEnv[MEMORY_GATEWAY_TOKEN_ENV]);
      expect((args as string[]).some((arg) => arg.endsWith('vocs-code-mcp.ts'))).toBe(defs.length > 0);
      expect(env[MEMORY_GATEWAY_TOKEN_ENV]).toBeUndefined();
      expect(env.VOCS_CODE_MCP_EPHEMERAL).toBe(ephemeral.length ? JSON.stringify({ servers: ephemeral }) : undefined);
      expect(env.VOCS_CODE_MCP_CONFIG).toBe(persisted.length ? file : undefined);
      if (persisted.length) expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ servers: persisted });
      else await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await adapter.dispose();
    }
  });
});

describe('Pi CLI profile builder watcher detection', () => {
  const WATCHER = "pi.registerTool({ name: 'builder_watch', label: 'Watch builders' });\npi.registerTool({ name: 'builder_unwatch' });";
  async function profile(files: Record<string, string>) {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'vocs-pi-profile-'));
    roots.push(root);
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), text, 'utf8');
    }
    return root;
  }
  const detect = (root: string, extraArgs: string[] = [], agentDir = path.join(root, 'agent')) =>
    piCliProfileProvidesBuilderWatch({ env: { PI_CODING_AGENT_DIR: agentDir }, cwd: root, extraArgs, log: () => {} });

  it('finds a direct file, a folder index and a package.json pi.extensions entry', async () => {
    expect(await detect(await profile({ 'agent/extensions/builder-wake.ts': WATCHER }))).toBe(true);
    expect(await detect(await profile({ 'agent/extensions/w/index.js': WATCHER }))).toBe(true);
    expect(await detect(await profile({
      'agent/extensions/pkg/package.json': JSON.stringify({ pi: { extensions: ['./src/watch.ts'] } }),
      'agent/extensions/pkg/src/watch.ts': WATCHER
    }))).toBe(true);
    // Pi 1.8 resolves a manifest at the extensions root itself.
    expect(await detect(await profile({
      'agent/extensions/package.json': JSON.stringify({ pi: { extensions: ['./src/watch.ts'] } }),
      'agent/extensions/src/watch.ts': WATCHER
    }))).toBe(true);
  });
  it('follows Pi’s entry precedence: a manifest or index.ts hides a stale index.js', async () => {
    expect(await detect(await profile({ 'agent/extensions/w/index.ts': 'export {};', 'agent/extensions/w/index.js': WATCHER }))).toBe(false);
    expect(await detect(await profile({
      'agent/extensions/pkg/package.json': JSON.stringify({ pi: { extensions: ['./main.ts'] } }),
      'agent/extensions/pkg/main.ts': 'export {};', 'agent/extensions/pkg/index.ts': WATCHER
    }))).toBe(false);
  });
  it('ignores a mention of the tool name that is not its registration, and files Pi does not load', async () => {
    expect(await detect(await profile({ 'agent/extensions/notes.ts': "// call 'builder_watch' after dispatch" }))).toBe(false);
    // Half a watcher can't replace the bundled one.
    expect(await detect(await profile({ 'agent/extensions/watch-only.ts': "pi.registerTool({ name: 'builder_watch' });" }))).toBe(false);
    expect(await detect(await profile({ 'agent/extensions/builder-wake.md': WATCHER }))).toBe(false);
    expect(await detect(await profile({ 'agent/extensions/a/b/index.ts': WATCHER }))).toBe(false);
  });
  it('scans the profile Pi will load: --agent-dir wins, relative to the session folder; --no-extensions loads none', async () => {
    const root = await profile({ 'other/extensions/builder-wake.ts': WATCHER, 'agent/extensions/builder-wake.ts': WATCHER });
    expect(await detect(root, ['--agent-dir', 'other'], path.join(root, 'empty'))).toBe(true);
    expect(await detect(root, ['--agent-dir=other'], path.join(root, 'empty'))).toBe(true);
    expect(await detect(root, [], 'agent')).toBe(true);
    expect(await detect(root, ['--agent-dir', 'missing'])).toBe(false);
    expect(await detect(root, ['--no-extensions'])).toBe(false);
    expect(await detect(root, ['-ne'])).toBe(false);
  });
});

describe('Pi command publishing', () => {
  it('publishes extension commands, prompt templates and skills from get_commands, minus the app’s own bridge commands', async () => {
    const { adapter, commands, meta } = await setup(['approvals', 'tools', 'subagents'], false, {
      commands: [
        { name: 'review', description: 'Review the diff', source: 'prompt', sourceInfo: { path: 'x', scope: 'user' } },
        { name: 'skill:pdf', description: 'PDF tools', source: 'skill', sourceInfo: { path: 'y', scope: 'user' } },
        { name: 'goal', description: 'Long-running goal', source: 'extension', sourceInfo: { path: 'z', scope: 'user' } },
        { name: 'vocs-code-fast-mode', source: 'extension' },
        { name: 'vocs-subagent-stop', source: 'extension' },
        { name: 'vocs-subagent-control', source: 'extension' }
      ]
    });
    try {
      await adapter.start();
      await vi.waitFor(() => expect(meta.harnessCommandList).toBeDefined());
      expect(meta.harnessCommandList).toEqual([
        { name: 'review', description: 'Review the diff', kind: 'prompt' },
        { name: 'skill:pdf', description: 'PDF tools', kind: 'skill' },
        { name: 'goal', description: 'Long-running goal', kind: 'extension' }
      ]);
      // The names drive the goal driver: Pi's own /goal extension now answers /goal.
      expect(meta.harnessCommands).toEqual(['review', 'skill:pdf', 'goal']);
      expect(commands.filter((c) => c.type === 'get_commands')).toHaveLength(1);

      // A picked template goes to Pi verbatim, where Pi expands it.
      await adapter.send({ text: '/review src/main' });
      expect(commands.filter((c) => c.type === 'prompt').map((c) => c.message)).toEqual(['/review src/main']);
    } finally {
      await adapter.dispose();
    }
  });
});

describe('Pi adapter startup capability boundary', () => {
  it.each([[], ['tools'], ['approvals'], ['approvals', 'tools']])('sends no prompt and never reports idle without every capability: %j', async (...caps) => {
    const { adapter, events, commands } = await setup(caps);
    await expect(adapter.send({ text: 'must not reach Pi' })).rejects.toThrow('Incompatible Pi runtime');
    expect(commands.map((command) => command.type)).toEqual(['get_state']);
    expect(events.filter((event) => event.type === 'status' && event.status === 'idle')).toHaveLength(0);
    expect(spawn.shutdownChild).toHaveBeenCalledTimes(1);
  });
  it('loads all resources and preserves user append instructions before sending one prompt', async () => {
    const { adapter, events, commands, root } = await setup(['approvals', 'tools', 'subagents']);
    await adapter.send({ text: 'accepted' });
    expect(commands.filter((command) => command.type === 'prompt')).toEqual([{ id: expect.any(String), type: 'prompt', message: 'accepted', images: [] }]);
    expect(events.filter((event) => event.type === 'status' && event.status === 'idle')).toHaveLength(1);
    const args = spawn.spawnTool.mock.calls[0][1] as string[];
    expect(args.some((arg) => arg.endsWith('vocs-code-approvals.ts'))).toBe(true);
    expect(args.some((arg) => arg.endsWith('vocs-code-tools.ts'))).toBe(true);
    expect(args.some((arg) => arg.endsWith('vocs-code-subagents.ts'))).toBe(true);
    expect(installPiAgentOverrides).toHaveBeenCalledOnce();
    const extensions = args.flatMap((arg, index) => arg === '-e' ? [args[index + 1]] : []);
    expect(extensions).toEqual([
      ...['vocs-code-approvals.ts', 'vocs-code-tools.ts', 'vocs-code-fast-mode.ts', 'vocs-code-models.ts', 'vocs-code-subagents.ts', 'vocs-code-schedule.ts']
        .map((name) => path.join(root, 'resources', 'pi', name)),
      // Packaged layout path resolved via mocked runtime.resource('skills', 'vfeature', 'pi', 'builder-wake.ts').
      path.join(root, 'resources', 'skills', 'vfeature', 'pi', 'builder-wake.ts')
    ]);
    expect(spawn.spawnTool.mock.calls[0][2].env.VOCS_CODE_SUBAGENT_DIR).toContain(path.join('pi', 'subagents'));
    const appends = args.flatMap((arg, index) => arg === '--append-system-prompt' ? [args[index + 1]] : []);
    expect(appends).toHaveLength(2);
    expect(appends[0]).toBe('Keep my custom instructions.');
    expect(appends[1]).toContain('timeout_ms explicitly means milliseconds');
    await adapter.dispose();
  });
  it.each([
    ['a top-level copy', 'builder-wake.ts'],
    ['a folder extension', path.join('watchers', 'index.ts')]
  ])('leaves the builder watcher to the Pi profile when it already registers builder_watch (%s)', async (_label, file) => {
    const { adapter, root } = await setup(['approvals', 'tools', 'subagents']);
    // Pi exits at startup when two extensions register one tool. vstack installs this copy itself.
    const profileCopy = path.join(root, 'pi-agent', 'extensions', file);
    await fs.mkdir(path.dirname(profileCopy), { recursive: true });
    await fs.writeFile(profileCopy, "pi.registerTool({ name: 'builder_watch' });\npi.registerTool({ name: 'builder_unwatch' });", 'utf8');
    await adapter.send({ text: 'accepted' });
    const args = spawn.spawnTool.mock.calls[0][1] as string[];
    const extensions = args.flatMap((arg, index) => arg === '-e' ? [args[index + 1]] : []);
    expect(extensions.some((ext) => ext.endsWith('builder-wake.ts'))).toBe(false);
    expect(extensions.some((ext) => ext.endsWith('vocs-code-approvals.ts'))).toBe(true);
    await adapter.dispose();
  });
  it('keeps the bundled builder watcher when profile extensions do not register builder_watch', async () => {
    const { adapter, root } = await setup(['approvals', 'tools', 'subagents']);
    const other = path.join(root, 'pi-agent', 'extensions', 'goal.ts');
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.writeFile(other, "pi.registerTool({ name: 'goal' });", 'utf8');
    await adapter.send({ text: 'accepted' });
    const args = spawn.spawnTool.mock.calls[0][1] as string[];
    expect(args).toContain(path.join(root, 'resources', 'skills', 'vfeature', 'pi', 'builder-wake.ts'));
    await adapter.dispose();
  });
  it('logs why Pi refused to start at warn level, not just its exit code', async () => {
    const logs: [string, string][] = [];
    const { adapter } = await setup(['approvals', 'tools', 'subagents'], false, { log: (level, message) => logs.push([level, message]) });
    spawn.spawnTool.mockImplementation(() => {
      const child = new EventEmitter();
      const stderr = new PassThrough();
      Object.assign(child, { stdout: new PassThrough(), stderr, stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }) });
      queueMicrotask(() => {
        // The last line has no newline: it must still reach the log.
        stderr.write('Error: Failed to load extension "x.ts": Tool "builder_watch" conflicts with y.ts\nHint: Start without extensions using "pi -ne".');
        setImmediate(() => child.emit('close', 1));
      });
      return child;
    });
    await expect(adapter.send({ text: 'never sent' })).rejects.toThrow('pi exited (1)');
    const warn = logs.find(([level, message]) => level === 'warn' && message.includes('stderr before startup failed'));
    expect(warn?.[1]).toContain('Tool "builder_watch" conflicts with y.ts');
    expect(warn?.[1]).toContain('Hint: Start without extensions');
    await adapter.dispose();
  });
  it('puts the app instruction layer ahead of the session prompt', async () => {
    const { adapter } = await setup(['approvals', 'tools', 'subagents'], false, { appInstructions: 'App layer: be proactive.' });
    await adapter.send({ text: 'accepted' });
    const args = spawn.spawnTool.mock.calls[0][1] as string[];
    const appends = args.flatMap((arg, index) => arg === '--append-system-prompt' ? [args[index + 1]] : []);
    expect(appends[0]).toContain('App layer: be proactive.');
    expect(appends[0]).toContain('Keep my custom instructions.');
    expect(appends[0]!.indexOf('App layer: be proactive.')).toBeLessThan(appends[0]!.indexOf('Keep my custom instructions.'));
    await adapter.dispose();
  });
  it.runIf(process.platform === 'win32')('passes command-unsafe append text through a prompt file without changing it', async () => {
    const prompt = 'Knowledge header\r\n\r\n- Coverage: 50%\n- Keep exact spacing';
    const { adapter, commands, root } = await setup(['approvals', 'tools', 'subagents'], false, {
      appendSystemPrompt: prompt,
      piPath: 'C:\\runtime\\pi.cmd'
    });
    await adapter.send({ text: 'accepted' });
    expect(commands.filter((command) => command.type === 'prompt')).toHaveLength(1);
    const args = spawn.spawnTool.mock.calls[0][1] as string[];
    expect(args.every((arg) => !/[%\r\n]/.test(arg))).toBe(true);
    const appends = args.flatMap((arg, index) => arg === '--append-system-prompt' ? [args[index + 1]] : []);
    expect(appends).toHaveLength(2);
    expect(appends[0]).toBe(path.join(root, 'pi', 'append-system-prompt.txt'));
    expect(await fs.readFile(appends[0], 'utf8')).toBe(prompt);
    expect(appends[1]).toContain('timeout_ms explicitly means milliseconds');
    await adapter.dispose();
  });
  it('keeps instructions as long as a bot’s brief off the command line, which Windows limits, also without a .cmd', async () => {
    const prompt = 'x'.repeat(16_000);
    const { adapter, root } = await setup(['approvals', 'tools', 'subagents'], false, { appendSystemPrompt: prompt });
    await adapter.send({ text: 'accepted' });
    const args = spawn.spawnTool.mock.calls[0][1] as string[];
    expect(args.join(' ').length).toBeLessThan(8_000);
    const file = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(file).toBe(path.join(root, 'pi', 'append-system-prompt.txt'));
    expect(await fs.readFile(file, 'utf8')).toBe(prompt);
    await adapter.dispose();
  });
  it('runs Pi as a plain child, stops it with a graceful stdin-EOF shutdown, and starts a fresh runtime after Stop', async () => {
    const { adapter, commands, children } = await setup(['approvals', 'tools', 'subagents']);
    await adapter.send({ text: 'First' });
    expect(spawn.spawnTool).toHaveBeenCalledTimes(1);
    await adapter.dispose();
    expect(spawn.shutdownChild).toHaveBeenCalledTimes(1);
    expect(spawn.shutdownChild).toHaveBeenCalledWith(children[0], 1500);
    await adapter.send({ text: 'A new runtime after stop' });
    expect(spawn.spawnTool).toHaveBeenCalledTimes(2);
    expect(commands.filter((command) => command.type === 'prompt').map((command) => command.message)).toEqual(['First', 'A new runtime after stop']);
    await adapter.dispose();
    expect(spawn.shutdownChild).toHaveBeenCalledTimes(2);
    expect(spawn.shutdownChild).toHaveBeenLastCalledWith(children[1], 1500);
  });
  it('fails closed for required extension errors even after every readiness notification', async () => {
    const { adapter, commands } = await setup(['approvals', 'tools', 'subagents'], true);
    await expect(adapter.send({ text: 'must not reach Pi' })).rejects.toThrow('SDK import failed');
    expect(commands.map((command) => command.type)).toEqual(['get_state']);
  });
  it('clears capabilities on relaunch and rejects a stale process nonce', async () => {
    const caps = ['approvals', 'tools', 'subagents'];
    const { adapter, commands } = await setup(caps);
    await adapter.start();
    await adapter.dispose();
    caps[1] = 'stale-tools';
    caps[2] = 'stale-subagents';
    await expect(adapter.send({ text: 'must not reach new Pi' })).rejects.toThrow('Missing readiness: tools, subagents');
    expect(commands.filter((command) => command.type === 'prompt')).toHaveLength(0);
    expect(spawn.spawnTool.mock.calls[0][2].env.VOCS_CODE_PI_NONCE).not.toBe(spawn.spawnTool.mock.calls[1][2].env.VOCS_CODE_PI_NONCE);
  });
  it('treats a broken stdin pipe on a live Pi child as a transport error instead of an uncaught exception', async () => {
    const { adapter, events, children } = await setup(['approvals', 'tools', 'subagents']);
    await adapter.start();
    const stdin = (children[0] as unknown as { stdin: Writable }).stdin;
    stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(events.some((e) => e.type === 'error' && e.fatal && e.message.includes('write EPIPE'))).toBe(true);
    await expect(adapter.compact()).rejects.toThrow('write EPIPE');
    await adapter.dispose();
  });
  it('rejects listPiModels cleanly on a stdin EPIPE error and shuts down the probe child', async () => {
    const child = new EventEmitter();
    const stdin = new Writable({
      write(_chunk, _encoding, done) {
        queueMicrotask(() => stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
        done();
      }
    });
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdin });
    spawn.spawnTool.mockReturnValueOnce(child);
    spawn.shutdownChild.mockResolvedValueOnce(undefined);
    await expect(listPiModels('/fake/pi')).rejects.toThrow('write EPIPE');
    expect(spawn.shutdownChild).toHaveBeenCalledWith(child, 1000);
  });
});
