/**
 * Regression suite for ongoing session activity across adapters, ProcessTracker, SessionManager,
 * SessionStore persistence, KeepAwake, deferred unseen/notifications, and app-driven /goal deferral.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionEvent, SessionMeta, TranscriptItem } from '../src/shared/types';
import { hasOngoingWork, ongoingBadgeLabel, ongoingStripHeadline, runningSubagentCount, sessionActivityBadge } from '../src/shared/ongoing';
import { createBuilderActivityReader, readBuilderStatusFiles } from '../src/main/builder-activity';
import type { SessionManagerDeps } from '../src/main/session-manager';
import { builderCountKey, classifySessionOngoingProcesses, isBuilderSupervisor, parseBuilderCountKey, type TrackedProcess } from '../src/shared/processes';
import { ClaudeAdapter } from '../src/main/harness/claude';
import { CodexAppServerAdapter } from '../src/main/harness/codex-app-server';
import { PiAdapter } from '../src/main/harness/pi';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { createAdapter } from '../src/main/harness/registry';
import { KeepAwake, type PowerBlocker } from '../src/main/keep-awake';
import { emptyUsage } from '../src/main/models/static-models';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { makeTestHarnessContext } from './support/harness-context';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn(), listHarnessModels: vi.fn() }));

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

function proc(pid: number, ppid: number, name: string, owner: TrackedProcess['owner'], extra: Partial<TrackedProcess> = {}): TrackedProcess {
  return { pid, ppid, startedAt: 1_000 + pid, name, owner, ...extra };
}

describe('shared ongoing helpers', () => {
  it('formats compact badges and strip headlines for single and mixed items', () => {
    expect(ongoingBadgeLabel([])).toBe('');
    expect(ongoingBadgeLabel([{ id: '1', kind: 'subagent', label: 'Wait on CI', startedAt: 1 }])).toBe('1 subagent');
    expect(ongoingBadgeLabel([
      { id: '1', kind: 'subagent', label: 'A', startedAt: 1 },
      { id: '2', kind: 'subagent', label: 'B', startedAt: 2 }
    ])).toBe('2 subagents');
    expect(ongoingBadgeLabel([{ id: '1', kind: 'hook', label: 'lint', detail: 'Stop', startedAt: 1 }])).toBe('1 hook');
    expect(ongoingBadgeLabel([{ id: '1', kind: 'task', label: 'Delivering…', detail: 'wakeup', startedAt: 1 }])).toBe('Continuing…');
    expect(ongoingBadgeLabel([
      { id: '1', kind: 'subagent', label: 'A', startedAt: 1 },
      { id: '2', kind: 'hook', label: 'B', startedAt: 2 }
    ])).toBe('2 ongoing');
    expect(ongoingStripHeadline([{ id: '1', kind: 'subagent', agent: 'Explore', label: 'Search', startedAt: 1 }])).toBe('Background Explore running');
    expect(ongoingStripHeadline([{ id: '1', kind: 'task', detail: 'local_bash', label: 'gh run watch', startedAt: 1 }])).toBe('Background command running');
    expect(ongoingStripHeadline([{ id: '1', kind: 'task', detail: 'terminal', label: 'npm run dev', startedAt: 1 }])).toBe('Background command running');
    expect(ongoingStripHeadline([{ id: '1', kind: 'task', detail: 'schedule', label: 'Check PR every 5m', startedAt: 1 }])).toBe('Scheduled task pending');
    expect(ongoingStripHeadline([{ id: '1', kind: 'task', detail: 'timer', label: 'Wait 60s', startedAt: 1 }])).toBe('Timer running');
    expect(ongoingStripHeadline([{ id: '1', kind: 'hook', detail: 'Stop', label: 'verify', startedAt: 1 }])).toBe('Stop hook running');
    expect(runningSubagentCount({ ongoing: [{ id: '1', kind: 'subagent', label: 'A', startedAt: 1 }, { id: '2', kind: 'task', label: 'B', startedAt: 2 }] })).toBe(1);
  });

  it('recognises only a node builders.mjs _supervise command as a playbook builder', () => {
    const is = (command?: string) => isBuilderSupervisor({ label: 'builders.mjs _supervise', ...(command === undefined ? {} : { command }) });
    // How builders.mjs launches its supervisor: process.execPath, the script, then _supervise.
    expect(is('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.claude\\skills\\vcore\\scripts\\builders.mjs" _supervise --status x.json')).toBe(true);
    expect(is('/usr/local/bin/node /home/me/.pi/skills/vcore/scripts/builders.mjs _supervise')).toBe(true);
    expect(is('node C:\\notbuilders.mjs _supervise')).toBe(false);
    expect(is('bash -lc "echo builders.mjs _supervise; sleep 60"')).toBe(false);
    expect(is('node builders.mjs watch --state s --run r')).toBe(false);
    expect(is('node builders.mjs start -- _supervise')).toBe(false);
    expect(is()).toBe(false);
  });

  it('counts live builders per session as a key that only changes with the counts', () => {
    const builder = { label: 'b', command: 'node /x/builders.mjs _supervise' };
    const dev = { label: 'vite', command: 'node vite' };
    const key = builderCountKey({ b: [builder, builder], a: [builder, dev], c: [dev] });
    expect(key).toBe('a\t1\nb\t2');
    expect(builderCountKey({ c: [dev], a: [dev, builder], b: [builder, builder] })).toBe(key);
    expect([...parseBuilderCountKey(key)]).toEqual([['a', 1], ['b', 2]]);
    expect(parseBuilderCountKey('').size).toBe(0);
  });

  it('lets live work replace only a parked status, builders first', () => {
    const task = { id: 't', kind: 'task' as const, label: 'Watch the builder', detail: 'local_bash', startedAt: 1 };
    for (const status of ['idle', 'pr', 'merged', 'stopped']) {
      expect(sessionActivityBadge({ status, ongoing: [task] })?.label, status).toBe('1 task');
      expect(sessionActivityBadge({ status, ongoing: [task] }, 2), status).toEqual({ label: '2 builders', title: '2 playbook builders running · Watch the builder' });
      expect(sessionActivityBadge({ status }), status).toBeNull();
    }
    for (const status of ['running', 'starting', 'awaiting', 'error']) expect(sessionActivityBadge({ status, ongoing: [task] }, 1), status).toBeNull();
  });
});

describe('classifySessionOngoingProcesses', () => {
  it('excludes idle harness roots, MCP servers, and empty terminal shells across harnesses', () => {
    const idleList: TrackedProcess[] = [
      // Claude root + MCP children + idle shell launcher
      proc(100, 1, 'claude.exe', { sessionId: 's_claude' }, { command: 'claude.exe --output-format stream-json' }),
      proc(101, 100, 'node.exe', { sessionId: 's_claude' }, { command: 'node resources/mcp/vocs-memory.mjs' }),
      proc(102, 100, 'node.exe', { sessionId: 's_claude' }, { command: 'node resources/mcp/gitnexus-scope.mjs' }),
      proc(103, 100, 'powershell.exe', { sessionId: 's_claude' }, { command: 'powershell.exe -Command $env:CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT' }),
      // Pi root + idle terminal shell
      proc(200, 1, 'node.exe', { sessionId: 's_pi' }, { command: 'node node_modules/@earendil-works/pi-coding-agent/cli.js --mode rpc' }),
      proc(210, 1, 'pwsh.exe', { sessionId: 's_pi', terminalId: 't1', label: 'PowerShell' }, { command: 'pwsh.exe' }),
      // Codex app-server root
      proc(300, 1, 'codex.exe', { sessionId: 's_codex' }, { command: 'codex.exe app-server' }),
      // ACP root (including Windows cmd.exe shim launching agy.exe)
      proc(400, 1, 'cmd.exe', { sessionId: 's_acp' }, { command: 'cmd.exe /c "C:\\Users\\vocs\\agy.exe acp"' }),
      proc(401, 400, 'agy.exe', { sessionId: 's_acp' }, { command: 'agy.exe acp' }),
      // Earlier-run leftover (belongs in Left Behind, not live session activity)
      proc(900, 999, 'node.exe', { sessionId: 's_claude' }, { command: 'node stale.js', orphaned: true, previousRun: true })
    ];
    expect(classifySessionOngoingProcesses(idleList)).toEqual({});
  });

  it('descends through Windows cmd.exe shims and harness children to surface real tool subprocesses underneath', () => {
    const list: TrackedProcess[] = [
      proc(400, 1, 'cmd.exe', { sessionId: 's_shim' }, { command: 'cmd.exe /c "claude.exe --output-format stream-json"' }),
      proc(401, 400, 'claude.exe', { sessionId: 's_shim' }, { command: 'claude.exe --output-format stream-json' }),
      proc(402, 401, 'node.exe', { sessionId: 's_shim' }, { command: 'node scripts/watch-ci.mjs' })
    ];
    const bySession = classifySessionOngoingProcesses(list);
    expect(bySession.s_shim?.map((p) => ({ pid: p.pid, label: p.label }))).toEqual([
      { pid: 402, label: 'watch-ci.mjs' }
    ]);
  });

  it.each([
    ['Pi', 'pi.cmd', '--mode rpc', 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'],
    ['Codex', 'codex.cmd', 'app-server', 'node_modules/@openai/codex/bin/codex.js'],
    ['an ACP agent nobody knows', 'newagent.cmd', '--acp', 'node_modules/newagent/main.js']
  ])('never takes %s itself for work of its session, and still shows a command under it', (_name, shim, args, script) => {
    const harness = { sessionId: 's1', harness: true } as const;
    const list = (command: string): TrackedProcess[] => [
      proc(100, 1, 'cmd.exe', harness, { command: `cmd.exe /d /s /c "C:\\npm\\${shim} ${args}"` }),
      proc(101, 100, 'node.exe', harness, { command: `node C:/npm/${script} ${args}` }),
      // Some start themselves again with other settings for Node.
      proc(102, 101, 'node.exe', { sessionId: 's1' }, { command: `node --max-old-space-size=8192 C:/npm/${script} ${args}` }),
      proc(103, 102, 'node.exe', { sessionId: 's1' }, { command })
    ];
    expect(classifySessionOngoingProcesses(list('node server.js')).s1?.map((p) => p.label)).toEqual(['server.js']);
    expect(classifySessionOngoingProcesses(list('node server.js').slice(0, 3))).toEqual({});
    // Its launcher is gone, and it is not.
    expect(classifySessionOngoingProcesses([{ ...list('')[1]!, orphaned: true }])).toEqual({});
  });

  it('shows another agent right under the one the session runs, but not its own second process', () => {
    const list = (child: string, command: string) => [
      proc(100, 1, 'node.exe', { sessionId: 's1', harness: true }, { command: 'node node_modules/@earendil-works/pi-coding-agent/dist/cli.js --mode rpc' }),
      proc(101, 100, child, { sessionId: 's1' }, { command })
    ];
    expect(classifySessionOngoingProcesses(list('codex.exe', 'codex.exe exec review')).s1).toHaveLength(1);
    const standalone = [proc(100, 1, 'pi.exe', { sessionId: 's1', harness: true }, { command: 'pi.exe --mode rpc' }), list('codex.exe', 'codex.exe exec review')[1]!];
    expect(classifySessionOngoingProcesses(standalone).s1).toHaveLength(1);
    expect(classifySessionOngoingProcesses(list('node.exe', 'node other/pi-coding-agent/dist/cli.js --mode json'))).toEqual({});
  });

  it('names a command of Pi by what runs in its shell', () => {
    const shell = proc(100, 9, 'bash.exe', { sessionId: 's1' }, { orphaned: true, command: 'bash.exe -c ": \\"${PI_BASH_COMMAND?pi: the command was not passed}\\"; eval -- \\"unset PI_BASH_COMMAND; $PI_BASH_COMMAND\\""' });
    const server = proc(101, 100, 'node.exe', { sessionId: 's1' }, { orphaned: true, command: 'node server.js' });
    expect(classifySessionOngoingProcesses([shell, server]).s1?.map((p) => p.label)).toEqual(['server.js']);
    expect(classifySessionOngoingProcesses([shell]).s1?.map((p) => p.label)).toEqual(['A command of Pi']);
  });

  it('shows another agent that a command of the session started', () => {
    const list = [
      proc(100, 1, 'cmd.exe', { sessionId: 's1', harness: true }, { command: 'cmd.exe /c "pi.cmd --mode rpc"' }),
      proc(101, 100, 'node.exe', { sessionId: 's1', harness: true }, { command: 'node pi-coding-agent/cli.js --mode rpc' }),
      proc(102, 101, 'bash.exe', { sessionId: 's1' }, { command: 'bash -c "pi -p review"' }),
      proc(200, 999, 'cmd.exe', { sessionId: 's1' }, { command: 'cmd.exe /c "pi.cmd --mode rpc"', orphaned: true })
    ];
    expect(classifySessionOngoingProcesses(list).s1?.map((p) => p.pid)).toEqual([102, 200]);
  });

  it('surfaces detached Job processes, running terminal commands, and active child commands once per subtree root', () => {
    const list: TrackedProcess[] = [
      // Harness root + active bash command with grandchild worker
      proc(100, 1, 'claude.exe', { sessionId: 's1' }, { command: 'claude.exe' }),
      proc(101, 100, 'bash.exe', { sessionId: 's1' }, { command: 'bash -c "gh run watch 123"' }),
      proc(102, 101, 'gh.exe', { sessionId: 's1' }, { command: 'gh run watch 123' }),
      // Detached process in session Job Object
      proc(150, 9999, 'node.exe', { sessionId: 's1' }, { command: 'node server.js', orphaned: true }),
      proc(151, 150, 'esbuild.exe', { sessionId: 's1' }, { command: 'esbuild --service', orphaned: true }),
      // Active command running inside terminal tab
      proc(200, 1, 'pwsh.exe', { sessionId: 's2', terminalId: 't1', label: 'PowerShell' }, { command: 'pwsh.exe' }),
      proc(201, 200, 'node.exe', { sessionId: 's2', terminalId: 't1' }, { command: 'node npm-cli.js run dev' }),
      proc(202, 201, 'node.exe', { sessionId: 's2', terminalId: 't1' }, { command: 'node vite' }),
      // Native harness direct tool shell
      proc(300, 1, 'powershell.exe', { sessionId: 's3' }, { command: 'powershell -NoProfile -Command "Start-Sleep 60"' })
    ];
    const bySession = classifySessionOngoingProcesses(list);
    expect(bySession.s1?.map((p) => ({ pid: p.pid, detached: !!p.detached }))).toEqual([
      { pid: 101, detached: false },
      { pid: 150, detached: true }
    ]);
    expect(bySession.s2?.map((p) => ({ pid: p.pid, terminalId: p.terminalId }))).toEqual([
      { pid: 201, terminalId: 't1' }
    ]);
    expect(bySession.s3?.map((p) => p.pid)).toEqual([300]);
  });
});

describe('ClaudeAdapter ongoing signals', () => {
  function claudeFixture() {
    const events: SessionEvent[] = [];
    // No sessionDir override: the factory's empty default is falsy, like the null this mock used.
    const ctx = makeTestHarnessContext({
      session: () => ({ id: 's_claude', cwd: process.cwd(), config: { harness: 'claude', projectRoot: process.cwd(), permissionMode: 'auto' }, harnessRef: {}, usage: emptyUsage() }) as SessionMeta,
      settings: () => defaultSettings(),
      permissionMode: () => 'auto',
      effort: () => undefined,
      emit: (e: SessionEvent) => events.push(e),
      updateMeta: vi.fn(),
      updateRef: vi.fn(),
      log: vi.fn()
    });
    const adapter = new ClaudeAdapter(ctx);
    const handle = (msg: Record<string, unknown>) => (adapter as unknown as { handle: (m: unknown, q: unknown) => void }).handle(msg, {});
    return { adapter, events, handle };
  }

  it('consumes background_tasks_changed with replace semantics and filters ambient tasks', () => {
    const { events, handle } = claudeFixture();
    handle({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 't_agent', task_type: 'local_agent', description: 'Wait for CI baseline' },
        { task_id: 't_bash', task_type: 'local_bash', description: 'gh run watch 42' },
        { task_id: 't_ambient', task_type: 'local_bash', description: 'watcher', ambient: true }
      ]
    });
    const ongoingEvents = () => events.filter((e): e is Extract<SessionEvent, { type: 'ongoing' }> => e.type === 'ongoing' && e.source === 'tasks');
    expect(ongoingEvents().at(-1)?.items).toMatchObject([
      { id: 'task:t_agent', kind: 'subagent', label: 'Wait for CI baseline' },
      { id: 'task:t_bash', kind: 'task', detail: 'local_bash', label: 'gh run watch 42' }
    ]);

    // Replace semantics: dropping a task removes it immediately.
    handle({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    expect(ongoingEvents().at(-1)?.items).toEqual([]);
  });

  it('surfaces slow user hooks, suppresses fast hooks and internal callback hooks', async () => {
    vi.useFakeTimers();
    const { events, handle } = claudeFixture();
    const hookEvents = () => events.filter((e): e is Extract<SessionEvent, { type: 'ongoing' }> => e.type === 'ongoing' && e.source === 'hooks');

    // Internal SDK callback hook: never surfaced even if long.
    handle({ type: 'system', subtype: 'hook_started', hook_id: 'h_int', hook_name: 'PreToolUse:callback', hook_event: 'PreToolUse' });
    // Fast user hook: finishes before the 250ms visibility delay.
    handle({ type: 'system', subtype: 'hook_started', hook_id: 'h_fast', hook_name: 'format', hook_event: 'PostToolUse' });
    await vi.advanceTimersByTimeAsync(100);
    handle({ type: 'system', subtype: 'hook_response', hook_id: 'h_fast', outcome: 'success' });
    // Slow user Stop hook: stays active past 250ms.
    handle({ type: 'system', subtype: 'hook_started', hook_id: 'h_slow', hook_name: 'verify-tests', hook_event: 'Stop' });
    await vi.advanceTimersByTimeAsync(300);

    expect(hookEvents()).toHaveLength(1);
    expect(hookEvents()[0]!.items).toMatchObject([{ id: 'hook:h_slow', kind: 'hook', label: 'verify-tests', detail: 'Stop' }]);

    handle({ type: 'system', subtype: 'hook_response', hook_id: 'h_slow', outcome: 'success' });
    expect(hookEvents().at(-1)?.items).toEqual([]);
  });
});

describe('PiAdapter wakeup signal', () => {
  it('emits and clears wakeup ongoing state across the background subagent completion debounce', () => {
    const events: SessionEvent[] = [];
    const ctx = makeTestHarnessContext({
      session: () => ({ id: 's_pi', cwd: process.cwd(), config: { harness: 'pi', projectRoot: process.cwd(), permissionMode: 'auto' }, harnessRef: {}, usage: emptyUsage() }) as SessionMeta,
      settings: () => defaultSettings(),
      permissionMode: () => 'auto',
      effort: () => undefined,
      emit: (e: SessionEvent) => events.push(e),
      updateMeta: vi.fn(),
      updateRef: vi.fn(),
      log: vi.fn()
    });
    const adapter = new PiAdapter(ctx);
    const handleSubagentEvent = (raw: string) => (adapter as unknown as { handleSubagentEvent: (s: string) => void }).handleSubagentEvent(raw);
    const handleLine = (line: string) => (adapter as unknown as { handleLine: (s: string) => void }).handleLine(line);

    handleSubagentEvent(JSON.stringify({ version: 1, kind: 'wakeup', pending: true, count: 2, startedAt: 5_000 }));
    const wakeups = () => events.filter((e): e is Extract<SessionEvent, { type: 'ongoing' }> => e.type === 'ongoing' && e.source === 'wakeup');
    expect(wakeups().at(-1)?.items).toMatchObject([{ id: 'wakeup:subagent', kind: 'task', detail: 'wakeup', label: 'Delivering 2 subagent results…' }]);

    // Starting the parent turn clears the wakeup indicator even if the explicit false arrives late.
    handleLine(JSON.stringify({ type: 'agent_start' }));
    expect(wakeups().at(-1)?.items).toEqual([]);
  });
});

describe('CodexAppServerAdapter child thread ongoing tracking', () => {
  it('tracks active child threads without changing parent status', () => {
    const events: SessionEvent[] = [];
    const ctx = makeTestHarnessContext({
      emit: (e: SessionEvent) => events.push(e),
      session: () => ({ cwd: process.cwd(), usage: emptyUsage() }) as SessionMeta,
      permissionMode: () => 'auto',
      updateMeta: vi.fn(),
      updateRef: vi.fn(),
      log: vi.fn()
    });
    const adapter = new CodexAppServerAdapter(ctx);
    const notifications = new Map<string, (params: unknown) => void>();
    const rpc = { onNotification: (m: string, h: (p: unknown) => void) => notifications.set(m, h), onServerRequest: vi.fn(), close: vi.fn() };
    (adapter as unknown as { rpc: unknown; threadId: string }).rpc = rpc;
    (adapter as unknown as { threadId: string }).threadId = 'parent-thread';
    (adapter as unknown as { wireNotifications: (c: unknown) => void }).wireNotifications(rpc);

    notifications.get('item/started')!({ threadId: 'parent-thread', item: { id: 'c1', type: 'collabAgentToolCall', tool: 'spawn', description: 'Check Windows CI' } });
    notifications.get('turn/started')!({ threadId: 'child-thread-1', turn: { id: 'ct-1' } });
    const threadEvents = () => events.filter((e): e is Extract<SessionEvent, { type: 'ongoing' }> => e.type === 'ongoing' && e.source === 'threads');
    expect(threadEvents().at(-1)?.items).toMatchObject([{ id: 'thread:child-thread-1', kind: 'subagent', label: 'Check Windows CI' }]);
    expect(events.filter((e) => e.type === 'status')).toEqual([]);

    notifications.get('turn/completed')!({ threadId: 'child-thread-1', turn: { id: 'ct-1', status: 'completed', error: null, durationMs: 100 } });
    expect(threadEvents().at(-1)?.items).toEqual([]);
  });
});

const builder = { id: 'builder:run/b1', kind: 'builder' as const, label: 'S3 · builder/activity', detail: 'running', startedAt: 1000 };

describe('SessionManager ongoing lifecycle integration', () => {
  async function managerFixture(opts: { viewing?: boolean; notifications?: boolean; scanTurnBuilders?: SessionManagerDeps['scanTurnBuilders'] } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-ongoing-mgr-'));
    dirs.push(dir);
    const store = new SessionStore(dir);
    await store.load();
    const settings = new SettingsStore(dir);
    await settings.load();
    await settings.update({ notifications: opts.notifications ?? true });
    const contexts = new Map<string, HarnessContext>();
    const sends: string[] = [];
    const live = new Set<number>();
    let nextBlocker = 0;
    const blocker: PowerBlocker = {
      start: vi.fn(() => { live.add(nextBlocker); return nextBlocker++; }),
      stop: vi.fn((id) => { live.delete(id); })
    };
    const awake = new KeepAwake(blocker, vi.fn());
    const notify = vi.fn();

    vi.mocked(createAdapter).mockImplementation((harness, ctx): HarnessAdapter => {
      contexts.set(ctx.session().id, ctx);
      return {
        id: harness,
        busy: false,
        start: async () => { ctx.emit({ type: 'status', status: 'idle' }); },
        send: async (input) => {
          sends.push(input.text);
          ctx.emit({ type: 'status', status: 'running' });
        },
        interrupt: async () => undefined,
        setModel: async () => undefined,
        setEffort: async () => undefined,
        setPermissionMode: async () => undefined,
        compact: async () => undefined,
        dispose: async () => undefined
      };
    });

    const manager = new SessionManager({
      store,
      settings,
      runtime: {} as never,
      analytics: { touchSession: vi.fn(), recordTurn: vi.fn(), recordToolCall: vi.fn(), recordUserMessage: vi.fn(), recordUserInputs: vi.fn(), recordUsage: vi.fn(), recordSubagent: vi.fn(), flush: vi.fn(async () => undefined) } as never,
      getSecret: async () => undefined,
      isViewing: () => opts.viewing ?? false,
      scanTurnBuilders: opts.scanTurnBuilders,
      notify,
      pushEvent: vi.fn(),
      pushSessions: (list) => awake.sync(list),
      log: vi.fn()
    });

    const meta: SessionMeta = {
      id: 's1',
      title: 'PR 636',
      createdAt: 1,
      updatedAt: 1,
      cwd: dir,
      status: 'idle',
      harnessRef: {},
      usage: emptyUsage(),
      config: { harness: 'pi', permissionMode: 'auto', projectRoot: dir }
    };
    await store.upsert(meta);
    await manager.send('s1', { text: 'Start subagent' });
    const ctx = contexts.get('s1')!;
    return { dir, store, manager, ctx, awake, live, notify, sends, get: () => manager.get('s1')! };
  }

  it('publishes Builders for an unopened Lead and replaces only the Builders source', async () => {
    const f = await managerFixture();
    await f.store.upsert({ ...f.get(), id: 's_unopened', title: 'Unopened Lead', status: 'merged' });
    const events: SessionEvent[] = [];
    const unsubscribe = f.manager.subscribe((env) => { if (env.sessionId === 's_unopened') events.push(env.event); });
    f.manager.replaceBuilderActivity(new Map([['s_unopened', [builder]]]));
    expect(f.manager.activity('s_unopened').active).toBe(false);
    expect(f.manager.get('s_unopened')?.ongoing).toEqual([builder]);
    expect(events).toEqual([{ type: 'ongoing', source: 'builders', items: [builder] }]);
    await f.manager.patch('s_unopened', { title: 'Renamed Lead' });
    expect(await fs.readFile(path.join(f.dir, 'sessions.json'), 'utf8')).not.toContain('"ongoing"');
    const reopened = new SessionStore(f.dir);
    await reopened.load();
    expect(reopened.get('s_unopened')?.ongoing).toBeUndefined();

    const task = { id: 'task:t', kind: 'task' as const, label: 'Watch CI', startedAt: 2000 };
    f.ctx.emit({ type: 'ongoing', source: 'tasks', items: [task] });
    f.manager.replaceBuilderActivity(new Map([['s1', [builder]]]));
    expect(f.manager.get('s_unopened')?.ongoing).toBeUndefined();
    expect(f.get().ongoing).toEqual([builder, task]);
    f.manager.replaceBuilderActivity(new Map());
    expect(f.get().ongoing).toEqual([task]);
    f.manager.replaceBuilderActivity(new Map([['s1', [builder]]]));
    await f.manager.stop('s1');
    expect(f.get().ongoing).toEqual([builder]);
    await f.manager.send('s1', { text: 'Reopen Lead' });
    expect(f.get().ongoing).toEqual([builder]);
    unsubscribe();
    await f.manager.stopAll();
    f.awake.quit();
  });

  it('protects an inactive merged Lead from Housekeep while a Builder runs', async () => {
    const f = await managerFixture();
    await f.store.upsert({ ...f.get(), id: 's_merged', status: 'merged' });
    expect(f.manager.activity('s_merged').active).toBe(false);
    expect(f.manager.canHousekeep('s_merged')).toBe(true);
    f.manager.replaceBuilderActivity(new Map([['s_merged', [builder]]]));
    expect(f.manager.canHousekeep('s_merged')).toBe(false);
    f.manager.replaceBuilderActivity(new Map());
    expect(f.manager.canHousekeep('s_merged')).toBe(true);
    await f.manager.stopAll();
  });

  it('scans a status file dispatched during the turn before announcing turn completion', async () => {
    const creation = Date.now() - 5000;
    const snapshot = new Map([[123, creation]]);
    const read = createBuilderActivityReader({ resolveCheckout: async (cwd) => cwd, readStatusFiles: readBuilderStatusFiles, now: Date.now, platform: 'win32' });
    const f = await managerFixture({ scanTurnBuilders: async (lead) => (await read([lead], snapshot, lead.cwd)).get(lead.id) ?? [] });
    const runDir = path.join(f.dir, '.vocs-code', 'playbooks', 'builders', 'run');
    const file = path.join(runDir, 'b1.json');
    await fs.mkdir(runDir, { recursive: true });
    const record = { id: 'b1', leadSession: 's1', pid: 123, processStartTime: `windows:${621355968000000000n + BigInt(creation) * 10_000n}`,
      startedAt: new Date(creation).toISOString(), slice: 'S3', branch: 'builder/activity', status: 'running' };
    await fs.writeFile(file, JSON.stringify(record));
    expect(f.get().ongoing).toBeUndefined();
    f.ctx.emit({ type: 'item.upsert', item: { id: 't1', kind: 'turn', ts: Date.now(), status: 'completed' } as TranscriptItem });
    f.ctx.emit({ type: 'status', status: 'idle' });
    expect(f.notify).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.get().ongoing).toEqual([{ ...builder, startedAt: creation }]));
    expect(f.get().unseenAt).toBeUndefined();
    expect(f.notify).not.toHaveBeenCalled();
    await fs.writeFile(file, JSON.stringify({ ...record, status: 'done' }));
    f.manager.replaceBuilderActivity(await read([{ id: 's1', cwd: f.dir }], snapshot));
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledExactlyOnceWith('s1', 'PR 636', 'Background work finished', 'turnCompleted'));
    expect(f.get().unseenAt).toBeTypeOf('number');
    await f.manager.stopAll();
  });

  it.each(['timeout', 'error'] as const)('falls back to a normal turn notice on Builder scan %s', async (failure) => {
    vi.useFakeTimers();
    const scan = vi.fn<NonNullable<SessionManagerDeps['scanTurnBuilders']>>(async () => {
      if (failure === 'error') throw new Error('process snapshot unavailable');
      return new Promise(() => {});
    });
    const f = await managerFixture({ scanTurnBuilders: scan });
    const ts = Date.now();
    f.ctx.emit({ type: 'item.upsert', item: { id: 't1', kind: 'turn', ts, status: 'completed' } as TranscriptItem });
    f.ctx.emit({ type: 'status', status: 'idle' });
    expect(f.notify).not.toHaveBeenCalled();
    if (failure === 'timeout') {
      await vi.advanceTimersByTimeAsync(999);
      expect(f.notify).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledOnce();
    if (failure === 'timeout') expect(scan.mock.calls[0]?.[1].aborted).toBe(true);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('s1', 'PR 636', 'Turn finished', 'turnCompleted');
    expect(f.get().unseenAt).toBe(ts);
    await f.manager.stopAll();
  });

  it('distinguishes live questions from approvals even with desktop banners disabled', async () => {
    const f = await managerFixture({ notifications: false });
    const question = f.ctx.requestApproval({ kind: 'question', title: 'Which option?', options: [] });
    const approval = f.ctx.requestApproval({ kind: 'command', title: 'Run it?', options: [] });
    expect(f.notify.mock.calls).toEqual([
      ['s1', 'PR 636: question asked', 'Which option?', 'question'],
      ['s1', 'PR 636: approval needed', 'Run it?', 'approval']
    ]);
    await f.manager.stopAll();
    await Promise.all([question, approval]);
    expect(f.notify).toHaveBeenCalledTimes(2);
  });

  it.each(['subagent', 'builder'] as const)('keeps KeepAwake alive and defers unseen/notify while a %s runs without persisting it', async (kind) => {
    vi.useFakeTimers();
    const f = await managerFixture({ viewing: false, notifications: true });
    f.awake.set('s1', true, f.manager.list({ refreshGit: false }));

    if (kind === 'builder') {
      f.manager.replaceBuilderActivity(new Map([['s1', [builder]]]));
      expect(f.get().ongoing).toEqual([builder]);
    } else {
      f.ctx.emit({ type: 'subagent.run', run: { runId: 'r1', agent: 'Explore', description: 'Wait on CI', mode: 'background', status: 'running', startedAt: 1000, toolUses: 3, turns: 1 } });
      expect(f.get().ongoing).toMatchObject([{ id: 'subagent:r1', kind: 'subagent', runId: 'r1', label: 'Wait on CI', toolUses: 3, canStop: true }]);
    }

    // Parent turn completes and returns to idle while background subagent is still running.
    f.ctx.emit({ type: 'item.upsert', item: { id: 't1', kind: 'turn', ts: 2000, status: 'completed' } as TranscriptItem });
    f.ctx.emit({ type: 'status', status: 'idle' });
    expect(f.get().status).toBe('idle');
    expect(hasOngoingWork(f.get())).toBe(true);
    // KeepAwake stays held while idle with ongoing background work!
    expect(f.live.size).toBe(1);
    // Unseen mark & OS notification are deferred while background work is still running.
    expect(f.get().unseenAt).toBeUndefined();
    expect(f.notify).not.toHaveBeenCalled();

    // Ephemeral invariant: sessions.json on disk never stores `ongoing`.
    await f.manager.flushPendingPersists();
    const reloaded = new SessionStore(f.dir);
    await reloaded.load();
    expect(reloaded.get('s1')?.ongoing).toBeUndefined();

    // Only after the background work finishes do the notification and unseen dot appear.
    if (kind === 'builder') f.manager.replaceBuilderActivity(new Map());
    else f.ctx.emit({ type: 'subagent.run', run: { runId: 'r1', agent: 'Explore', description: 'Wait on CI', mode: 'background', status: 'completed', startedAt: 1000, endedAt: 3000 } });
    expect(f.get().ongoing).toBeUndefined();
    expect(f.live.size).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.get().unseenAt).toBeTypeOf('number');
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('s1', 'PR 636', 'Background work finished', 'turnCompleted');

    await f.manager.stopAll();
    f.awake.quit();
  });

  it.each(['subagent', 'builder'] as const)('defers app-driven /goal continuation while a %s runs', async (kind) => {
    vi.useFakeTimers();
    const f = await managerFixture({ viewing: true, notifications: false });
    f.get().goal = { objective: 'Merge PR when CI is green', status: 'active', createdAt: 1, updatedAt: 1, iterations: 0, maxIterations: 5, autoContinue: true };

    if (kind === 'builder') f.manager.replaceBuilderActivity(new Map([['s1', [builder]]]));
    else f.ctx.emit({ type: 'subagent.run', run: { runId: 'r1', agent: 'general-purpose', description: 'Watch CI', mode: 'background', status: 'running', startedAt: 1000 } });
    f.ctx.emit({ type: 'item.upsert', item: { id: 't1', kind: 'turn', ts: 2000, status: 'completed' } as TranscriptItem });
    f.ctx.emit({ type: 'status', status: 'idle' });

    // Even after 10 seconds, /goal does NOT burn an iteration while the subagent is still running.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.get().goal?.iterations).toBe(0);
    expect(f.sends).toEqual(['Start subagent']);

    // No automatic parent turn starts, so the deferred continuation wakes after settlement.
    if (kind === 'builder') f.manager.replaceBuilderActivity(new Map());
    else f.ctx.emit({ type: 'subagent.run', run: { runId: 'r1', agent: 'general-purpose', description: 'Watch CI', mode: 'background', status: 'completed', startedAt: 1000, endedAt: 12000 } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.get().goal?.iterations).toBe(1);
    expect(f.sends).toHaveLength(2);
    expect(f.sends[1]).toContain('Goal check-in 1/5');

    await f.manager.stopAll();
  });

  it.each(['pr', 'merged'] as const)('delivers the deferred completion when a builder watch settles after the branch becomes %s', async (status) => {
    vi.useFakeTimers();
    const f = await managerFixture({ viewing: false, notifications: true });
    try {
      f.ctx.emit({ type: 'ongoing', source: 'builder-watch', items: [{ id: 'vocs-builder-watch:1', kind: 'task', label: 'Watching builder run baseline', startedAt: 1000 }] });
      f.ctx.emit({ type: 'item.upsert', item: { id: 't1', kind: 'turn', ts: 2000, status: 'completed' } as TranscriptItem });
      f.ctx.emit({ type: 'status', status: 'idle' });
      expect(f.notify).not.toHaveBeenCalled();
      // Git status describes the branch, not whether the parent harness is busy.
      f.get().status = status;
      f.ctx.emit({ type: 'ongoing', source: 'builder-watch', items: [] });
      await vi.advanceTimersByTimeAsync(200);
      expect(f.notify).toHaveBeenCalledExactlyOnceWith('s1', 'PR 636', 'Background work finished', 'turnCompleted');
    } finally {
      await f.manager.stopAll();
      f.awake.quit();
    }
  });

  it('clears ongoing state immediately when the session is stopped', async () => {
    const f = await managerFixture({ viewing: true, notifications: false });
    f.ctx.emit({ type: 'ongoing', source: 'tasks', items: [{ id: 'task:b1', kind: 'task', label: 'gh run watch', detail: 'local_bash', startedAt: 1000 }] });
    expect(hasOngoingWork(f.get())).toBe(true);
    await f.manager.stop('s1');
    expect(f.get().ongoing).toBeUndefined();
  });
});
